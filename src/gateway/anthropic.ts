/**
 * Anthropic Messages API adapter.
 *
 * Maps the provider-agnostic `ProviderRequest` shape used across src/gateway/**
 * onto Anthropic's `/v1/messages` payload, and Anthropic's response shape back
 * onto the OpenAI-flavoured results the rest of the gateway expects.
 *
 * Wire shape assumed (Messages API, version 2023-06-01):
 *   request : {model, max_tokens, system?, messages:[{role:"user"|"assistant",content}],
 *              temperature?, top_p?, stop_sequences?, tools?, tool_choice?, stream?}
 *   response: {id, model, content:[{type:"text",text}|{type:"tool_use",id,name,input}],
 *              stop_reason, usage:{input_tokens,output_tokens}}
 *   stream  : SSE frames "event: <type>\ndata: {...}" with types
 *             message_start | content_block_start | content_block_delta |
 *             content_block_stop | message_delta | message_stop | ping | error
 *
 * Role mapping notes:
 *   - `system` messages → top-level `system` field (joined).
 *   - `tool` messages (tool results) → `user` messages with `tool_result` blocks.
 *   - assistant `tool_calls` → `tool_use` content blocks on the assistant message.
 *   - consecutive same-role messages are merged (Anthropic wants strict alternation).
 *   - Anthropic has no `response_format`; jsonMode is a no-op here (the prompt
 *     layer does not inject JSON instructions, so callers rely on tool/stop usage).
 */

import { env } from "@/lib/env";
import { missingKey } from "./openai";
import { parseSSEJson, parseSSEStream } from "./sse";
import { DEFAULT_MAX_TOKENS, estimatePromptTokens } from "./prompt";
import {
  GatewayError,
  upstreamErrorFromResponse,
  upstreamFetch,
  type ProviderAdapter,
  type ProviderChatResult,
  type ProviderRequest,
  type ProviderToolDef,
  type StreamEvent,
  type ToolCallDelta,
} from "./types";

export const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_BASE = "https://api.anthropic.com";

/** Raw content block as Anthropic returns/sends it. */
type AnthropicBlock = Record<string, unknown> & { type?: string };

/** Anthropic request message. */
type AnthropicMessage = { role: "user" | "assistant"; content: unknown };

function trimBase(base: string | undefined): string {
  return ((base && base.trim ? base.trim() : "") || DEFAULT_ANTHROPIC_BASE).replace(/\/+$/, "");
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

/**
 * Convert provider messages into Anthropic messages (+ optional system string).
 * Exported for tests.
 */
export function toAnthropicMessages(messages: ProviderRequest["messages"]): { messages: AnthropicMessage[]; system?: string } {
  const out: AnthropicMessage[] = [];
  let system = "";

  const asBlocks = (content: unknown): AnthropicBlock[] =>
    Array.isArray(content) ? (content as AnthropicBlock[]) : typeof content === "string" && content ? [{ type: "text", text: content }] : [];

  const push = (role: AnthropicMessage["role"], content: unknown) => {
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content = [...asBlocks(last.content), ...asBlocks(content)];
      return;
    }
    out.push({ role, content });
  };

  for (const message of messages) {
    if (message.role === "system") {
      const text = contentToText(message.content);
      if (text) system = system ? `${system}\n\n${text}` : text;
      continue;
    }
    if (message.role === "tool") {
      push("user", [{
        type: "tool_result",
        tool_use_id: message.tool_call_id ?? "",
        content: contentToText(message.content),
      }]);
      continue;
    }
    if (message.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      const text = contentToText(message.content);
      if (text) blocks.push({ type: "text", text });
      for (const call of message.tool_calls ?? []) {
        let input: unknown = {};
        try {
          input = call.function.arguments ? JSON.parse(call.function.arguments) : {};
        } catch {
          input = { __raw: call.function.arguments };
        }
        blocks.push({
          type: "tool_use",
          id: call.id || `toolu_${Math.random().toString(36).slice(2, 12)}`,
          name: call.function.name,
          input,
        });
      }
      push("assistant", blocks.length ? blocks : "");
      continue;
    }
    // user
    push("user", contentToText(message.content));
  }

  return { messages: out, ...(system ? { system } : {}) };
}

function toAnthropicTool(tool: ProviderToolDef): Record<string, unknown> {
  return {
    name: tool.function.name,
    ...(tool.function.description ? { description: tool.function.description } : {}),
    input_schema: tool.function.parameters ?? { type: "object", properties: {} },
  };
}

/** Anthropic tool_choice mapping. `"none"` returns undefined → tools omitted. */
function toAnthropicToolChoice(toolChoice: ProviderRequest["toolChoice"]): Record<string, unknown> | undefined {
  if (toolChoice == null) return undefined;
  if (typeof toolChoice === "string") {
    if (toolChoice === "required" || toolChoice === "any") return { type: "any" };
    if (toolChoice === "none") return undefined;
    return { type: "auto" };
  }
  const named = toolChoice as { type?: string; function?: { name?: string } };
  if (named?.type === "function" && typeof named.function?.name === "string") {
    return { type: "tool", name: named.function.name };
  }
  return undefined;
}

export type AnthropicUsage = { input_tokens?: number; output_tokens?: number };

/** Anthropic stop_reason → OpenAI finish_reason. */
export function mapStopReason(stopReason: unknown, hasToolCalls: boolean): string {
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case null:
    case undefined:
      return hasToolCalls ? "tool_calls" : "stop";
    default:
      return typeof stopReason === "string" ? stopReason : "stop";
  }
}

/** Map an Anthropic non-stream completion onto the provider chat result. */
export function mapAnthropicCompletion(
  raw: unknown,
  publicModel: string,
  fallbackPromptTokens = 0,
): ProviderChatResult {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const blocks = Array.isArray(obj.content) ? (obj.content as AnthropicBlock[]) : [];

  let text = "";
  const toolCalls: ProviderChatResult["toolCalls"] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      text += typeof block.text === "string" ? block.text : "";
    } else if (block.type === "tool_use") {
      const use = block as { id?: string; name?: string; input?: unknown };
      toolCalls.push({
        id: use.id ?? `toolu_${Math.random().toString(36).slice(2, 12)}`,
        type: "function",
        function: {
          name: use.name ?? "",
          arguments: JSON.stringify(use.input ?? {}),
        },
      });
    }
  }

  const usageRaw = (obj.usage ?? {}) as AnthropicUsage;
  const inputTokens = Math.max(0, Math.round(Number(usageRaw.input_tokens ?? 0)) || 0);
  const outputTokens = Math.max(0, Math.round(Number(usageRaw.output_tokens ?? 0)) || 0);

  return {
    id: typeof obj.id === "string" && obj.id ? obj.id : `msg_${Math.random().toString(36).slice(2, 14)}`,
    model: publicModel,
    content: text,
    toolCalls,
    finishReason: mapStopReason(obj.stop_reason, toolCalls.length > 0),
    usage: {
      prompt_tokens: inputTokens || fallbackPromptTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens || fallbackPromptTokens,
    },
    raw: obj,
  };
}

/**
 * Mutable accumulator for one streamed Anthropic message. `mapAnthropicStreamEvent`
 * is a pure reducer: it mutates `state` and returns the StreamEvents to emit.
 */
export type AnthropicStreamState = {
  /** tool_use index -> accumulated call */
  toolCalls: Map<number, { id: string; name: string; args: string }>;
  usage: AnthropicUsage;
  finishReason: string | null;
};

export function newAnthropicStreamState(): AnthropicStreamState {
  return { toolCalls: new Map(), usage: {}, finishReason: null };
}

/**
 * Handle one parsed Anthropic SSE message. Returns the StreamEvents to emit
 * (possibly empty, e.g. for `ping`, `content_block_start`, `message_delta`).
 * Throws GatewayError on `error` frames.
 */
export function mapAnthropicStreamEvent(
  state: AnthropicStreamState,
  msg: { event?: string; data: string },
): StreamEvent[] {
  const payload = parseSSEJson<Record<string, unknown>>(msg.data);
  if (!payload) return [];

  const type = typeof payload.type === "string" ? payload.type : (msg.event ?? "");

  switch (type) {
    case "ping":
      return [];
    case "error": {
      const err = payload.error as { type?: string; message?: string } | undefined;
      const message = err?.message ?? "Anthropic stream error";
      throw new GatewayError(502, message, {
        type: err?.type ?? "api_error",
        code: "stream_error",
        provider: "anthropic",
      });
    }
    case "message_start": {
      const message = payload.message as { usage?: AnthropicUsage } | undefined;
      if (message?.usage) state.usage = { ...state.usage, ...message.usage };
      return [];
    }
    case "content_block_start": {
      const index = Number(payload.index ?? 0);
      const block = payload.content_block as { type?: string; id?: string; name?: string } | undefined;
      if (block?.type === "tool_use") {
        state.toolCalls.set(index, { id: block.id ?? "", name: block.name ?? "", args: "" });
      }
      return [];
    }
    case "content_block_delta": {
      const index = Number(payload.index ?? 0);
      const delta = payload.delta as { type?: string; text?: string; partial_json?: string } | undefined;
      if (delta?.type === "text_delta") {
        return [{ type: "delta", text: delta.text ?? "" }];
      }
      if (delta?.type === "input_json_delta") {
        const current = state.toolCalls.get(index) ?? { id: "", name: "", args: "" };
        current.args += delta.partial_json ?? "";
        state.toolCalls.set(index, current);
        const fn: NonNullable<ToolCallDelta["function"]> = { arguments: delta.partial_json ?? "" };
        if (current.name) fn.name = current.name;
        const td: ToolCallDelta = { index, function: fn };
        if (current.id) td.id = current.id;
        return [{ type: "delta", toolCall: td }];
      }
      return [];
    }
    case "content_block_stop":
      return [];
    case "message_delta": {
      const usage = payload.usage as AnthropicUsage | undefined;
      if (usage) state.usage = { ...state.usage, ...usage };
      const delta = payload.delta as { stop_reason?: unknown } | undefined;
      if (delta?.stop_reason !== undefined) {
        state.finishReason = mapStopReason(delta.stop_reason, state.toolCalls.size > 0);
      }
      return [];
    }
    case "message_stop": {
      const events: StreamEvent[] = [];
      const inTok = Math.max(0, Math.round(Number(state.usage.input_tokens ?? 0)) || 0);
      const outTok = Math.max(0, Math.round(Number(state.usage.output_tokens ?? 0)) || 0);
      if (inTok || outTok) {
        events.push({ type: "usage", usage: { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok } });
      }
      events.push({ type: "done", finishReason: state.finishReason ?? "stop" });
      state.finishReason = null;
      return events;
    }
    default:
      // Unknown event type (e.g. future additions) — ignore.
      return [];
  }
}

/** Build the Anthropic request body from a provider request. Exported for tests. */
export function buildAnthropicBody(req: ProviderRequest): Record<string, unknown> {
  const { messages, system } = toAnthropicMessages(req.messages);
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens && req.maxTokens > 0 ? req.maxTokens : DEFAULT_MAX_TOKENS,
    messages,
  };
  if (system) body.system = system;
  if (req.temperature != null) body.temperature = req.temperature;
  if (req.topP != null) body.top_p = req.topP;
  if (req.stop?.length) body.stop_sequences = req.stop;
  if (req.tools?.length) {
    // Anthropic tool_choice has no "none"; omit tools entirely in that case.
    if (req.toolChoice !== "none") {
      body.tools = req.tools.map(toAnthropicTool);
      const choice = toAnthropicToolChoice(req.toolChoice);
      if (choice !== undefined) body.tool_choice = choice;
    }
  }
  if (req.stream) body.stream = true;
  return body;
}

function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
  };
}

export type AnthropicCreds = { apiKey?: string; baseUrl?: string };

/**
 * Create an Anthropic `ProviderAdapter`.
 * Empty apiKey → 503 `provider_not_configured` on first use (same shape as
 * openai.ts's missingKey()).
 */
export function createAnthropicAdapter(creds: AnthropicCreds): ProviderAdapter {
  const base = trimBase(creds.baseUrl);
  const apiKey = creds.apiKey ?? "";

  return {
    provider: "anthropic",
    async chat(req: ProviderRequest, signal?: AbortSignal): Promise<ProviderChatResult> {
      if (!apiKey) throw missingKey("Anthropic");
      const body = buildAnthropicBody({ ...req, stream: false });
      const res = await upstreamFetch(
        `${base}/v1/messages`,
        { method: "POST", headers: anthropicHeaders(apiKey), body: JSON.stringify(body) },
        signal,
        env.GATEWAY_TIMEOUT_MS,
      );
      if (!res.ok) throw await upstreamErrorFromResponse(res, "anthropic");
      const json = await res.json();
      return mapAnthropicCompletion(json, req.publicModel, estimatePromptTokens(req.messages, req.tools));
    },
    async *stream(req: ProviderRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent, void, unknown> {
      if (!apiKey) throw missingKey("Anthropic");
      const body = buildAnthropicBody({ ...req, stream: true });
      const res = await upstreamFetch(
        `${base}/v1/messages`,
        { method: "POST", headers: { ...anthropicHeaders(apiKey), accept: "text/event-stream" }, body: JSON.stringify(body) },
        signal,
        env.GATEWAY_TIMEOUT_MS,
      );
      if (!res.ok) throw await upstreamErrorFromResponse(res, "anthropic");
      if (!res.body) return;

      const state = newAnthropicStreamState();
      for await (const msg of parseSSEStream(res.body, signal)) {
        for (const ev of mapAnthropicStreamEvent(state, msg)) yield ev;
      }
    },
  };
}