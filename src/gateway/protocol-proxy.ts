/**
 * Native protocol gateways for Anthropic Messages (`POST /v1/messages`) and
 * OpenAI Responses (`POST /v1/responses`), forwarding directly to Dulaa API
 * with the same rate limiting, quota pre-check, atomic billing, and request logging.
 */

import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import * as t from "@/db/schema";
import { debitSafely, errorResponse, logRequest } from "@/gateway/runner";
import { parseUsage } from "@/gateway/openai";
import { parseSSEJson } from "@/gateway/sse";
import { estimateTokens } from "@/gateway/tokens";
import { GatewayError, isAbortError, raceAbort, upstreamErrorFromResponse, upstreamFetch } from "@/gateway/types";
import { debitForUsage } from "@/lib/credits";
import { env, providerKey } from "@/lib/env";
import { json, NO_STORE } from "@/lib/http";
import { CHAT_MODEL_IDS, computeCredits, type CatalogModel } from "@/lib/models";
import { resolveRuntimeModel } from "@/lib/model-runtime";
import { planOf } from "@/lib/plans";
import {
  acquireConcurrency,
  checkRateLimit,
  checkTokenBudget,
  rateLimitHeaders,
  recordTokens,
  type RateLimitResult,
} from "@/lib/ratelimit";
import type { AuthUser, OpenAIUsage } from "@/lib/types";

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function fmt(n: number): string {
  return String(Math.round(n * 1e6) / 1e6);
}

function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

function newRequestId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function anthropicErrorResponse(ge: GatewayError, rl: RateLimitResult | null): Response {
  const headers = new Headers(NO_STORE);
  if (rl) {
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) headers.set(k, v);
    if (ge.status === 429 && rl.retryAfter > 0) headers.set("retry-after", String(rl.retryAfter));
  }
  return json(
    {
      type: "error",
      error: {
        type: ge.type,
        code: ge.code ?? null,
        message: ge.message,
      },
    },
    { status: ge.status, headers },
  );
}

function estimatePayloadTokens(val: unknown): number {
  try {
    return Math.max(1, estimateTokens(typeof val === "string" ? val : JSON.stringify(val)));
  } catch {
    return 16;
  }
}

function anthropicUsageToOpenAI(raw: unknown): OpenAIUsage {
  if (!raw || typeof raw !== "object") return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const u = raw as Record<string, unknown>;
  const input =
    Math.max(0, Math.round(num(u.input_tokens))) +
    Math.max(0, Math.round(num(u.cache_creation_input_tokens))) +
    Math.max(0, Math.round(num(u.cache_read_input_tokens)));
  const output = Math.max(0, Math.round(num(u.output_tokens)));
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

function responsesUsageToOpenAI(raw: unknown): OpenAIUsage {
  const parsed = parseUsage(raw);
  if (parsed) return parsed;
  if (!raw || typeof raw !== "object") return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const u = raw as Record<string, unknown>;
  const p = Math.max(0, Math.round(num(u.input_tokens ?? u.prompt_tokens)));
  const c = Math.max(0, Math.round(num(u.output_tokens ?? u.completion_tokens)));
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

/** Pre-flight rate limit, token budget, concurrency, quota & provider resolution. */
async function prepareChatDispatch(opts: {
  auth: AuthUser;
  modelInput: unknown;
  promptEstimate: number;
  maxTokens: number;
  errorStyle: "openai" | "anthropic";
}): Promise<{
  model: CatalogModel;
  rl: RateLimitResult;
  relConc: () => void;
  apiKey: string;
  baseUrl: string;
}> {
  const rawModel = typeof opts.modelInput === "string" ? opts.modelInput.trim() : "";
  const resolved = await resolveRuntimeModel(rawModel);
  if (resolved.status === "not_found") {
    throw new GatewayError(
      404,
      `Model "${rawModel}" not found. Available chat models: ${CHAT_MODEL_IDS.join(", ")}.`,
      {
        type: opts.errorStyle === "anthropic" ? "not_found_error" : "invalid_request_error",
        code: "model_not_found",
      },
    );
  }
  if (resolved.status === "disabled") {
    throw new GatewayError(404, `Model "${resolved.model.id}" hiện đang tạm tắt.`, {
      type: opts.errorStyle === "anthropic" ? "not_found_error" : "invalid_request_error",
      code: "model_not_found",
    });
  }
  const model = resolved.model;
  if (model.kind !== "chat") {
    throw new GatewayError(
      400,
      `Model "${model.id}" thuộc nhóm ${model.kind}, vui lòng gọi qua endpoint ${model.endpoints[0] ?? "/v1"}.`,
      { type: "invalid_request_error", code: "unsupported_model_kind" },
    );
  }

  const plan = planOf(opts.auth.plan);
  const rl = checkRateLimit(opts.auth.id, plan);
  if (!rl.ok) {
    throw new GatewayError(
      429,
      `Rate limit reached for plan ${plan.name}: ${rl.limit} requests/minute. Retry after ${rl.retryAfter}s.`,
      { type: "rate_limit_error", code: "rate_limit_exceeded" },
    );
  }

  const maxTok = Math.min(opts.maxTokens, model.maxOutput);
  if (plan.tpd > 0) {
    const tb = checkTokenBudget(opts.auth.id, plan, opts.promptEstimate + maxTok);
    if (!tb.ok) {
      throw new GatewayError(
        429,
        `Daily token budget reached (${tb.used}/${tb.limit} tokens today). Resets at 00:00 UTC.`,
        { type: "rate_limit_error", code: "token_budget_exceeded" },
      );
    }
  }

  const release = (() => {
    try {
      return acquireConcurrency(opts.auth.id, plan);
    } catch {
      throw new GatewayError(
        429,
        `Concurrency limit reached for plan ${plan.name} (max ${plan.concurrency} simultaneous requests).`,
        { type: "rate_limit_error", code: "concurrency_limit" },
      );
    }
  })();

  let released = false;
  const relConc = () => {
    if (released) return;
    released = true;
    release();
  };

  try {
    if (!env.BILLING_DISABLED) {
      const estimate = computeCredits(model, opts.promptEstimate, maxTok);
      const [u] = await db
        .select({ planCredits: t.users.planCredits, creditBalance: t.users.creditBalance })
        .from(t.users)
        .where(eq(t.users.id, opts.auth.id))
        .limit(1);
      if (!u) {
        throw new GatewayError(401, "Invalid API key or inactive account.", {
          type: "authentication_error",
          code: "invalid_api_key",
        });
      }
      const available = num(u.planCredits) + num(u.creditBalance);
      if (available < estimate) {
        throw new GatewayError(
          402,
          `Số dư không đủ cho request này (ước tính ${fmt(estimate)} credits, hiện có ${fmt(available)} credits). Hãy nạp thêm credits hoặc nâng cấp gói.`,
          { type: "insufficient_quota", code: "insufficient_quota" },
        );
      }
    }

    const pk = providerKey("openai");
    if (!pk.configured || !pk.apiKey) {
      throw new GatewayError(503, "Chưa cấu hình API key upstream (Dulaa API).", {
        type: "api_error",
        code: "provider_not_configured",
        provider: "openai",
      });
    }

    return { model, rl, relConc, apiKey: pk.apiKey, baseUrl: pk.baseUrl };
  } catch (err) {
    relConc();
    throw err;
  }
}

/**
 * Forward raw SSE bytes immediately to the client while parsing JSON `data:` lines
 * in the background to extract exact upstream usage and settle billing on finish/abort.
 */
function streamRawSseWithMetering(opts: {
  upstreamRes: Response;
  rl: RateLimitResult;
  signal?: AbortSignal;
  relConc: () => void;
  promptFallback: number;
  extractEvent: (ev: Record<string, unknown>) => { usage?: OpenAIUsage; deltaText?: string };
  onComplete: (usage: OpenAIUsage, status: number, error: string | null) => Promise<void>;
}): Response {
  const upstreamBody = opts.upstreamRes.body;
  if (!upstreamBody) {
    opts.relConc();
    throw new GatewayError(502, "Upstream trả về SSE stream rỗng.", { type: "upstream_error", code: "empty_stream" });
  }

  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = "";
  let capturedUsage: OpenAIUsage | null = null;
  let capturedText = "";
  let settled = false;

  const inspectChunkText = (chunkText: string, isFinal = false) => {
    lineBuffer += chunkText;
    let heldCr = "";
    if (!isFinal && lineBuffer.endsWith("\r")) {
      heldCr = "\r";
      lineBuffer = lineBuffer.slice(0, -1);
    }
    const normalized = lineBuffer.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    lineBuffer = (lines.pop() ?? "") + heldCr;
    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      const ev = parseSSEJson<Record<string, unknown>>(payload);
      if (!ev) return;
      const parsed = opts.extractEvent(ev);
      if (parsed.usage) {
        const promptTokens = Math.max(capturedUsage?.prompt_tokens ?? 0, parsed.usage.prompt_tokens);
        const completionTokens = Math.max(capturedUsage?.completion_tokens ?? 0, parsed.usage.completion_tokens);
        const totalTokens = Math.max(
          capturedUsage?.total_tokens ?? 0,
          parsed.usage.total_tokens,
          promptTokens + completionTokens,
        );
        capturedUsage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
        };
      }
      if (parsed.deltaText) capturedText += parsed.deltaText;
    };
    for (const line of lines) processLine(line);
    if (isFinal && lineBuffer) {
      for (const rem of lineBuffer.replace(/\r\n/g, "\n").split("\n")) processLine(rem);
      lineBuffer = "";
    }
  };

  const finalize = async (status: number, error: string | null) => {
    if (settled) return;
    settled = true;
    try {
      const tail = decoder.decode();
      if (tail || lineBuffer) inspectChunkText(tail, true);
      let finalUsage: OpenAIUsage;
      if (capturedUsage && (capturedUsage.prompt_tokens > 0 || capturedUsage.completion_tokens > 0)) {
        const compTokens =
          capturedUsage.completion_tokens === 0 && capturedText
            ? Math.max(1, estimateTokens(capturedText))
            : capturedUsage.completion_tokens;
        finalUsage = {
          prompt_tokens: capturedUsage.prompt_tokens,
          completion_tokens: compTokens,
          total_tokens: Math.max(capturedUsage.total_tokens, capturedUsage.prompt_tokens + compTokens),
        };
      } else {
        const compEst = capturedText ? Math.max(1, estimateTokens(capturedText)) : 0;
        finalUsage = {
          prompt_tokens: opts.promptFallback,
          completion_tokens: compEst,
          total_tokens: opts.promptFallback + compEst,
        };
      }
      await opts.onComplete(finalUsage, status, error);
    } finally {
      opts.relConc();
    }
  };

  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;
      try {
        const { done, value } = await raceAbort(reader.read(), opts.signal);
        if (done) {
          closed = true;
          await finalize(200, null);
          controller.close();
          return;
        }
        if (value) {
          inspectChunkText(decoder.decode(value, { stream: true }));
          controller.enqueue(value);
        }
      } catch (err) {
        closed = true;
        await finalize(isAbortError(err) ? 499 : 502, isAbortError(err) ? "client_closed_request" : errMessage(err));
        void reader.cancel(err).catch(() => {});
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    async cancel(reason) {
      closed = true;
      await finalize(499, "client_closed_request");
      void reader.cancel(reason).catch(() => {});
    },
  });

  const headers = new Headers({
    "content-type": opts.upstreamRes.headers.get("content-type") || "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    ...rateLimitHeaders(opts.rl),
  });
  return new Response(stream, { status: 200, headers });
}

// ---------------------------------------------------------------------------
// 1. Anthropic Messages: POST /v1/messages
// ---------------------------------------------------------------------------

export async function runAnthropicMessages(opts: {
  auth: AuthUser;
  apiKeyId: string | null;
  body: Record<string, unknown>;
  headers?: Headers;
  ip?: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const started = Date.now();
  let model: CatalogModel | undefined;
  let rl: RateLimitResult | null = null;
  let relConc: (() => void) | null = null;

  try {
    if (!opts.body || typeof opts.body !== "object" || Array.isArray(opts.body)) {
      throw new GatewayError(400, "Body phải là một JSON object.", {
        type: "invalid_request_error",
        code: "invalid_json",
      });
    }
    const messages = opts.body.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new GatewayError(400, "'messages' là bắt buộc và phải là mảng không rỗng.", {
        type: "invalid_request_error",
        code: "invalid_messages",
      });
    }

    const reqMax = posInt(opts.body.max_tokens);
    const promptEst = estimatePayloadTokens({ system: opts.body.system, messages, tools: opts.body.tools });

    const prep = await prepareChatDispatch({
      auth: opts.auth,
      modelInput: opts.body.model,
      promptEstimate: promptEst,
      maxTokens: reqMax ?? 4096,
      errorStyle: "anthropic",
    });
    model = prep.model;
    rl = prep.rl;
    relConc = prep.relConc;

    const isStream = opts.body.stream === true;
    const maxTokens = Math.min(reqMax ?? 4096, model.maxOutput);
    const upstreamBody: Record<string, unknown> = {
      ...opts.body,
      model: model.upstreamId,
      max_tokens: maxTokens,
      stream: isStream,
    };

    const reqHeaders = new Headers({
      "content-type": "application/json",
      "x-api-key": prep.apiKey,
      authorization: `Bearer ${prep.apiKey}`,
      "anthropic-version": opts.headers?.get("anthropic-version") || "2023-06-01",
    });
    const beta = opts.headers?.get("anthropic-beta");
    if (beta) reqHeaders.set("anthropic-beta", beta);

    const upstreamRes = await upstreamFetch(
      joinUrl(prep.baseUrl, "/messages"),
      { method: "POST", headers: reqHeaders, body: JSON.stringify(upstreamBody) },
      opts.signal,
      env.GATEWAY_TIMEOUT_MS,
    );

    if (!upstreamRes.ok) {
      throw await upstreamErrorFromResponse(upstreamRes, "Anthropic Messages");
    }

    const activeModel = model;
    const activeRl = rl;
    const requestId = newRequestId();

    if (isStream) {
      return streamRawSseWithMetering({
        upstreamRes,
        rl: activeRl,
        signal: opts.signal,
        relConc: prep.relConc,
        promptFallback: promptEst,
        extractEvent: (ev) => {
          const evType = ev.type;
          if (evType === "message_start" && ev.message && typeof ev.message === "object") {
            const msg = ev.message as Record<string, unknown>;
            if (msg.usage) return { usage: anthropicUsageToOpenAI(msg.usage) };
          }
          if (evType === "message_delta" && ev.usage) {
            return { usage: anthropicUsageToOpenAI(ev.usage) };
          }
          if (evType === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
            const d = ev.delta as Record<string, unknown>;
            const txt =
              typeof d.text === "string"
                ? d.text
                : typeof d.thinking === "string"
                  ? d.thinking
                  : typeof d.partial_json === "string"
                    ? d.partial_json
                    : "";
            if (txt) return { deltaText: txt };
          }
          return {};
        },
        onComplete: async (finalUsage, status, error) => {
          const charged =
            finalUsage.prompt_tokens > 0 || finalUsage.completion_tokens > 0
              ? await debitSafely({
                  userId: opts.auth.id,
                  model: activeModel.id,
                  promptTokens: finalUsage.prompt_tokens,
                  completionTokens: finalUsage.completion_tokens,
                  requestId,
                  streamed: true,
                  pricingOverride: activeModel.pricing,
                })
              : 0;
          recordTokens(opts.auth.id, finalUsage.prompt_tokens + finalUsage.completion_tokens);
          await logRequest({
            userId: opts.auth.id,
            apiKeyId: opts.apiKeyId,
            model: activeModel.id,
            status,
            promptTokens: finalUsage.prompt_tokens,
            completionTokens: finalUsage.completion_tokens,
            credits: charged,
            latencyMs: Date.now() - started,
            streamed: true,
            provider: activeModel.provider,
            error,
          });
        },
      });
    }

    let data: Record<string, unknown>;
    try {
      data = (await raceAbort(upstreamRes.json(), opts.signal)) as Record<string, unknown>;
    } finally {
      prep.relConc();
      relConc = null;
    }

    if (data && typeof data === "object") data.model = activeModel.id;
    const usage = anthropicUsageToOpenAI(data?.usage);
    const estComp = estimatePayloadTokens(data?.content ?? "");
    const finalUsage =
      usage.prompt_tokens > 0 || usage.completion_tokens > 0
        ? usage
        : {
            prompt_tokens: promptEst,
            completion_tokens: estComp,
            total_tokens: promptEst + estComp,
          };

    const charged = await debitSafely({
      userId: opts.auth.id,
      model: activeModel.id,
      promptTokens: finalUsage.prompt_tokens,
      completionTokens: finalUsage.completion_tokens,
      requestId,
      streamed: false,
      pricingOverride: activeModel.pricing,
    });
    recordTokens(opts.auth.id, finalUsage.total_tokens);
    await logRequest({
      userId: opts.auth.id,
      apiKeyId: opts.apiKeyId,
      model: activeModel.id,
      status: 200,
      promptTokens: finalUsage.prompt_tokens,
      completionTokens: finalUsage.completion_tokens,
      credits: charged,
      latencyMs: Date.now() - started,
      streamed: false,
      provider: activeModel.provider,
    });

    return json(data, { headers: new Headers({ ...NO_STORE, ...rateLimitHeaders(activeRl) }) });
  } catch (err) {
    relConc?.();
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
        : new GatewayError(500, env.isProduction ? "Đã có lỗi máy chủ nội bộ." : errMessage(err), {
            type: "api_error",
            code: "internal_error",
          });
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
    return anthropicErrorResponse(ge, rl);
  }
}

// ---------------------------------------------------------------------------
// 2. OpenAI Responses: POST /v1/responses
// ---------------------------------------------------------------------------

export async function runOpenAIResponses(opts: {
  auth: AuthUser;
  apiKeyId: string | null;
  body: Record<string, unknown>;
  ip?: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const started = Date.now();
  let model: CatalogModel | undefined;
  let rl: RateLimitResult | null = null;
  let relConc: (() => void) | null = null;

  try {
    if (!opts.body || typeof opts.body !== "object" || Array.isArray(opts.body)) {
      throw new GatewayError(400, "Body phải là một JSON object.", {
        type: "invalid_request_error",
        code: "invalid_json",
      });
    }

    const input = opts.body.input;
    const prevId = typeof opts.body.previous_response_id === "string" ? opts.body.previous_response_id.trim() : "";
    const hasStringInput = typeof input === "string" && input.trim().length > 0;
    const hasArrayInput = Array.isArray(input) && input.length > 0;
    if (!hasStringInput && !hasArrayInput && !prevId) {
      throw new GatewayError(400, "'input' là bắt buộc (chuỗi hoặc mảng tin nhắn) trừ khi có 'previous_response_id'.", {
        type: "invalid_request_error",
        code: "invalid_input",
      });
    }

    const reqMax = posInt(opts.body.max_output_tokens) ?? posInt(opts.body.max_tokens);
    const promptEst = estimatePayloadTokens({ instructions: opts.body.instructions, input, tools: opts.body.tools });

    const prep = await prepareChatDispatch({
      auth: opts.auth,
      modelInput: opts.body.model,
      promptEstimate: promptEst,
      maxTokens: reqMax ?? 4096,
      errorStyle: "openai",
    });
    model = prep.model;
    rl = prep.rl;
    relConc = prep.relConc;

    const isStream = opts.body.stream === true;
    const upstreamBody: Record<string, unknown> = {
      ...opts.body,
      model: model.upstreamId,
      stream: isStream,
    };
    if (reqMax !== undefined) {
      upstreamBody.max_output_tokens = Math.min(reqMax, model.maxOutput);
    }

    const upstreamRes = await upstreamFetch(
      joinUrl(prep.baseUrl, "/responses"),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${prep.apiKey}`,
        },
        body: JSON.stringify(upstreamBody),
      },
      opts.signal,
      env.GATEWAY_TIMEOUT_MS,
    );

    if (!upstreamRes.ok) {
      throw await upstreamErrorFromResponse(upstreamRes, "OpenAI Responses");
    }

    const activeModel = model;
    const activeRl = rl;
    const requestId = newRequestId();

    if (isStream) {
      return streamRawSseWithMetering({
        upstreamRes,
        rl: activeRl,
        signal: opts.signal,
        relConc: prep.relConc,
        promptFallback: promptEst,
        extractEvent: (ev) => {
          if (ev.response && typeof ev.response === "object") {
            const resp = ev.response as Record<string, unknown>;
            if (resp.usage) return { usage: responsesUsageToOpenAI(resp.usage) };
          }
          if (ev.usage) return { usage: responsesUsageToOpenAI(ev.usage) };
          if (typeof ev.delta === "string") return { deltaText: ev.delta };
          if (typeof ev.arguments === "string") return { deltaText: ev.arguments };
          return {};
        },
        onComplete: async (finalUsage, status, error) => {
          const charged =
            finalUsage.prompt_tokens > 0 || finalUsage.completion_tokens > 0
              ? await debitSafely({
                  userId: opts.auth.id,
                  model: activeModel.id,
                  promptTokens: finalUsage.prompt_tokens,
                  completionTokens: finalUsage.completion_tokens,
                  requestId,
                  streamed: true,
                  pricingOverride: activeModel.pricing,
                })
              : 0;
          recordTokens(opts.auth.id, finalUsage.prompt_tokens + finalUsage.completion_tokens);
          await logRequest({
            userId: opts.auth.id,
            apiKeyId: opts.apiKeyId,
            model: activeModel.id,
            status,
            promptTokens: finalUsage.prompt_tokens,
            completionTokens: finalUsage.completion_tokens,
            credits: charged,
            latencyMs: Date.now() - started,
            streamed: true,
            provider: activeModel.provider,
            error,
          });
        },
      });
    }

    let data: Record<string, unknown>;
    try {
      data = (await raceAbort(upstreamRes.json(), opts.signal)) as Record<string, unknown>;
    } finally {
      prep.relConc();
      relConc = null;
    }

    if (data && typeof data === "object") data.model = activeModel.id;
    const usage = responsesUsageToOpenAI(data?.usage);
    const estComp = estimatePayloadTokens(data?.output ?? data?.output_text ?? "");
    const finalUsage =
      usage.prompt_tokens > 0 || usage.completion_tokens > 0
        ? usage
        : {
            prompt_tokens: promptEst,
            completion_tokens: estComp,
            total_tokens: promptEst + estComp,
          };

    const charged = await debitSafely({
      userId: opts.auth.id,
      model: activeModel.id,
      promptTokens: finalUsage.prompt_tokens,
      completionTokens: finalUsage.completion_tokens,
      requestId,
      streamed: false,
      pricingOverride: activeModel.pricing,
    });
    recordTokens(opts.auth.id, finalUsage.total_tokens);
    await logRequest({
      userId: opts.auth.id,
      apiKeyId: opts.apiKeyId,
      model: activeModel.id,
      status: 200,
      promptTokens: finalUsage.prompt_tokens,
      completionTokens: finalUsage.completion_tokens,
      credits: charged,
      latencyMs: Date.now() - started,
      streamed: false,
      provider: activeModel.provider,
    });

    return json(data, { headers: new Headers({ ...NO_STORE, ...rateLimitHeaders(activeRl) }) });
  } catch (err) {
    relConc?.();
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
        : new GatewayError(500, env.isProduction ? "Đã có lỗi máy chủ nội bộ." : errMessage(err), {
            type: "server_error",
            code: "internal_error",
          });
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

export { debitForUsage };
