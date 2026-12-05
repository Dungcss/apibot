/**
 * Build the customer-facing OpenAI `chat.completion` / `chat.completion.chunk`
 * payloads from our neutral provider results. Pure — used by `runChat` and by
 * the route layer when an error happens after the stream has started.
 */

import type { OpenAIUsage } from "@/lib/types";
import type { ProviderChatResult, ToolCall, ToolCallDelta } from "./types";

export type ChunkOptions = {
  id: string;
  /** Public model id echoed to the customer. */
  model: string;
  created: number;
};

/** One `chat.completion.chunk` object. */
export function makeChunk(
  opts: ChunkOptions,
  delta: { role?: string; content?: string; tool_calls?: ToolCallDelta[] },
  finishReason: string | null,
  usage?: OpenAIUsage,
): Record<string, unknown> {
  const chunk: Record<string, unknown> = {
    id: opts.id,
    object: "chat.completion.chunk",
    created: opts.created,
    model: opts.model,
    system_fingerprint: "fp_apibot",
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  };
  if (usage) chunk.usage = usage;
  return chunk;
}

/** The opening chunk: `delta: { role: "assistant" }`. */
export function firstChunk(opts: ChunkOptions): Record<string, unknown> {
  return makeChunk(opts, { role: "assistant", content: "" }, null);
}

/**
 * OpenAI-style usage object. With `includeUsage=false` the `usage` key is
 * omitted (that is what the real API does unless `stream_options.include_usage`
 * is set) but we ALWAYS append a final usage-only chunk when the client asked
 * for it, and always report the numbers in `x-apibot-usage-*` headers.
 */
export function usageChunk(opts: ChunkOptions, usage: OpenAIUsage): Record<string, unknown> {
  return {
    id: opts.id,
    object: "chat.completion.chunk",
    created: opts.created,
    model: opts.model,
    system_fingerprint: "fp_apibot",
    choices: [],
    usage,
  };
}

/** Full non-stream `chat.completion` body. */
export function makeCompletion(
  opts: ChunkOptions,
  result: Pick<ProviderChatResult, "content" | "toolCalls" | "finishReason" | "usage">,
  includeUsage = true,
): Record<string, unknown> {
  const message: Record<string, unknown> = { role: "assistant", content: result.content || (result.toolCalls.length ? null : "") };
  if (result.toolCalls.length) {
    message.tool_calls = result.toolCalls.map((tc: ToolCall, i: number) => ({
      index: i,
      id: tc.id,
      type: "function",
      function: { name: tc.function.name, arguments: tc.function.arguments },
    }));
  }
  const body: Record<string, unknown> = {
    id: opts.id,
    object: "chat.completion",
    created: opts.created,
    model: opts.model,
    system_fingerprint: "fp_apibot",
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: result.finishReason || (result.toolCalls.length ? "tool_calls" : "stop"),
      },
    ],
  };
  if (includeUsage) body.usage = result.usage;
  return body;
}
