/**
 * Gateway core types — the contract every provider adapter implements.
 *
 * Adapters speak a small, provider-neutral dialect:
 *   - input  : the OpenAI chat-completions request body (already validated)
 *   - output : `ProviderChatResult` (non-stream) or a stream of `StreamEvent`s
 *   - errors : `GatewayError` so the HTTP layer can map status/type/code once.
 */

import type { ModelParams } from "@/lib/models";
import type { OpenAIUsage } from "@/lib/types";

/** One fully-formed tool call produced by the model. */
export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type ProviderContentPart = {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: string };
};

export type ProviderMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ProviderContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
};

export type ProviderToolDef = {
  type: "function";
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
};

/** Normalised request handed to every adapter. */
export type ProviderRequest = {
  /** Upstream model identifier (catalog `upstreamId`). */
  model: string;
  /** Public model id the customer used — echoed back in responses. */
  publicModel: string;
  messages: ProviderMessage[];
  tools?: ProviderToolDef[];
  toolChoice?: unknown;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
  jsonMode?: boolean;
  /**
   * Catalog `params` for this model: which sampling fields the upstream
   * accepts, and whether function tools need `reasoning_effort: "none"`.
   * Optional for backward compatibility — when absent the adapter forwards
   * every field it was given (legacy behaviour).
   */
  params?: ModelParams;
  stream: boolean;
  /** Requested as `stream_options.include_usage`. Adapters decide what to honour. */
  includeUsage: boolean;
};

export type ProviderChatResult = {
  /** Upstream request id, or a generated one. */
  id: string;
  model: string;
  content: string;
  toolCalls: ToolCall[];
  /** OpenAI-style finish reason: "stop" | "length" | "tool_calls" | "content_filter". */
  finishReason: string;
  usage: OpenAIUsage;
  /** Raw upstream JSON (logged for the admin panel, never returned to clients). */
  raw?: unknown;
};

/** Tool-call delta inside a stream event (OpenAI chunk shape). */
export type ToolCallDelta = {
  index: number;
  id?: string;
  type?: "function";
  function?: { name?: string; arguments?: string };
};

export type StreamEvent =
  | { type: "delta"; text?: string; reasoning?: string; toolCall?: ToolCallDelta }
  | { type: "usage"; usage: OpenAIUsage }
  | { type: "done"; finishReason: string };

/**
 * Error raised by an adapter or by the gateway pre-flight. `providerStatus` is
 * the raw upstream HTTP status when the error originated upstream.
 */
export class GatewayError extends Error {
  readonly status: number;
  readonly type: string;
  readonly code: string | null;
  readonly providerStatus: number | null;
  readonly provider: string | null;

  constructor(
    status: number,
    message: string,
    opts: { type?: string; code?: string | null; providerStatus?: number | null; provider?: string | null } = {},
  ) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.type = opts.type ?? defaultTypeForStatus(status);
    this.code = opts.code ?? null;
    this.providerStatus = opts.providerStatus ?? null;
    this.provider = opts.provider ?? null;
  }

  toJSON() {
    return {
      message: this.message,
      type: this.type,
      code: this.code,
      status: this.status,
      providerStatus: this.providerStatus,
    };
  }
}

export function defaultTypeForStatus(status: number): string {
  if (status === 400 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 402) return "insufficient_credits";
  if (status === 403) return "permission_error";
  if (status === 404) return "invalid_request_error";
  if (status === 413) return "invalid_request_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "upstream_error";
  return "api_error";
}

/** Map an arbitrary upstream HTTP status to the status we return to clients. */
export function mapUpstreamStatus(upstream: number): number {
  if (upstream === 400 || upstream === 422) return 400;
  if (upstream === 401 || upstream === 403) return 502;
  if (upstream === 404) return 404;
  if (upstream === 402) return 402;
  if (upstream === 413) return 413;
  if (upstream === 429) return 429;
  return 502;
}

export type ProviderAdapter = {
  readonly provider: "openai" | "anthropic" | "gemini";
  /** Non-streaming completion. Throws `GatewayError`. */
  chat(req: ProviderRequest, signal?: AbortSignal): Promise<ProviderChatResult>;
  /** Streaming completion. Throws `GatewayError` before the first event on failure. */
  stream(req: ProviderRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent, void, unknown>;
};

/** Generate an OpenAI-shaped chat completion id. */
/** Map an upstream HTTP status to the error type code clients expect. */
export function errorCodeForUpstream(upstream: number): string {
  if (upstream === 400 || upstream === 422) return "invalid_request";
  if (upstream === 401 || upstream === 403) return "upstream_auth_error";
  if (upstream === 404) return "model_not_found";
  if (upstream === 402) return "insufficient_credits";
  if (upstream === 413) return "context_length_exceeded";
  if (upstream === 429) return "upstream_rate_limited";
  if (upstream >= 500) return "upstream_unavailable";
  return "upstream_error";
}

/**
 * Build a `GatewayError` from a failed upstream `Response`. Reads the body once
 * (OpenAI `{error:{message}}`, Anthropic `{error:{message}}`, Gemini
 * `{error:{message}}`, or plain text) and keeps it short for the client.
 */
export async function upstreamErrorFromResponse(
  res: Response,
  provider: string,
): Promise<GatewayError> {
  let message = `Upstream ${provider} trả về HTTP ${res.status}.`;
  let upstreamCode: string | null = null;
  let text = "";
  try {
    text = await res.text();
  } catch {
    text = "";
  }
  if (text) {
    try {
      const parsed = JSON.parse(text) as {
        error?: string | { message?: string; type?: string; code?: string };
        message?: string;
      };
      const e = parsed.error;
      if (typeof e === "string") message = e;
      else if (e && typeof e === "object") {
        if (e.message) message = e.message;
        if (e.code) upstreamCode = String(e.code);
      } else if (parsed.message) message = parsed.message;
    } catch {
      message = text.slice(0, 500);
    }
  }
  return new GatewayError(mapUpstreamStatus(res.status), message, {
    code: upstreamCode ?? errorCodeForUpstream(res.status),
    providerStatus: res.status,
    provider,
  });
}

/**
 * `fetch` with a connect timeout that also honours the caller's abort signal.
 * The timeout is cleared as soon as response headers arrive, so a long-running
 * stream is not killed by it — pair it with `raceAbort` while reading the body.
 */
export async function upstreamFetch(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  timeoutMs = 120_000,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("upstream_timeout"));
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (isAbortError(err) && !timedOut) throw err; // client went away — let the caller handle it
    if (timedOut) {
      throw new GatewayError(504, "Máy chủ mô hình không phản hồi kịp. Vui lòng thử lại.", {
        type: "api_error",
        code: "upstream_timeout",
      });
    }
    throw new GatewayError(502, `Không kết nối được tới nhà cung cấp mô hình: ${(err as Error).message}`, {
      type: "upstream_error",
      code: "upstream_unreachable",
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Await `work` but reject as soon as `signal` aborts, so a stalled upstream
 * read cannot outlive the client connection.
 */
export function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Read the next chunk of a stream body, aborting with the client signal. */
export async function nextChunk<T>(
  reader: ReadableStreamDefaultReader<T>,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<T>> {
  return raceAbort(reader.read(), signal);
}

/** Cancel a body reader without throwing (used when unwinding on error/abort). */
export function safeCancel(stream: ReadableStream<unknown> | null | undefined, reason?: unknown): void {
  if (!stream) return;
  void stream.cancel(reason).catch(() => {});
}

/** Generate an OpenAI-shaped chat completion id. */
export function newCompletionId(prefix = "chatcmpl"): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 24)
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `${prefix}-${rand}`;
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === "AbortError") ||
    (typeof err === "object" && err !== null && (err as { name?: string }).name === "AbortError")
  );
}
