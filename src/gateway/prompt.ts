/**
 * Normalise the raw OpenAI request body into the provider-neutral
 * `ProviderRequest`. Pure functions only — heavily unit tested.
 */

import {
  GatewayError,
  type ProviderMessage,
  type ProviderRequest,
  type ProviderToolDef,
  type ToolCall,
} from "./types";

export type ValidationIssue = { message: string; param?: string; code?: string };

/** Default `max_tokens` for providers that require it (Anthropic). */
export const DEFAULT_MAX_TOKENS = 4096;

/** Upper bound honoured even if a client asks for more (per catalog model). */
export function clampMaxTokens(requested: number | undefined, maxOutput: number, fallback = DEFAULT_MAX_TOKENS): number {
  const v = requested && requested > 0 ? Math.floor(requested) : fallback;
  return Math.max(1, Math.min(v, maxOutput));
}

export type MessageValidation = { ok: true; messages: ProviderMessage[] } | { ok: false; issue: ValidationIssue };

const VALID_ROLES = new Set(["system", "user", "assistant", "tool", "developer"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseContent(raw: unknown): ProviderMessage["content"] {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts: NonNullable<Exclude<ProviderMessage["content"], string | null>> = [];
    for (const p of raw) {
      if (!isRecord(p)) continue;
      const type = String(p.type ?? "");
      if (type === "text" || type === "input_text") {
        parts.push({ type: "text", text: String(p.text ?? "") });
      } else if (type === "image_url") {
        const url = isRecord(p.image_url) ? String(p.image_url.url ?? "") : "";
        if (url) {
          const detail = isRecord(p.image_url) ? (p.image_url.detail as string | undefined) : undefined;
          parts.push({ type: "image_url", image_url: { url, ...(detail ? { detail } : {}) } });
        }
      } else if (type === "refusal") {
        parts.push({ type: "text", text: String(p.refusal ?? "") });
      }
    }
    return parts;
  }
  return null;
}

function parseToolCall(raw: unknown): ToolCall | null {
  if (!isRecord(raw)) return null;
  const fn = isRecord(raw.function) ? raw.function : {};
  const name = typeof fn.name === "string" ? fn.name : "";
  if (!name) return null;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : `call_${Math.random().toString(36).slice(2, 12)}`,
    type: "function",
    function: {
      name,
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    },
  };
}

/** Validate + normalise OpenAI `messages`. Returns a precise issue for 400s. */
export function parseMessages(raw: unknown): MessageValidation {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, issue: { message: "'messages' phải là một mảng có ít nhất một phần tử.", param: "messages" } };
  }
  const messages: ProviderMessage[] = [];
  for (let i = 0; i < raw.length; i++) {
    const m = raw[i];
    if (!isRecord(m)) {
      return { ok: false, issue: { message: `messages[${i}] không hợp lệ.`, param: `messages[${i}]` } };
    }
    const role = String(m.role ?? "");
    if (!VALID_ROLES.has(role)) {
      return {
        ok: false,
        issue: { message: `messages[${i}].role "${role}" không được hỗ trợ.`, param: `messages[${i}].role` },
      };
    }
    const msg: ProviderMessage = {
      role: role === "developer" ? "system" : (role as ProviderMessage["role"]),
      content: parseContent(m.content),
    };
    if (typeof m.name === "string" && m.name) msg.name = m.name;
    if (typeof m.tool_call_id === "string" && m.tool_call_id) msg.tool_call_id = m.tool_call_id;
    if (Array.isArray(m.tool_calls)) {
      const calls = m.tool_calls.map(parseToolCall).filter((c): c is ToolCall => c !== null);
      if (calls.length) msg.tool_calls = calls;
    } else if (typeof m.function_call === "object" && m.function_call !== null) {
      // Legacy `function_call` ({name, arguments}) → tool_calls. parseToolCall
      // expects the {function:{...}} wrapper, so wrap the flat legacy object.
      const legacy = parseToolCall({ function: m.function_call as object, id: undefined });
      if (legacy) msg.tool_calls = [{ ...legacy, id: `call_legacy_${i}` }];
    }
    if (msg.role === "tool" && !msg.tool_call_id) {
      return {
        ok: false,
        issue: { message: `messages[${i}]: tin nhắn role "tool" phải có tool_call_id.`, param: `messages[${i}].tool_call_id` },
      };
    }
    if (msg.content === null && msg.role !== "assistant") {
      return { ok: false, issue: { message: `messages[${i}].content không được rỗng.`, param: `messages[${i}].content` } };
    }
    messages.push(msg);
  }
  return { ok: true, messages };
}

/** Validate OpenAI `tools` (function shape only). */
export function parseTools(raw: unknown): ProviderToolDef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ProviderToolDef[] = [];
  for (const t of raw) {
    if (!isRecord(t) || t.type !== "function" || !isRecord(t.function)) continue;
    const name = typeof t.function.name === "string" ? t.function.name : "";
    if (!name) continue;
    out.push({
      type: "function",
      function: {
        name,
        ...(typeof t.function.description === "string" ? { description: t.function.description } : {}),
        ...(isRecord(t.function.parameters) ? { parameters: t.function.parameters as Record<string, unknown> } : {}),
      },
    });
  }
  return out.length ? out : undefined;
}

function parseStop(raw: unknown): string[] | undefined {
  if (typeof raw === "string" && raw) return [raw];
  if (Array.isArray(raw)) {
    const strings = raw.filter((s): s is string => typeof s === "string" && s.length > 0);
    return strings.length ? strings : undefined;
  }
  return undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Build the neutral request. `upstreamId`, `publicModel`, `maxOutput` come from
 * the catalog (pricing overrides do not change them).
 */
export function buildProviderRequest(
  body: Record<string, unknown>,
  opts: { upstreamId: string; publicModel: string; maxOutput: number; params?: import("@/lib/models").ModelParams },
): ProviderRequest {
  const parsed = parseMessages(body.messages);
  if (!parsed.ok) {
    throw new GatewayError(400, parsed.issue.message, {
      type: "invalid_request_error",
      code: parsed.issue.code ?? "invalid_messages",
    });
  }
  const stream = body.stream === true;
  const streamOptions = isRecord(body.stream_options) ? body.stream_options : undefined;
  const includeUsage = streamOptions?.include_usage === true;
  const requestedMax = num(body.max_completion_tokens) ?? num(body.max_tokens);
  const responseFormat = isRecord(body.response_format) ? body.response_format : undefined;

  return {
    model: opts.upstreamId,
    publicModel: opts.publicModel,
    messages: parsed.messages,
    tools: parseTools(body.tools),
    toolChoice: body.tool_choice,
    temperature: num(body.temperature),
    topP: num(body.top_p),
    maxTokens: requestedMax ? clampMaxTokens(requestedMax, opts.maxOutput, Math.min(opts.maxOutput, DEFAULT_MAX_TOKENS)) : undefined,
    stop: parseStop(body.stop),
    jsonMode: responseFormat?.type === "json_object" || responseFormat?.type === "json_schema",
    ...(opts.params ? { params: opts.params } : {}),
    stream,
    includeUsage,
  };
}

// ---------------------------------------------------------------------------
// Usage estimation for providers that omit it
// ---------------------------------------------------------------------------

type AnyContent = string | Array<{ text?: string; type?: string }> | null;

function contentText(content: AnyContent): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  let s = "";
  for (const p of content) if (p?.type === "text") s += p.text ?? "";
  return s;
}

function roughTokens(s: string): number {
  let chars = 0;
  for (const _ of s) chars++;
  return chars ? Math.max(1, Math.ceil(chars / 3.2)) : 0;
}

/** Rough prompt-token estimate used only when the upstream omits usage. */
export function estimatePromptTokens(messages: ProviderMessage[], tools?: ProviderToolDef[]): number {
  let total = 3;
  for (const m of messages) {
    total += 4 + roughTokens(contentText(m.content));
    if (m.tool_calls) for (const c of m.tool_calls) total += 4 + roughTokens(c.function.name + c.function.arguments);
  }
  if (tools?.length) total += roughTokens(JSON.stringify(tools));
  return total;
}

/** Rough completion-token estimate (text + tool call JSON) when usage is missing. */
export function estimateCompletionTokens(text: string, toolCalls?: { function?: { name?: string; arguments?: string } }[]): number {
  let n = roughTokens(text);
  if (toolCalls?.length) {
    n = Math.max(n, 1);
    for (const c of toolCalls) n += 4 + roughTokens((c.function?.name ?? "") + (c.function?.arguments ?? ""));
  }
  return n;
}

/** Exposed for adapters that only have the raw OpenAI body. */
export function normalizeMessages(raw: unknown): ProviderMessage[] | null {
  const parsed = parseMessages(raw);
  return parsed.ok ? parsed.messages : null;
}

