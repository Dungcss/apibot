/**
 * Media proxy & billing handlers for Dulaa API endpoints:
 *  - POST /v1/images/generations (`runImageGeneration`)
 *  - POST /v1/images/edits
 *  - POST /v1/videos/generations, GET /v1/videos/[id], GET /v1/videos/[id]/content
 *  - POST /v1/audio/speech, POST /v1/audio/transcriptions, GET /v1/audio/voices
 */

import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import * as t from "@/db/schema";
import { buildImageUpstreamBody, parseImageRequest } from "@/gateway/images";
import { parseUsage } from "@/gateway/openai";
import { debitSafely, errorResponse, logRequest } from "@/gateway/runner";
import { GatewayError, isAbortError, raceAbort, upstreamErrorFromResponse, upstreamFetch } from "@/gateway/types";
import { authenticateApiKey } from "@/lib/auth";
import { debitFixedCredits } from "@/lib/credits";
import { env, providerKey } from "@/lib/env";
import { errorJson, getApiToken, json, NO_STORE } from "@/lib/http";
import {
  computeUnitCredits,
  computeVideoCredits,
  IMAGE_MODEL_IDS,
  type CatalogModel,
  type ModelKind,
} from "@/lib/models";
import { resolveRuntimeModel } from "@/lib/model-runtime";
import { planOf } from "@/lib/plans";
import { acquireConcurrency, checkRateLimit, rateLimitHeaders, type RateLimitResult } from "@/lib/ratelimit";
import type { AuthUser } from "@/lib/types";

const UNAUTHORIZED = "Invalid or missing API key. Send 'Authorization: Bearer <key>' or 'x-api-key: <key>' header.";
const MAX_JSON_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_MULTIPART_MEDIA_BYTES = 25 * 1024 * 1024;

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function fmt(n: number): string {
  return String(Math.round(n * 1e6) / 1e6);
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function newRequestId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function safeErrorMessage(err: unknown): string {
  if (env.isProduction) return "Đã có lỗi máy chủ nội bộ.";
  return err instanceof Error ? err.message : String(err);
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new GatewayError(413, `Kích thước payload vượt quá giới hạn ${Math.round(maxBytes / (1024 * 1024))} MB.`, {
      type: "invalid_request_error",
      code: "body_too_large",
    });
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await raceAbort(reader.read(), req.signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new GatewayError(413, `Kích thước payload vượt quá giới hạn ${Math.round(maxBytes / (1024 * 1024))} MB.`, {
          type: "invalid_request_error",
          code: "body_too_large",
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function checkQuota(userId: string, requiredCredits: number): Promise<void> {
  if (env.BILLING_DISABLED || requiredCredits <= 0) return;
  const [u] = await db
    .select({ planCredits: t.users.planCredits, creditBalance: t.users.creditBalance })
    .from(t.users)
    .where(eq(t.users.id, userId))
    .limit(1);
  if (!u) {
    throw new GatewayError(401, "Invalid API key or inactive account.", {
      type: "authentication_error",
      code: "invalid_api_key",
    });
  }
  const available = num(u.planCredits) + num(u.creditBalance);
  if (available < requiredCredits) {
    throw new GatewayError(
      402,
      `Số dư không đủ cho request này (ước tính ${fmt(requiredCredits)} credits, hiện có ${fmt(available)} credits). Hãy nạp thêm credits.`,
      { type: "insufficient_quota", code: "insufficient_quota" },
    );
  }
}

// ---------------------------------------------------------------------------
// POST /v1/images/generations
// ---------------------------------------------------------------------------

export async function runImageGeneration(opts: {
  auth: AuthUser;
  apiKeyId: string | null;
  body: unknown;
  signal?: AbortSignal;
}): Promise<Response> {
  const started = Date.now();
  let model: CatalogModel | undefined;
  let rl: RateLimitResult | null = null;
  let releaseConc: (() => void) | null = null;
  const relConc = () => {
    const fn = releaseConc;
    releaseConc = null;
    fn?.();
  };

  try {
    const parsed = parseImageRequest(opts.body);
    if (!parsed.ok) {
      throw new GatewayError(parsed.issue.status, parsed.issue.message, {
        type: parsed.issue.type,
        code: parsed.issue.code,
      });
    }
    const input = parsed.input;

    const resolved = await resolveRuntimeModel(input.model);
    if (resolved.status === "not_found" || resolved.model.kind !== "image") {
      throw new GatewayError(
        404,
        `Image model "${input.model}" not found. Available image models: ${IMAGE_MODEL_IDS.join(", ")}.`,
        { type: "invalid_request_error", code: "model_not_found" },
      );
    }
    if (resolved.status === "disabled") {
      throw new GatewayError(404, `Model "${resolved.model.id}" hiện đang tạm tắt.`, {
        type: "invalid_request_error",
        code: "model_not_found",
      });
    }
    const found = resolved.model;
    model = found;

    const plan = planOf(opts.auth.plan);
    rl = checkRateLimit(opts.auth.id, plan);
    if (!rl.ok) {
      throw new GatewayError(429, `Rate limit reached for plan ${plan.name}: ${rl.limit} requests/minute.`, {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
      });
    }
    try {
      releaseConc = acquireConcurrency(opts.auth.id, plan);
    } catch {
      throw new GatewayError(429, `Concurrency limit reached for plan ${plan.name}.`, {
        type: "rate_limit_error",
        code: "concurrency_limit",
      });
    }

    const estCredits = computeUnitCredits(found, input.n);
    await checkQuota(opts.auth.id, estCredits);

    const pk = providerKey("openai");
    if (!pk.configured || !pk.apiKey) {
      throw new GatewayError(503, "Chưa cấu hình API key upstream (Dulaa API).", {
        type: "api_error",
        code: "provider_not_configured",
        provider: "openai",
      });
    }

    const upstreamBody = buildImageUpstreamBody({ ...input, model: found.upstreamId });
    const upstreamRes = await upstreamFetch(
      joinUrl(pk.baseUrl, "/images/generations"),
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${pk.apiKey}` },
        body: JSON.stringify(upstreamBody),
      },
      opts.signal,
      env.GATEWAY_TIMEOUT_MS,
    );

    if (!upstreamRes.ok) {
      throw await upstreamErrorFromResponse(upstreamRes, "Image Generation");
    }

    let data: Record<string, unknown>;
    try {
      data = (await raceAbort(upstreamRes.json(), opts.signal)) as Record<string, unknown>;
    } finally {
      relConc();
    }

    const usage = parseUsage(data?.usage);
    const produced = Array.isArray(data?.data) ? Math.max(1, data.data.length) : input.n;
    const unitCredits = computeUnitCredits(found, produced);
    const requestId = newRequestId();

    let charged = 0;
    if (usage && (found.pricing.inputCreditsPerM > 0 || found.pricing.outputCreditsPerM > 0)) {
      charged = await debitSafely({
        userId: opts.auth.id,
        model: found.id,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        requestId,
        streamed: false,
        pricingOverride: found.pricing,
      });
    } else if (unitCredits > 0) {
      try {
        const d = await debitFixedCredits({
          userId: opts.auth.id,
          model: found.id,
          credits: unitCredits,
          description: `Tạo ${produced} ảnh bằng ${found.id}`,
          requestId,
        });
        charged = d.charged;
      } catch (err) {
        console.warn("[media] debitFixedCredits failed:", err);
      }
    }

    await logRequest({
      userId: opts.auth.id,
      apiKeyId: opts.apiKeyId,
      model: found.id,
      status: 200,
      promptTokens: usage?.prompt_tokens ?? 0,
      completionTokens: usage?.completion_tokens ?? 0,
      credits: charged,
      latencyMs: Date.now() - started,
      streamed: false,
      provider: found.provider,
    });

    return json(data, { headers: new Headers({ ...NO_STORE, ...rateLimitHeaders(rl) }) });
  } catch (err) {
    relConc();
    const latencyMs = Date.now() - started;
    if (isAbortError(err)) {
      if (model) {
        void logRequest({
          userId: opts.auth.id,
          apiKeyId: opts.apiKeyId,
          model: model.id,
          status: 499,
          latencyMs,
          provider: model.provider,
          error: "client_closed_request",
        });
      }
      return new Response(null, { status: 499, statusText: "Client Closed Request", headers: new Headers(NO_STORE) });
    }
    const ge =
      err instanceof GatewayError
        ? err
        : new GatewayError(500, safeErrorMessage(err), { type: "server_error" });
    if (model) {
      void logRequest({
        userId: opts.auth.id,
        apiKeyId: opts.apiKeyId,
        model: model.id,
        status: ge.status,
        latencyMs,
        provider: model.provider,
        error: ge.message,
      });
    }
    return errorResponse(ge, rl);
  }
}

// ---------------------------------------------------------------------------
// Generic authenticated media proxy (image edits, videos, speech, STT, voices)
// ---------------------------------------------------------------------------

async function resolveStrictMediaModel(modelId: string | undefined, expectedKind: ModelKind): Promise<CatalogModel | undefined> {
  if (!modelId) return undefined;
  const resolved = await resolveRuntimeModel(modelId);
  if (resolved.status === "not_found") {
    throw new GatewayError(404, `Model "${modelId}" not found.`, {
      type: "invalid_request_error",
      code: "model_not_found",
    });
  }
  if (resolved.status === "disabled") {
    throw new GatewayError(404, `Model "${resolved.model.id}" hiện đang tạm tắt.`, {
      type: "invalid_request_error",
      code: "model_not_found",
    });
  }
  if (resolved.model.kind !== expectedKind) {
    throw new GatewayError(
      400,
      `Model "${resolved.model.id}" thuộc nhóm ${resolved.model.kind}, không dùng được cho endpoint nhóm ${expectedKind}.`,
      {
        type: "invalid_request_error",
        code: "unsupported_model_kind",
      },
    );
  }
  return resolved.model;
}

function estimateAndValidatePostMedia(
  kind: ModelKind,
  upstreamPath: string,
  model: CatalogModel,
  fields: Record<string, unknown>,
): number {
  if (kind === "image") {
    const rawN = fields.n;
    const n = rawN === undefined || rawN === "" ? 1 : Number(rawN);
    if (!Number.isInteger(n) || n < 1 || n > 10) {
      throw new GatewayError(400, "'n' phải là số nguyên từ 1 đến 10.", {
        type: "invalid_request_error",
        code: "invalid_n",
      });
    }
    return computeUnitCredits(model, n);
  }
  if (kind === "video") {
    const rawDur = fields.duration ?? fields.seconds;
    const sec = rawDur === undefined || rawDur === "" ? 5 : Number(rawDur);
    if (!Number.isFinite(sec) || sec <= 0 || sec > 30) {
      throw new GatewayError(400, "'duration'/'seconds' phải từ 1 đến 30 giây.", {
        type: "invalid_request_error",
        code: "invalid_duration",
      });
    }
    const rawRes =
      typeof fields.resolution === "string" && fields.resolution.trim()
        ? fields.resolution.trim()
        : typeof fields.size === "string" && fields.size.trim()
          ? fields.size.trim()
          : undefined;
    const priced = computeVideoCredits(model, sec, rawRes);
    if (!priced.ok) {
      throw new GatewayError(
        400,
        `Model "${model.id}" không hỗ trợ độ phân giải "${rawRes}". Hỗ trợ: ${priced.supported.join(", ")}.`,
        {
          type: "invalid_request_error",
          code: "invalid_resolution",
        },
      );
    }
    return priced.credits;
  }
  if (kind === "audio") {
    if (upstreamPath === "/audio/speech") {
      const text =
        typeof fields.input === "string"
          ? fields.input.trim()
          : typeof fields.text === "string"
            ? fields.text.trim()
            : "";
      if (!text) {
        throw new GatewayError(400, "'input' là bắt buộc và không được rỗng.", {
          type: "invalid_request_error",
          code: "invalid_input",
        });
      }
      const kchars = Math.max(0.05, text.length / 1000);
      return computeUnitCredits(model, kchars);
    }
    if (upstreamPath === "/audio/transcriptions") {
      // Pre-flight minimum check (1 minute); actual charge computed from STT response.
      return computeUnitCredits(model, 1);
    }
    return computeUnitCredits(model, 1);
  }
  return computeUnitCredits(model, 1);
}

export async function runMediaProxy(
  req: Request,
  opts: {
    kind: ModelKind;
    upstreamPath: string;
    method: "GET" | "POST";
    defaultModelId?: string;
    allowedQueryParams?: string[];
  },
): Promise<Response> {
  const started = Date.now();
  const token = getApiToken(req);
  let auth: { user: AuthUser; keyId: string } | null = null;
  try {
    auth = token ? await authenticateApiKey(token) : null;
  } catch {
    auth = null;
  }
  if (!auth) {
    return errorJson(401, UNAUTHORIZED, "authentication_error", "invalid_api_key");
  }

  let rl: RateLimitResult | null = null;
  let releaseConc: (() => void) | null = null;
  const relConc = () => {
    const fn = releaseConc;
    releaseConc = null;
    fn?.();
  };
  let resolvedModel: CatalogModel | undefined;

  try {
    const plan = planOf(auth.user.plan);
    rl = checkRateLimit(auth.user.id, plan);
    if (!rl.ok) {
      throw new GatewayError(429, `Rate limit reached for plan ${plan.name}.`, {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
      });
    }
    try {
      releaseConc = acquireConcurrency(auth.user.id, plan);
    } catch {
      throw new GatewayError(429, `Concurrency limit reached for plan ${plan.name}.`, {
        type: "rate_limit_error",
        code: "concurrency_limit",
      });
    }

    const pk = providerKey("openai");
    if (!pk.configured || !pk.apiKey) {
      throw new GatewayError(503, "Chưa cấu hình API key upstream (Dulaa API).", {
        type: "api_error",
        code: "provider_not_configured",
        provider: "openai",
      });
    }

    const url = new URL(req.url);
    const allowedParams = new Set(opts.allowedQueryParams ?? []);
    const filteredParams = new URLSearchParams();
    if (allowedParams.size > 0) {
      for (const [k, v] of url.searchParams.entries()) {
        if (allowedParams.has(k)) filteredParams.append(k, v);
      }
    }
    const qs = filteredParams.toString();
    const targetUrl = joinUrl(pk.baseUrl, opts.upstreamPath) + (qs ? `?${qs}` : "");
    const headers = new Headers({ authorization: `Bearer ${pk.apiKey}` });
    let fetchBody: BodyInit | undefined;
    let estCredits = 0;
    let unitSummary = "";

    if (opts.method === "POST") {
      const ct = req.headers.get("content-type") ?? "";
      if (ct.includes("multipart/form-data")) {
        const rawBytes = await readBoundedBytes(req, MAX_MULTIPART_MEDIA_BYTES);
        const copy = new Uint8Array(rawBytes.byteLength);
        copy.set(rawBytes);
        const fd = await new Response(copy, { headers: { "content-type": ct } }).formData();
        const modelRaw = fd.get("model");
        const modelId =
          typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : opts.defaultModelId;
        resolvedModel = await resolveStrictMediaModel(modelId, opts.kind);
        const fields: Record<string, unknown> = {};
        for (const [k, v] of fd.entries()) {
          if (typeof v === "string") fields[k] = v;
        }
        if (resolvedModel) {
          fd.set("model", resolvedModel.upstreamId);
          estCredits = estimateAndValidatePostMedia(opts.kind, opts.upstreamPath, resolvedModel, fields);
          unitSummary = `${opts.upstreamPath} (${resolvedModel.id})`;
        }
        fetchBody = fd;
      } else {
        const rawBytes = await readBoundedBytes(req, MAX_JSON_MEDIA_BYTES);
        const rawText = new TextDecoder().decode(rawBytes);
        let parsedBody: Record<string, unknown> = {};
        if (rawText.trim()) {
          let rawVal: unknown;
          try {
            rawVal = JSON.parse(rawText);
          } catch {
            throw new GatewayError(400, "JSON không hợp lệ.", {
              type: "invalid_request_error",
              code: "invalid_json",
            });
          }
          if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) {
            throw new GatewayError(400, "Body phải là một JSON object.", {
              type: "invalid_request_error",
              code: "invalid_json",
            });
          }
          parsedBody = rawVal as Record<string, unknown>;
        }
        const modelId =
          typeof parsedBody.model === "string" && parsedBody.model.trim()
            ? parsedBody.model.trim()
            : opts.defaultModelId;
        resolvedModel = await resolveStrictMediaModel(modelId, opts.kind);
        if (resolvedModel) {
          parsedBody.model = resolvedModel.upstreamId;
          estCredits = estimateAndValidatePostMedia(opts.kind, opts.upstreamPath, resolvedModel, parsedBody);
          unitSummary = `${opts.upstreamPath} (${resolvedModel.id})`;
        }
        headers.set("content-type", "application/json");
        fetchBody = JSON.stringify(parsedBody);
      }
      await checkQuota(auth.user.id, estCredits);
    } else if (opts.defaultModelId) {
      resolvedModel = await resolveStrictMediaModel(opts.defaultModelId, opts.kind);
    }

    const upstreamRes = await upstreamFetch(
      targetUrl,
      { method: opts.method, headers, ...(fetchBody !== undefined ? { body: fetchBody } : {}) },
      req.signal,
      env.GATEWAY_TIMEOUT_MS,
    );

    if (!upstreamRes.ok) {
      throw await upstreamErrorFromResponse(upstreamRes, `Media (${opts.upstreamPath})`);
    }

    const logModelId = resolvedModel?.id ?? opts.defaultModelId ?? `${opts.kind}-proxy`;
    const outHeaders = new Headers(NO_STORE);
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) outHeaders.set(k, v);

    // Special case: STT JSON response lets us meter actual audio duration or text length.
    if (opts.method === "POST" && opts.upstreamPath === "/audio/transcriptions") {
      let data: Record<string, unknown>;
      try {
        data = (await raceAbort(upstreamRes.json(), req.signal)) as Record<string, unknown>;
      } finally {
        relConc();
      }
      let charged = 0;
      if (resolvedModel) {
        const unit = resolvedModel.unitPricing?.unit ?? "minute";
        const textLen = typeof data?.text === "string" ? data.text.trim().length : 0;
        const durSec =
          typeof data?.duration === "number" && Number.isFinite(data.duration) && data.duration > 0
            ? data.duration
            : 0;
        let units = 1;
        if (unit === "kchar") {
          units = textLen > 0 ? Math.max(0.05, textLen / 1000) : durSec > 0 ? Math.max(0.05, (durSec / 60) * 0.9) : 0.1;
        } else if (unit === "hour") {
          const mins = durSec > 0 ? durSec / 60 : Math.max(1 / 60, textLen / 900);
          units = Math.max(1 / 3600, mins / 60);
        } else {
          units = durSec > 0 ? Math.max(1 / 60, durSec / 60) : Math.max(1 / 60, textLen / 900);
        }
        const actualCredits = computeUnitCredits(resolvedModel, units);
        if (actualCredits > 0) {
          try {
            const d = await debitFixedCredits({
              userId: auth.user.id,
              model: logModelId,
              credits: actualCredits,
              description: unitSummary || `Gọi ${opts.upstreamPath}`,
              requestId: newRequestId(),
            });
            charged = d.charged;
          } catch (err) {
            console.warn("[media] debitFixedCredits STT failed:", err);
          }
        }
      }
      void logRequest({
        userId: auth.user.id,
        apiKeyId: auth.keyId,
        model: logModelId,
        status: upstreamRes.status,
        promptTokens: 0,
        completionTokens: 0,
        credits: charged,
        latencyMs: Date.now() - started,
        streamed: false,
        provider: "openai",
      });
      return json(data, { status: upstreamRes.status, headers: outHeaders });
    }

    let charged = 0;
    if (opts.method === "POST" && estCredits > 0 && resolvedModel) {
      try {
        const d = await debitFixedCredits({
          userId: auth.user.id,
          model: logModelId,
          credits: estCredits,
          description: unitSummary || `Gọi ${opts.upstreamPath}`,
          requestId: newRequestId(),
        });
        charged = d.charged;
      } catch (err) {
        console.warn("[media] debitFixedCredits failed:", err);
      }
    }

    void logRequest({
      userId: auth.user.id,
      apiKeyId: auth.keyId,
      model: logModelId,
      status: upstreamRes.status,
      promptTokens: 0,
      completionTokens: 0,
      credits: charged,
      latencyMs: Date.now() - started,
      streamed: false,
      provider: "openai",
    });

    const respCt = upstreamRes.headers.get("content-type");
    if (respCt) outHeaders.set("content-type", respCt);
    const disp = upstreamRes.headers.get("content-disposition");
    if (disp) outHeaders.set("content-disposition", disp);

    if (!upstreamRes.body) {
      relConc();
      return new Response(null, { status: upstreamRes.status, headers: outHeaders });
    }

    const reader = upstreamRes.body.getReader();
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (closed) return;
        try {
          const { done, value } = await raceAbort(reader.read(), req.signal);
          if (done) {
            closed = true;
            relConc();
            controller.close();
            return;
          }
          if (value) controller.enqueue(value);
        } catch (err) {
          closed = true;
          relConc();
          void reader.cancel(err).catch(() => {});
          try {
            controller.close();
          } catch {
            /* closed */
          }
        }
      },
      cancel(reason) {
        closed = true;
        relConc();
        void reader.cancel(reason).catch(() => {});
      },
    });

    return new Response(stream, { status: upstreamRes.status, headers: outHeaders });
  } catch (err) {
    relConc();
    const latencyMs = Date.now() - started;
    if (isAbortError(err)) {
      void logRequest({
        userId: auth.user.id,
        apiKeyId: auth.keyId,
        model: resolvedModel?.id ?? opts.defaultModelId ?? `${opts.kind}-proxy`,
        status: 499,
        latencyMs,
        provider: "openai",
        error: "client_closed_request",
      });
      return new Response(null, { status: 499, statusText: "Client Closed Request", headers: new Headers(NO_STORE) });
    }
    const ge =
      err instanceof GatewayError
        ? err
        : new GatewayError(500, safeErrorMessage(err), { type: "server_error" });
    void logRequest({
      userId: auth.user.id,
      apiKeyId: auth.keyId,
      model: resolvedModel?.id ?? opts.defaultModelId ?? `${opts.kind}-proxy`,
      status: ge.status,
      latencyMs,
      provider: "openai",
      error: ge.message,
    });
    return errorResponse(ge, rl);
  }
}
