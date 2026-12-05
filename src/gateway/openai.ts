/**
 * OpenAI-compatible upstream adapter (OpenAI proper, DeepSeek, OpenRouter,
 * Together, vLLM, ...). Base URL + key come from `@/lib/env`.
 *
 * Request mapping is almost identity: the body the customer sent is forwarded
 * with the upstream model id swapped in. The gateway strips vendor-agnostic
 * fields it does not support (`stream_options` is kept, it is standard).
 *
 * Stream mapping: chunks are parsed and re-emitted through the neutral
 * `StreamEvent` stream. `runChat` rebuilds OpenAI chunks from those events, so
 * the customer only ever sees **our** public model id (the upstream may echo
 * an OpenRouter-style `vendor/model` string).
 */

import type { ProviderAdapter, ProviderChatResult, ProviderRequest, StreamEvent, ToolCall, ToolCallDelta } from "./types";
import { env } from "@/lib/env";
import type { ModelParams } from "@/lib/models";
import {
  GatewayError,
  isAbortError,
  newCompletionId,
  raceAbort,
  upstreamErrorFromResponse,
  upstreamFetch,
} from "./types";
import { estimateCompletionTokens, estimatePromptTokens } from "./prompt";
import { parseSSEStream, parseSSEJson } from "./sse";

export type UpstreamCreds = { baseUrl: string; apiKey: string | undefined };

/** Normalise `${OPENAI_BASE_URL}` to something we can append `/chat/completions` to. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/**
 * Body sent upstream for a non-stream/stream chat request.
 *
 * When the catalog describes the model's `params`, only fields the upstream
 * actually accepts are sent (GPT-6 rejects `max_tokens`, `top_p`, `stop` and
 * any non-default `temperature`; tools require `reasoning_effort: "none"`).
 * Without `params` every supplied field is forwarded (legacy behaviour).
 */
export function buildUpstreamBody(
  req: ProviderRequest,
  echoModel?: string,
  params: ModelParams | undefined = req.params,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: req.messages.map((m) => {
      const out: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.name) out.name = m.name;
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      return out;
    }),
    stream: req.stream,
  };
  if (req.stream) body.stream_options = { include_usage: true };
  if (req.tools?.length) {
    body.tools = req.tools;
    if (params?.toolsNeedNoReasoning) body.reasoning_effort = "none";
  }
  if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
  // temperature: GPT-6 only accepts the default (1) — send it only then.
  if (req.temperature !== undefined && (params ? params.temperature || req.temperature === 1 : true)) {
    body.temperature = req.temperature;
  }
  if (req.topP !== undefined && (params ? params.topP : true)) body.top_p = req.topP;
  if (req.maxTokens !== undefined) body[params?.maxTokensField ?? "max_tokens"] = req.maxTokens;
  if (req.stop?.length && (params ? params.stop : true)) body.stop = req.stop;
  if (req.jsonMode) body.response_format = { type: "json_object" };
  if (echoModel) body.model = echoModel;
  return body;
}

/**
 * Chat Completions cannot run function tools on models that reject
 * `reasoning_effort: "none"`. Returns an error message when the request asks
 * for tools the model cannot use here, otherwise null.
 */
export function toolSupportError(tools: unknown, params: ModelParams | undefined): string | null {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  if (params?.rejectsNoReasoning) {
    return (
      "Model này không hỗ trợ function tools qua /v1/chat/completions " +
      '(chỉ chạy được ở chế độ reasoning mặc định). Bỏ "tools" hoặc chọn model khác như deepseek-v4.1-flash-1017, glm-5.3, qwen4-max.'
    );
  }
  return null;
}

export type ParsedUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

/** Read usage from an upstream payload, tolerating aliases and missing fields. */
export function parseUsage(raw: unknown): ParsedUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const p = typeof u.prompt_tokens === "number" ? u.prompt_tokens : typeof u.input_tokens === "number" ? u.input_tokens : undefined;
  const c =
    typeof u.completion_tokens === "number" ? u.completion_tokens : typeof u.output_tokens === "number" ? u.output_tokens : undefined;
  if (p === undefined && c === undefined) return undefined;
  const pt = Math.max(0, Math.round(p ?? 0));
  const ct = Math.max(0, Math.round(c ?? 0));
  const tt = typeof u.total_tokens === "number" ? Math.round(u.total_tokens) : pt + ct;
  return { prompt_tokens: pt, completion_tokens: ct, total_tokens: tt };
}

function normalizeFinish(reason: unknown): string {
  switch (reason) {
    case "stop":
    case "length":
    case "tool_calls":
    case "function_call":
    case "content_filter":
      return reason === "function_call" ? "tool_calls" : reason;
    case null:
    case undefined:
      return "stop";
    default:
      return String(reason);
  }
}

function parseToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolCall[] = [];
  for (const tc of raw) {
    if (!tc || typeof tc !== "object") continue;
    const t = tc as Record<string, unknown>;
    const fn = (t.function ?? {}) as Record<string, unknown>;
    if (typeof fn.name !== "string") continue;
    out.push({
      id: typeof t.id === "string" ? t.id : newToolCallId(),
      type: "function",
      function: {
        name: fn.name,
        arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      },
    });
  }
  return out;
}

export function newToolCallId(): string {
  return `call_${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36).slice(-4)}`;
}

/** Convert an upstream non-stream `/chat/completions` JSON into our result. */
export function mapCompletion(raw: unknown, publicModel: string, fallbackPromptTokens = 0): ProviderChatResult {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (first.message ?? {}) as Record<string, unknown>;
  const content = typeof message.content === "string" ? message.content : "";
  // DeepSeek reasoning models put the chain of thought in `reasoning_content`.
  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
  const toolCalls = parseToolCalls(message.tool_calls);
  const finishReason = normalizeFinish(first.finish_reason ?? (toolCalls.length ? "tool_calls" : "stop"));
  const usage = parseUsage(obj.usage);
  const promptTokens = usage?.prompt_tokens ?? Math.max(1, fallbackPromptTokens);
  const completionTokens = usage?.completion_tokens ?? estimateCompletionTokens(content + reasoning, toolCalls);
  return {
    id: typeof obj.id === "string" ? obj.id : newCompletionId(),
    model: publicModel,
    content,
    toolCalls,
    finishReason,
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    raw,
  };
}

/**
 * Convert one upstream streaming chunk (already parsed) into our events.
 * Exported for tests; `runOpenAIStream` adds the verbatim shortcut on top.
 */
export function mapStreamChunk(raw: unknown): StreamEvent[] {
  const events: StreamEvent[] = [];
  if (!raw || typeof raw !== "object") return events;
  const obj = raw as Record<string, unknown>;
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  for (const c of choices) {
    if (!c || typeof c !== "object") continue;
    const choice = c as Record<string, unknown>;
    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    const text = typeof delta.content === "string" ? delta.content : "";
    const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
    if (text || reasoning) {
      events.push({
        type: "delta",
        ...(text ? { text } : {}),
        ...(reasoning ? { reasoning } : {}),
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const t = tc as Record<string, unknown>;
        const fn = (t.function ?? {}) as Record<string, unknown>;
        const deltaTc: ToolCallDelta = {
          index: typeof t.index === "number" ? t.index : 0,
        };
        if (typeof t.id === "string" && t.id) deltaTc.id = t.id;
        if (t.type === "function") deltaTc.type = "function";
        if (typeof fn.name === "string" || typeof fn.arguments === "string") {
          deltaTc.function = {
            ...(typeof fn.name === "string" ? { name: fn.name } : {}),
            ...(typeof fn.arguments === "string" ? { arguments: fn.arguments } : {}),
          };
        }
        events.push({ type: "delta", toolCall: deltaTc });
      }
    }
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      events.push({ type: "done", finishReason: normalizeFinish(choice.finish_reason) });
    }
  }
  const usage = parseUsage(obj.usage);
  if (usage) events.push({ type: "usage", usage });
  return events;
}

export function createOpenAIAdapter(creds: UpstreamCreds): ProviderAdapter {
  const url = joinUrl(creds.baseUrl, "/chat/completions");

  function headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (creds.apiKey) h.authorization = `Bearer ${creds.apiKey}`;
    return h;
  }

  async function post(body: unknown, signal: AbortSignal | undefined, accept: string): Promise<Response> {
    return upstreamFetch(
      url,
      { method: "POST", headers: { ...headers(), accept }, body: JSON.stringify(body) },
      signal,
      env.GATEWAY_TIMEOUT_MS,
    );
  }

  return {
    provider: "openai",

    async chat(req, signal): Promise<ProviderChatResult> {
      if (!creds.apiKey) throw missingKey("OpenAI-compatible");
      const body = buildUpstreamBody({ ...req, stream: false });
      let res: Response;
      try {
        res = await post(body, signal, "application/json");
      } catch (err) {
        throw networkError(err, signal, "OpenAI-compatible");
      }
      if (!res.ok) throw await upstreamErrorFromResponse(res, "OpenAI-compatible");
      let json: unknown;
      try {
        json = await raceAbort(res.json(), signal);
      } catch (err) {
        throw networkError(err, signal, "OpenAI-compatible");
      }
      return mapCompletion(json, req.publicModel, estimatePromptTokens(req.messages, req.tools));
    },

    async *stream(req, signal): AsyncGenerator<StreamEvent> {
      if (!creds.apiKey) throw missingKey("OpenAI-compatible");
      const body = buildUpstreamBody({ ...req, stream: true });
      let res: Response;
      try {
        res = await post(body, signal, "text/event-stream");
      } catch (err) {
        throw networkError(err, signal, "OpenAI-compatible");
      }
      if (!res.ok) throw await upstreamErrorFromResponse(res, "OpenAI-compatible");
      if (!res.body) throw new GatewayError(502, "Upstream không trả về luồng dữ liệu.", { provider: "openai" });

      let finished = false;
      try {
        for await (const msg of parseSSEStream(res.body, signal)) {
          if (msg.data.trim() === "[DONE]") {
            if (!finished) yield { type: "done", finishReason: "stop" };
            return;
          }
          const chunk = parseSSEJson<Record<string, unknown>>(msg.data);
          if (!chunk) continue;
          for (const ev of mapStreamChunk(chunk)) {
            if (ev.type === "done") finished = true;
            yield ev;
          }
        }
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) throw err;
        throw new GatewayError(502, `Luồng dữ liệu upstream bị ngắt: ${(err as Error).message}`, {
          type: "upstream_error",
          code: "upstream_stream_error",
          provider: "openai",
        });
      }
      // Body ended without [DONE] (some proxies do this): still close cleanly.
      if (!finished) yield { type: "done", finishReason: "stop" };
    },
  };
}

// ---------------------------------------------------------------------------
// shared helpers (used by anthropic.ts / gemini.ts too)
// ---------------------------------------------------------------------------

export function missingKey(provider: string): GatewayError {
  return new GatewayError(503, `Chưa cấu hình API key cho nhà cung cấp ${provider}.`, {
    type: "api_error",
    code: "provider_not_configured",
    provider,
  });
}

export function networkError(err: unknown, signal: AbortSignal | undefined, provider: string): unknown {
  if (signal?.aborted) return err;
  if (err instanceof GatewayError) return err;
  return new GatewayError(502, `Không kết nối được tới ${provider}: ${(err as Error).message}`, {
    type: "upstream_error",
    code: "upstream_unreachable",
    provider,
  });
}
