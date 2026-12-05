import { nextChunk } from "./types";

/**
 * Server-Sent Events helpers shared by the gateway and every adapter.
 *
 * `formatSSE` produces a wire frame; `parseSSEStream` consumes an upstream
 * `text/event-stream` body without a dependency (no eventsource lib needed in
 * Node 18+). Parser follows the WHATWG rules closely enough for OpenAI,
 * Anthropic and Gemini: `event:`/`data:`/`id:` fields, comments (`:` prefix)
 * ignored, multi-line `data` joined with "\n", dispatch on blank line, and a
 * final dispatch when the stream ends without a trailing blank line.
 */

export type SSEMessage = { event?: string; data: string };

/** Format one SSE message. `data` may be a string or any JSON-serialisable value. */
export function formatSSE(data: unknown, event?: string, id?: string): string {
  let body: string;
  if (typeof data === "string") body = data;
  else body = JSON.stringify(data);
  // Each line of multi-line data needs its own `data:` prefix.
  const lines = body.split("\n").map((l) => `data: ${l}`).join("\n");
  let out = "";
  if (id !== undefined) out += `id: ${id}\n`;
  if (event !== undefined) out += `event: ${event}\n`;
  out += `${lines}\n\n`;
  return out;
}

/** `data: [DONE]\n\n` — the OpenAI stream terminator. */
export const SSE_DONE = "data: [DONE]\n\n";

/**
 * Adapt a WHATWG ReadableStream of bytes into text. The DOM lib types
 * `ReadableStream<R>` for *both* byte and non-byte streams, so we narrow with a
 * cast instead of enumerating the two variants.
 */
export function streamToAsyncIterable<T>(stream: ReadableStream<T>): AsyncIterable<T> {
  return stream as unknown as AsyncIterable<T>;
}

/** Whether `e` is a WHATWG ReadableStream (vs. an AsyncIterable of chunks). */
export function isReadableStream<T>(e: unknown): e is ReadableStream<T> {
  return typeof e === "object" && e !== null && typeof (e as { getReader?: unknown }).getReader === "function";
}

/**
 * Parse an upstream SSE body into messages. `signal` aborts a pending read so a
 * client disconnect tears the upstream connection down immediately. Skips
 * comments/keep-alives, joins multi-line `data`, normalises CRLF line endings,
 * and dispatches a final message when the body ends without a blank line.
 */
export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>,
  signal?: AbortSignal,
): AsyncGenerator<SSEMessage, void, unknown> {
  let buffer = "";
  let event: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SSEMessage | null => {
    if (dataLines.length === 0) {
      event = undefined;
      return null;
    }
    const data = dataLines.join("\n");
    const msg: SSEMessage = event !== undefined ? { event, data } : { data };
    dataLines = [];
    event = undefined;
    return msg;
  };

  const feed = async function* (chunk: string, isFinal = false): AsyncGenerator<SSEMessage, void, unknown> {
    buffer += chunk;
    let heldCr = "";
    if (!isFinal && buffer.endsWith("\r")) {
      heldCr = "\r";
      buffer = buffer.slice(0, -1);
    }
    // Normalise line endings so a CRLF split across chunks is handled.
    const parts = buffer.split(/\r\n|\r|\n/);
    buffer = (parts.pop() ?? "") + heldCr;
    for (const line of parts) {
      if (line === "") {
        const msg = flush();
        if (msg) yield msg;
        continue;
      }
      if (line.startsWith(":")) continue; // comment / keep-alive
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") dataLines.push(value);
      else if (field === "event") event = value;
      // `id:` and `retry:` are irrelevant for a single response body.
    }
  };

  const decoder = new TextDecoder();
  const emit = async function* (chunk: Uint8Array | string): AsyncGenerator<SSEMessage, void, unknown> {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    if (!text) return;
    for await (const msg of feed(text)) yield msg;
  };

  if (isReadableStream<Uint8Array>(stream)) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await nextChunk(reader, signal);
        if (done) break;
        if (value) for await (const msg of emit(value)) yield msg;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    for await (const chunk of stream) {
      if (signal?.aborted) break;
      for await (const msg of emit(chunk)) yield msg;
    }
  }
  const tail = decoder.decode();
  if (tail || buffer) for await (const msg of feed(tail, true)) yield msg;
  // Dispatch a trailing message that had no final blank line.
  if (buffer.length > 0) {
    for (const line of buffer.split(/\r\n|\r|\n/)) {
      if (line.startsWith("data:")) {
        let v = line.slice(5);
        if (v.startsWith(" ")) v = v.slice(1);
        dataLines.push(v);
      }
    }
    buffer = "";
    const msg = flush();
    if (msg) yield msg;
  }
}

/** Parse a JSON SSE data payload, returning null for `[DONE]` or malformed JSON. */
export function parseSSEJson<T = unknown>(data: string): T | null {
  const trimmed = data.trim();
  if (!trimmed || trimmed === "[DONE]") return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}
