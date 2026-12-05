/**
 * Google Gemini (Generative Language API v1beta) adapter.
 *
 * Wire shape assumed:
 *   chat  : POST {base||https://generativelanguage.googleapis.com/v1beta}
 *              /models/{upstreamId}:generateContent   (header x-goog-api-key)
 *   stream: same path with `:streamGenerateContent?alt=sse`
 *           — every SSE `data:` line is a full GenerateContentResponse chunk.
 *   body  : {contents:[{role:"user"|"model",parts:[{text}|{functionCall}|{functionResponse}]}],
 *            systemInstruction?:{parts:[{text}]},
 *            tools?:[{functionDeclarations:[{name,description,parameters}]}],
 *            toolConfig?:{functionCallingConfig:{mode,allowedFunctionNames?}},
 *            generationConfig?:{temperature?,topP?,maxOutputTokens?,stopSequences?,responseMimeType?}}
 *   response: {candidates:[{content:{parts:[{text}|{functionCall}],role},finishReason}],
 *              usageMetadata?:{promptTokenCount,candidatesTokenCount,totalTokenCount}}
 *
 * Role mapping:
 *   - `system` messages → top-level `systemInstruction`.
 *   - `tool` messages (tool results) → `user` message with a `functionResponse` part.
 *   - assistant `tool_calls` → `functionCall` parts on the `model` message.
 *   - consecutive same-role contents are merged.
 *   - finishReason: STOP→stop, MAX_TOKENS→length, SAFETY/RECITATION/BLOCKLIST→content_filter.
 */

import type { OpenAIUsage } from "@/lib/types";
import { env } from "@/lib/env";
import { joinUrl, missingKey, newToolCallId } from "./openai";
import { parseSSEJson, parseSSEStream } from "./sse";
import { DEFAULT_MAX_TOKENS, estimatePromptTokens } from "./prompt";
import {
  upstreamErrorFromResponse,
  upstreamFetch,
  GatewayError,
  newCompletionId,
  type ProviderAdapter,
  type ProviderChatResult,
  type ProviderRequest,
  type ProviderToolDef,
  type StreamEvent,
  type ToolCallDelta,
} from "./types";

const DEFAULT_GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

type GeminiPart = Record<string, unknown>;
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

function trimBase(base: string | undefined): string {
  return ((base && base.trim ? base.trim() : "") || DEFAULT_GEMINI_BASE).replace(/\/+$/, "");
}

/** Flatten a provider message content (string | parts[] | null) to text. */
function contentToText(content: ProviderRequest["messages"][number]["content"]): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("");
}

export type GeminiUsage = { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };

/** Gemini usageMetadata → OpenAI usage. Undefined when absent/empty. */
export function parseGeminiUsage(raw: unknown): OpenAIUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as GeminiUsage;
  const p = typeof u.promptTokenCount === "number" ? u.promptTokenCount : undefined;
  const c = typeof u.candidatesTokenCount === "number" ? u.candidatesTokenCount : undefined;
  if (p === undefined && c === undefined) return undefined;
  const prompt = Math.max(0, Math.round(p ?? 0));
  const completion = Math.max(0, Math.round(c ?? 0));
  const total = typeof u.totalTokenCount === "number" && u.totalTokenCount > 0 ? Math.round(u.totalTokenCount) : prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

/** Gemini finishReason → OpenAI finish_reason. */
export function mapGeminiFinish(reason: unknown): string {
  switch (reason) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    default:
      // FINISH_REASON_UNSPECIFIED / OTHER / unknown → stop (caller decides).
      return "stop";
  }
}

/** Gemini gRPC-style error status string → HTTP status. */
export function mapGeminiErrorStatus(status: unknown): number {
  switch (status) {
    case "INVALID_ARGUMENT":
    case "FAILED_PRECONDITION":
    case "OUT_OF_RANGE":
    case "UNIMPLEMENTED":
      return 400;
    case "UNAUTHENTICATED":
      return 401;
    case "PERMISSION_DENIED":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "RESOURCE_EXHAUSTED":
      return 429;
    case "DEADLINE_EXCEEDED":
      return 504;
    case "UNAVAILABLE":
      return 502;
    default:
      return 502;
  }
}

function toGeminiDecl(tool: ProviderToolDef): GeminiPart {
  const decl: GeminiPart = { name: tool.function.name };
  if (tool.function.description) decl.description = tool.function.description;
  decl.parameters = tool.function.parameters ?? { type: "object", properties: {} };
  return decl;
}

function toGeminiToolConfig(toolChoice: ProviderRequest["toolChoice"]): GeminiPart | undefined {
  if (toolChoice == null) return undefined;
  if (typeof toolChoice === "string") {
    if (toolChoice === "none") return { functionCallingConfig: { mode: "NONE" } };
    if (toolChoice === "required" || toolChoice === "any") return { functionCallingConfig: { mode: "ANY" } };
    return { functionCallingConfig: { mode: "AUTO" } };
  }
  const named = toolChoice as { type?: string; function?: { name?: string } };
  if (named?.type === "function" && typeof named.function?.name === "string") {
    return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [named.function.name] } };
  }
  return undefined;
}

function buildGenerationConfig(req: ProviderRequest): GeminiPart | undefined {
  const gc: GeminiPart = {};
  if (req.temperature != null) gc.temperature = req.temperature;
  if (req.topP != null) gc.topP = req.topP;
  if (req.maxTokens != null && req.maxTokens > 0) gc.maxOutputTokens = req.maxTokens;
  if (req.stop?.length) gc.stopSequences = req.stop;
  if (req.jsonMode) gc.responseMimeType = "application/json";
  return Object.keys(gc).length ? gc : undefined;
}

/**
 * Build the Gemini request body from a provider request. Exported for tests.
 */
export function buildGeminiBody(req: ProviderRequest): Record<string, unknown> {
  const contents: GeminiContent[] = [];
  const systemTexts: string[] = [];

  const push = (role: GeminiContent["role"], parts: GeminiPart[]) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push(...parts);
      return;
    }
    contents.push({ role, parts: [...parts] });
  };

  for (const m of req.messages) {
    if (m.role === "system") {
      const text = contentToText(m.content);
      if (text) systemTexts.push(text);
      continue;
    }
    if (m.role === "tool") {
      push("user", [{
        functionResponse: {
          name: m.name ?? "tool",
          response: { content: contentToText(m.content) },
        },
      }]);
      continue;
    }
    const parts: GeminiPart[] = [];
    const text = contentToText(m.content);
    if (text) parts.push({ text });
    for (const tc of m.tool_calls ?? []) {
      let args: unknown = {};
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        args = { value: tc.function.arguments };
      }
      parts.push({ functionCall: { name: tc.function.name, args } });
    }
    if (!parts.length) parts.push({ text: "" });
    push(m.role === "assistant" ? "model" : "user", parts);
  }

  const body: Record<string, unknown> = { contents };
  if (systemTexts.length) body.systemInstruction = { parts: [{ text: systemTexts.join("\n\n") }] };
  if (req.tools?.length) {
    body.tools = [{ functionDeclarations: req.tools.map(toGeminiDecl) }];
    const tc = toGeminiToolConfig(req.toolChoice);
    if (tc) body.toolConfig = tc;
  }
  const gc = buildGenerationConfig(req);
  if (gc) body.generationConfig = gc;
  return body;
}

/** Map a Gemini non-stream completion onto the provider chat result. */
export function mapGeminiCompletion(
  raw: unknown,
  publicModel: string,
  fallbackPromptTokens = 0,
): ProviderChatResult {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  const first = candidates.length && candidates[0] && typeof candidates[0] === "object"
    ? (candidates[0] as Record<string, unknown>)
    : {};
  const content = first.content && typeof first.content === "object" ? (first.content as Record<string, unknown>) : {};
  const parts = Array.isArray(content.parts) ? (content.parts as GeminiPart[]) : [];

  let text = "";
  const toolCalls: ProviderChatResult["toolCalls"] = [];
  for (const p of parts) {
    if (typeof p.text === "string") text += p.text;
    const fc = p.functionCall as { name?: string; args?: unknown } | undefined;
    if (fc && typeof fc.name === "string") {
      toolCalls.push({
        id: newToolCallId(),
        type: "function",
        function: {
          name: fc.name,
          arguments: fc.args !== undefined ? JSON.stringify(fc.args) : "{}",
        },
      });
    }
  }

  const usage = parseGeminiUsage(obj.usageMetadata);
  return {
    id: newCompletionId(),
    model: publicModel,
    content: text,
    toolCalls,
    finishReason: mapGeminiFinish(first.finishReason),
    usage: usage ?? { prompt_tokens: Math.max(0, fallbackPromptTokens), completion_tokens: 0, total_tokens: Math.max(0, fallbackPromptTokens) },
    raw: obj,
  };
}

export type GeminiStreamState = { toolIndex: number };

export function newGeminiStreamState(): GeminiStreamState {
  return { toolIndex: 0 };
}

/**
 * Map one streamed GenerateContentResponse chunk to StreamEvents.
 * Throws GatewayError on `{error:{...}}` chunks so the runner can log/abort.
 */
export function mapGeminiChunk(chunk: unknown, state?: GeminiStreamState): StreamEvent[] {
  const obj = (chunk ?? {}) as Record<string, unknown>;
  const err = obj.error as { code?: number; message?: string; status?: string } | undefined;
  if (err && (err.message || err.status)) {
    const status = typeof err.code === "number" && err.code >= 400 && err.code < 600
      ? err.code
      : mapGeminiErrorStatus(err.status);
    throw new GatewayError(status, err.message ?? "Gemini stream error", {
      type: typeof err.status === "string" ? err.status : "api_error",
      code: err.code !== undefined ? String(err.code) : null,
      providerStatus: status,
      provider: "gemini",
    });
  }

  const events: StreamEvent[] = [];
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  const first = candidates.length && candidates[0] && typeof candidates[0] === "object"
    ? (candidates[0] as Record<string, unknown>)
    : {};
  const content = first.content && typeof first.content === "object" ? (first.content as Record<string, unknown>) : {};
  const parts = Array.isArray(content.parts) ? (content.parts as GeminiPart[]) : [];

  for (const p of parts) {
    if (typeof p.text === "string" && p.text) events.push({ type: "delta", text: p.text });
    const fc = p.functionCall as { name?: string; args?: unknown } | undefined;
    if (fc && typeof fc.name === "string") {
      const index = state ? state.toolIndex++ : 0;
      const td: ToolCallDelta = {
        index,
        id: newToolCallId(),
        type: "function",
        function: { name: fc.name, arguments: fc.args !== undefined ? JSON.stringify(fc.args) : "{}" },
      };
      events.push({ type: "delta", toolCall: td });
    }
  }

  const usage = parseGeminiUsage(obj.usageMetadata);
  if (usage) events.push({ type: "usage", usage });

  const finish = first.finishReason;
  if (typeof finish === "string" && finish && finish !== "FINISH_REASON_UNSPECIFIED") {
    events.push({ type: "done", finishReason: mapGeminiFinish(finish) });
  }
  return events;
}

export type GeminiCreds = { apiKey?: string; baseUrl?: string };

/**
 * Create a Gemini `ProviderAdapter`.
 * Empty apiKey → 503 `provider_not_configured` on first use.
 */
export function createGeminiAdapter(creds: GeminiCreds): ProviderAdapter {
  const base = trimBase(creds.baseUrl);
  const apiKey = creds.apiKey ?? "";

  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    "x-goog-api-key": apiKey,
  });

  const url = (model: string, stream: boolean): string => {
    const m = encodeURIComponent(model);
    return joinUrl(base, stream ? `/models/${m}:streamGenerateContent?alt=sse` : `/models/${m}:generateContent`);
  };

  return {
    provider: "gemini",
    async chat(req: ProviderRequest, signal?: AbortSignal): Promise<ProviderChatResult> {
      if (!apiKey) throw missingKey("Google Gemini");
      const res = await upstreamFetch(
        url(req.model, false),
        { method: "POST", headers: headers(), body: JSON.stringify(buildGeminiBody({ ...req, stream: false })) },
        signal,
        env.GATEWAY_TIMEOUT_MS,
      );
      if (!res.ok) throw await upstreamErrorFromResponse(res, "gemini");
      const json = await res.json();
      return mapGeminiCompletion(json, req.publicModel, estimatePromptTokens(req.messages, req.tools));
    },
    async *stream(req: ProviderRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent, void, unknown> {
      if (!apiKey) throw missingKey("Google Gemini");
      const res = await upstreamFetch(
        url(req.model, true),
        { method: "POST", headers: { ...headers(), accept: "text/event-stream" }, body: JSON.stringify(buildGeminiBody({ ...req, stream: true })) },
        signal,
        env.GATEWAY_TIMEOUT_MS,
      );
      if (!res.ok) throw await upstreamErrorFromResponse(res, "gemini");
      if (!res.body) return;

      const state = newGeminiStreamState();
      for await (const msg of parseSSEStream(res.body, signal)) {
        const chunk = parseSSEJson<unknown>(msg.data) ?? {};
        for (const ev of mapGeminiChunk(chunk, state)) yield ev;
      }
    },
  };
}