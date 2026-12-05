/**
 * Token estimation — ONLY used when an upstream fails to report usage
 * (some proxies drop `stream_options.include_usage`, or abort mid-stream before
 * the usage chunk). Biased slightly HIGH on purpose: under-billing is worse
 * than a few % overcharge, and the number is visible in `x-apibot-usage-*`.
 *
 * Heuristic: Vietnamese + English mixed text runs ~3.2 characters per token on
 * o200k / cl100k style BPEs. Every message also has per-message framing
 * overhead (role, delimiters) of ~4 tokens, matching OpenAI's cookbook.
 */

import type { ProviderMessage } from "./types";

export const CHARS_PER_TOKEN = 3.2;
export const MESSAGE_FRAMING_TOKENS = 4;
export const REPLY_PRIMING_TOKENS = 3;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Count by code points so emoji / CJK are not double counted as UTF-16 units.
  let chars = 0;
  for (const _ of text) chars++;
  return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN));
}

/** Flatten an OpenAI message's content (string or parts) to plain text. */
function messageText(msg: ProviderMessage): string {
  if (msg.content == null) return "";
  if (typeof msg.content === "string") return msg.content;
  let out = "";
  for (const part of msg.content) {
    if (part.type === "text" && part.text) out += part.text;
    // An image costs far more than its URL text; use a conservative flat cost.
    else if (part.type === "image_url") out += "x".repeat(Math.round(800 * CHARS_PER_TOKEN));
  }
  return out;
}

/**
 * Estimate prompt tokens for a full chat request, including tool definitions.
 */
export function estimateMessageTokens(messages: ProviderMessage[], tools?: unknown[]): number {
  let total = REPLY_PRIMING_TOKENS;
  const last = messages.length - 1;
  messages.forEach((m, i) => {
    total += MESSAGE_FRAMING_TOKENS;
    total += estimateTokens(messageText(m));
    if (m.tool_calls?.length) {
      for (const tc of m.tool_calls) {
        total += estimateTokens(tc.function?.name ?? "");
        total += estimateTokens(tc.function?.arguments ?? "");
        total += 4;
      }
    }
    // `name` / `tool_call_id` are echoed into the prompt.
    if (m.name) total += estimateTokens(m.name);
    if (m.tool_call_id) total += estimateTokens(m.tool_call_id);
    // Assistant messages often have an implicit prefix in chat templates.
    if (i === last && m.role === "assistant") total += 1;
  });
  if (tools && tools.length) {
    total += estimateTokens(JSON.stringify(tools));
  }
  return total;
}
