/**
 * The metering pipeline: OpenAI-shaped request in → OpenAI-shaped response out.
 *
 * `runChatCompletion` is the single entry point used by src/app/v1/**:
 *   1. parse/validate messages (400 invalid_messages)
 *   2. resolve the public model from the catalog (404 model_not_found)
 *   3. apply runtime pricing overrides from `model_prices`
 *   4. RPM / TPD / concurrency rate limits (429 + rate-limit headers)
 *   5. quota pre-check against users.credit_balance + users.plan_credits (402)
 *   6. pick the provider adapter from env config (503 provider_not_configured)
 *   7. call upstream (chat or stream), meter actual usage via debitForUsage,
 *      log the request row, record tokens, and return the OpenAI-shaped body.
 *
 * Error responses always carry rate-limit headers when the limiter state is
 * known, and every failure path (including client abort) writes a `requests`
 * row on a best-effort basis so the admin dashboard stays accurate even when
 * the DB is flaky.
 */

import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import * as t from "@/db/schema";
import type { AuthUser, ChatCompletionRequest, OpenAIUsage } from "@/lib/types";
import { computeCredits, MODEL_IDS, type CatalogModel, type ModelPricing, type ProviderId } from "@/lib/models";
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
import { env, providerKey, type ProviderKey } from "@/lib/env";
import { debitForUsage } from "@/lib/credits";
import { errorJson, json, NO_STORE, serverErrorJson } from "@/lib/http";
import { createOpenAIAdapter, toolSupportError } from "./openai";
import { createAnthropicAdapter } from "./anthropic";
import { createGeminiAdapter } from "./gemini";
import {
  buildProviderRequest,
  DEFAULT_MAX_TOKENS,
  estimateCompletionTokens,
  estimatePromptTokens,
  parseMessages,
  parseTools,
} from "./prompt";
import { makeChunk, makeCompletion, usageChunk } from "./chunks";
import { formatSSE, SSE_DONE } from "./sse";
import {
  GatewayError,
  isAbortError,
  newCompletionId,
  type ProviderAdapter,
  type ProviderChatResult,
  type ProviderRequest,
  type StreamEvent,
  type ToolCall,
} from "./types";

export type RunChatOptions = {
  auth: AuthUser;
  apiKeyId: string | null;
  body: ChatCompletionRequest;
  ip?: string;
  /** Client disconnect signal — pass `req.signal` from the route handler. */
  signal?: AbortSignal;
};

const PROVIDER_LABEL: Record<ProviderId, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Format credits for display: drop trailing zeros, keep ≤6 decimals. */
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

function normalizeUsage(u: OpenAIUsage | undefined): OpenAIUsage {
  const p = Math.max(0, Math.round(num(u?.prompt_tokens)));
  const c = Math.max(0, Math.round(num(u?.completion_tokens)));
  const total = typeof u?.total_tokens === "number" && u.total_tokens > 0 ? Math.round(u.total_tokens) : p + c;
  return { prompt_tokens: p, completion_tokens: c, total_tokens: total };
}

/** Pick the adapter for a provider key. Unconfigured keys still build an
 *  adapter — the adapter itself throws 503 provider_not_configured on use,
 *  but we check up front so the quota pre-check order stays sane. */
function adapterFor(pk: ProviderKey): ProviderAdapter {
  switch (pk.provider) {
    case "anthropic":
      return createAnthropicAdapter({ apiKey: pk.apiKey, baseUrl: pk.baseUrl });
    case "gemini":
      return createGeminiAdapter({ apiKey: pk.apiKey, baseUrl: pk.baseUrl });
    case "openai":
    default:
      return createOpenAIAdapter({ baseUrl: pk.baseUrl, apiKey: pk.apiKey });
  }
}

export type LogRow = {
  userId: string;
  apiKeyId?: string | null;
  model: string;
  status: number;
  promptTokens?: number;
  completionTokens?: number;
  credits?: number;
  latencyMs: number;
  streamed?: boolean;
  provider?: ProviderId | null;
  error?: string | null;
};

/** Best-effort insert into `requests` — never lets logging break a response. */
export async function logRequest(row: LogRow): Promise<void> {
  try {
    await db.insert(t.requests).values({
      userId: row.userId,
      apiKeyId: row.apiKeyId ?? null,
      model: row.model,
      status: row.status,
      promptTokens: Math.max(0, Math.round(row.promptTokens ?? 0)),
      completionTokens: Math.max(0, Math.round(row.completionTokens ?? 0)),
      credits: String(Math.round((row.credits ?? 0) * 1e6) / 1e6),
      latencyMs: Math.max(0, Math.round(row.latencyMs)),
      streamed: row.streamed ?? false,
      upstreamProvider: row.provider ?? null,
      error: row.error ?? null,
    });
  } catch (err) {
    console.warn("[runner] failed to write request log:", errMessage(err));
  }
}

/** Debit for usage; on failure (e.g. DB down) log and charge 0 rather than 500. */
export async function debitSafely(opts: {
  userId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  requestId?: string;
  streamed?: boolean;
  pricingOverride?: ModelPricing;
}): Promise<number> {
  try {
    const d = await debitForUsage(opts);
    return d.charged;
  } catch (err) {
    console.warn("[runner] debitForUsage failed:", errMessage(err));
    return 0;
  }
}

/**
 * Effective pricing for a model: runtime override from `model_prices`
 * (enabled) wins over the catalog; falls back to the catalog on any DB error.
 * Exported for tests.
 */
export async function effectivePricing(model: CatalogModel): Promise<CatalogModel> {
  try {
    const [row] = await db
      .select({
        input: t.modelPrices.inputCreditsPerM,
        output: t.modelPrices.outputCreditsPerM,
        enabled: t.modelPrices.enabled,
      })
      .from(t.modelPrices)
      .where(eq(t.modelPrices.modelId, model.id))
      .limit(1);
    if (row && row.enabled) {
      const input = Number(row.input);
      const output = Number(row.output);
      if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) {
        return { ...model, pricing: { ...model.pricing, inputCreditsPerM: input, outputCreditsPerM: output } };
      }
    }
  } catch (err) {
    console.warn("[runner] model_prices lookup failed, using catalog pricing:", errMessage(err));
  }
  return model;
}

export function errorResponse(ge: GatewayError, rl: RateLimitResult | null): Response {
  const headers = new Headers(NO_STORE);
  if (rl) {
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) headers.set(k, v);
    if (ge.status === 429 && rl.retryAfter > 0) headers.set("retry-after", String(rl.retryAfter));
  }
  return errorJson(ge.status, ge.message, ge.type, ge.code, { headers });
}

type Ctx = {
  auth: AuthUser;
  apiKeyId: string | null;
  model: CatalogModel;
  preq: ProviderRequest;
  adapter: ProviderAdapter;
  rl: RateLimitResult | null;
  started: number;
  signal?: AbortSignal;
  relConc: () => void;
};

/**
 * Run one chat completion and return the OpenAI-shaped Response
 * (JSON body, or SSE stream when `body.stream` is true).
 */
export async function runChatCompletion(opts: RunChatOptions): Promise<Response> {
  const started = Date.now();
  const { auth, body } = opts;
  let model: CatalogModel | undefined;
  let rl: RateLimitResult | null = null;
  let releaseConc: (() => void) | null = null;
  const relConc = () => {
    const r = releaseConc;
    releaseConc = null;
    r?.();
  };

  try {
    // (a) parse/validate messages
    const parsed = parseMessages(body.messages);
    if (!parsed.ok) {
      throw new GatewayError(400, parsed.issue.message, {
        type: "invalid_request_error",
        code: parsed.issue.code ?? "invalid_messages",
      });
    }
    const messages = parsed.messages;
    const tools = parseTools(body.tools);

    // (b) resolve model + runtime enable/pricing overrides
    const resolved = await resolveRuntimeModel(typeof body.model === "string" ? body.model : undefined);
    if (resolved.status === "not_found") {
      throw new GatewayError(404, `Model "${String(body.model ?? "")}" not found. Available models: ${MODEL_IDS.join(", ")}.`, {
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
    const found = resolved.model;
    if (found.kind !== "chat") {
      throw new GatewayError(
        400,
        `Model "${found.id}" thuộc nhóm ${found.kind}, vui lòng gọi qua endpoint ${found.endpoints[0] ?? "/v1"}.`,
        {
          type: "invalid_request_error",
          code: "unsupported_model_kind",
        },
      );
    }

    const toolErr = toolSupportError(tools, found.params);
    if (toolErr) {
      throw new GatewayError(400, toolErr, {
        type: "invalid_request_error",
        code: "unsupported_parameter",
      });
    }

    // (c) runtime model & pricing already resolved via resolveRuntimeModel
    model = found;

    // (d) rate limits: RPM → TPD → concurrency
    const plan = planOf(auth.plan);
    rl = checkRateLimit(auth.id, plan);
    if (!rl.ok) {
      throw new GatewayError(429, `Rate limit reached for plan ${plan.name}: ${rl.limit} requests/minute. Retry after ${rl.retryAfter}s.`, {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
      });
    }
    const requestedMax = posInt(body.max_completion_tokens) ?? posInt(body.max_tokens);
    const maxTok = requestedMax !== undefined ? Math.min(requestedMax, model.maxOutput) : Math.min(DEFAULT_MAX_TOKENS, model.maxOutput);
    const promptEst = estimatePromptTokens(messages, tools);
    if (plan.tpd > 0) {
      const tb = checkTokenBudget(auth.id, plan, promptEst + maxTok);
      if (!tb.ok) {
        throw new GatewayError(429, `Daily token budget reached (${tb.used}/${tb.limit} tokens today). Resets at 00:00 UTC.`, {
          type: "rate_limit_error",
          code: "token_budget_exceeded",
        });
      }
    }
    try {
      releaseConc = acquireConcurrency(auth.id, plan);
    } catch {
      throw new GatewayError(429, `Concurrency limit reached for plan ${plan.name} (max ${plan.concurrency} simultaneous requests).`, {
        type: "rate_limit_error",
        code: "concurrency_limit",
      });
    }

    // (e) quota pre-check (skipped when billing is disabled)
    if (!env.BILLING_DISABLED) {
      const estimate = computeCredits(model, promptEst, maxTok);
      const [u] = await db
        .select({ planCredits: t.users.planCredits, creditBalance: t.users.creditBalance })
        .from(t.users)
        .where(eq(t.users.id, auth.id))
        .limit(1);
      if (!u) {
        throw new GatewayError(401, "Invalid API key or inactive account.", {
          type: "authentication_error",
          code: "invalid_api_key",
        });
      }
      const available = num(u.planCredits) + num(u.creditBalance);
      if (available < estimate) {
        throw new GatewayError(402, `Số dư không đủ cho request này (ước tính ${fmt(estimate)} credits, hiện có ${fmt(available)} credits). Hãy nạp thêm credits hoặc nâng cấp gói.`, {
          type: "insufficient_quota",
          code: "insufficient_quota",
        });
      }
    }

    // (f) pick adapter by provider
    const pk = providerKey(model.provider);
    if (!pk.configured || !pk.apiKey) {
      throw new GatewayError(503, `Chưa cấu hình API key cho nhà cung cấp ${PROVIDER_LABEL[model.provider] ?? model.provider}.`, {
        type: "api_error",
        code: "provider_not_configured",
        provider: model.provider,
      });
    }
    const adapter = adapterFor(pk);

    // (g) build the provider request and dispatch
    const preq = buildProviderRequest(body as Record<string, unknown>, {
      upstreamId: model.upstreamId,
      publicModel: model.id,
      maxOutput: model.maxOutput,
      params: model.params,
    });
    preq.stream = body.stream === true;

    const ctx: Ctx = {
      auth,
      apiKeyId: opts.apiKeyId,
      model,
      preq,
      adapter,
      rl,
      started,
      signal: opts.signal,
      relConc,
    };
    return preq.stream ? await runStream(ctx) : await runNonStream(ctx);
  } catch (err) {
    relConc();
    const latencyMs = Date.now() - started;
    if (isAbortError(err)) {
      // Client went away — log best-effort and return a 499-ish response.
      if (model) {
        void logRequest({
          userId: auth.id,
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
    const ge = err instanceof GatewayError ? err : null;
    if (ge) {
      if (model) {
        void logRequest({
          userId: auth.id,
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
    if (model) {
      void logRequest({
        userId: auth.id,
        apiKeyId: opts.apiKeyId,
        model: model.id,
        status: 500,
        latencyMs,
        provider: model.provider,
        error: errMessage(err),
      });
    }
    return serverErrorJson(err);
  }
}

/** Non-streaming path: one JSON chat.completion response. */
async function runNonStream(ctx: Ctx): Promise<Response> {
  const { adapter, preq, auth, model, rl, started, signal, relConc, apiKeyId } = ctx;
  const requestId = newRequestId();

  let result: ProviderChatResult;
  try {
    result = await adapter.chat(preq, signal);
  } finally {
    relConc();
  }

  const usage = normalizeUsage(result.usage);
  const charged = await debitSafely({
    userId: auth.id,
    model: model.id,
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    requestId,
    streamed: false,
    pricingOverride: model.pricing,
  });
  recordTokens(auth.id, usage.prompt_tokens + usage.completion_tokens);
  await logRequest({
    userId: auth.id,
    apiKeyId,
    model: model.id,
    status: 200,
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    credits: charged,
    latencyMs: Date.now() - started,
    streamed: false,
    provider: model.provider,
  });

  const chunkOpts = { id: result.id || newCompletionId(), model: model.id, created: Math.floor(Date.now() / 1000) };
  const responseBody = makeCompletion(chunkOpts, result, true);
  const headers = new Headers(NO_STORE);
  if (rl) {
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) headers.set(k, v);
  }
  return json(responseBody, { headers });
}

/**
 * Streaming path: SSE chat.completion.chunk frames flushed as they arrive,
 * followed by a final usage chunk and `data: [DONE]`.
 */
async function runStream(ctx: Ctx): Promise<Response> {
  const { adapter, preq, auth, model, rl, started, signal, relConc, apiKeyId } = ctx;
  const requestId = newRequestId();
  const chunkOpts = { id: newCompletionId(), model: model.id, created: Math.floor(Date.now() / 1000) };
  const encoder = new TextEncoder();
  const promptFallback = Math.max(0, estimatePromptTokens(preq.messages, preq.tools));

  const it = adapter.stream(preq, signal);

  // Pull the first event NOW so pre-stream upstream errors (401/429/...)
  // surface as proper JSON error responses instead of a truncated stream.
  let first: IteratorResult<StreamEvent, void>;
  try {
    first = await it.next();
  } catch (err) {
    relConc();
    throw err;
  }

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolArgParts = new Map<number, string>();
  const toolNames = new Map<number, string>();
  const toolIds = new Map<number, string>();
  let usage: OpenAIUsage | null = null;
  let finished = false;
  let metered = false;

  const toolCallList = (): ToolCall[] =>
    [...toolArgParts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, args]) => ({
        id: toolIds.get(index) ?? "",
        type: "function",
        function: { name: toolNames.get(index) ?? "", arguments: args },
      }));

  const meter = async (finalUsage: OpenAIUsage, status: number, error: string | null) => {
    if (metered) return;
    metered = true;
    const charged = await debitSafely({
      userId: auth.id,
      model: model.id,
      promptTokens: finalUsage.prompt_tokens,
      completionTokens: finalUsage.completion_tokens,
      requestId,
      streamed: true,
      pricingOverride: model.pricing,
    });
    recordTokens(auth.id, finalUsage.prompt_tokens + finalUsage.completion_tokens);
    await logRequest({
      userId: auth.id,
      apiKeyId,
      model: model.id,
      status,
      promptTokens: finalUsage.prompt_tokens,
      completionTokens: finalUsage.completion_tokens,
      credits: charged,
      latencyMs: Date.now() - started,
      streamed: true,
      provider: model.provider,
      error,
    });
  };

  const estimatedCompletionSoFar = () =>
    estimateCompletionTokens(textParts.join("") + reasoningParts.join(""), toolCallList());

  const hasAnyDelta = () => textParts.length > 0 || reasoningParts.length > 0 || toolArgParts.size > 0;

  async function* gen(): AsyncGenerator<string, void, unknown> {
    try {
      yield formatSSE(makeChunk(chunkOpts, { role: "assistant", content: "" }, null));
      let res: IteratorResult<StreamEvent, void> | null = first;
      while (res && !res.done) {
        const ev = res.value;
        if (ev.type === "delta") {
          if (ev.text) {
            textParts.push(ev.text);
            yield formatSSE(makeChunk(chunkOpts, { content: ev.text }, null));
          }
          if (ev.reasoning) {
            reasoningParts.push(ev.reasoning);
          }
          const tc = ev.toolCall;
          if (tc) {
            yield formatSSE(makeChunk(chunkOpts, { tool_calls: [tc] }, null));
            if (tc.function?.arguments) {
              toolArgParts.set(tc.index, (toolArgParts.get(tc.index) ?? "") + tc.function.arguments);
            }
            if (tc.function?.name) toolNames.set(tc.index, tc.function.name);
            if (tc.id) toolIds.set(tc.index, tc.id);
          }
        } else if (ev.type === "usage") {
          usage = normalizeUsage(ev.usage);
        } else if (ev.type === "done") {
          finished = true;
          yield formatSSE(makeChunk(chunkOpts, {}, ev.finishReason ?? "stop"));
        }
        res = await it.next();
      }
      if (!finished) yield formatSSE(makeChunk(chunkOpts, {}, "stop"));

      // Final metering: prefer upstream usage; fall back to estimates.
      let finalUsage: OpenAIUsage;
      if (usage) {
        finalUsage = usage;
      } else {
        const est = estimatedCompletionSoFar();
        finalUsage = { prompt_tokens: promptFallback, completion_tokens: est, total_tokens: promptFallback + est };
      }
      await meter(finalUsage, 200, null);

      yield formatSSE(usageChunk(chunkOpts, finalUsage));
      yield SSE_DONE;
    } catch (err) {
      // Stream broke mid-flight (upstream error / client abort / network).
      const compEst = hasAnyDelta() ? estimatedCompletionSoFar() : 0;
      const partial: OpenAIUsage | null = usage
        ? usage
        : hasAnyDelta()
          ? {
              prompt_tokens: promptFallback,
              completion_tokens: compEst,
              total_tokens: promptFallback + compEst,
            }
          : null;
      if (!isAbortError(err)) {
        const ge = err instanceof GatewayError ? err : null;
        const status = ge?.status ?? 502;
        if (partial) await meter(partial, status, errMessage(err));
        else if (!metered) {
          metered = true;
          await logRequest({
            userId: auth.id,
            apiKeyId,
            model: model.id,
            status,
            latencyMs: Date.now() - started,
            streamed: true,
            provider: model.provider,
            error: errMessage(err),
          });
        }
      } else {
        // Client abort after upstream accepted request: charge at least promptFallback + partial output.
        const abortUsage: OpenAIUsage = partial ?? {
          prompt_tokens: promptFallback,
          completion_tokens: 0,
          total_tokens: promptFallback,
        };
        await meter(abortUsage, 499, "client_closed_request");
      }
      // End the body silently — clients see a truncated SSE stream, which is
      // the standard behaviour for mid-stream failures.
    } finally {
      relConc();
    }
  }

  const genIt = gen();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;
      try {
        const r = await genIt.next();
        if (r.done) {
          closed = true;
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(r.value));
      } catch {
        closed = true;
        try {
          controller.close();
        } catch {
          /* already errored/closed */
        }
      }
    },
    cancel() {
      closed = true;
      void it.return?.(undefined).catch(() => {});
      void genIt.return(undefined).catch(() => {});
      if (!metered) {
        const comp = hasAnyDelta() ? estimatedCompletionSoFar() : 0;
        const abortUsage: OpenAIUsage = usage ?? {
          prompt_tokens: promptFallback,
          completion_tokens: comp,
          total_tokens: promptFallback + comp,
        };
        void meter(abortUsage, 499, "client_closed_request").catch(() => {});
      }
      relConc();
    },
  });

  const headers = new Headers({
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
  });
  if (rl) {
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) headers.set(k, v);
  }
  return new Response(stream, { status: 200, headers });
}