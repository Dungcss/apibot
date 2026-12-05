/**
 * Small HTTP helpers for Route Handlers (Web `Request` → `Response`).
 * Responses follow the OpenAI error shape: `{ error: { message, type, code } }`.
 */

export const NO_STORE = { "Cache-Control": "no-store" } as const;

/** JSON response helper. */
export function json<T>(data: T, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export type OpenAIErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "rate_limit_error"
  | "insufficient_quota"
  | "server_error"
  | (string & {});

/** OpenAI-style error body: `{ error: { message, type, code } }`. */
export function errorJson(
  status: number,
  message: string,
  type: OpenAIErrorType = typeForStatus(status),
  code?: string | null,
  init?: Omit<ResponseInit, "status">,
): Response {
  const headers = new Headers(init?.headers);
  if (status === 429) headers.set("retry-after", headers.get("retry-after") ?? "1");
  return json({ error: { message, type, code: code ?? null } }, { ...init, status, headers });
}

export function typeForStatus(status: number): OpenAIErrorType {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 402) return "insufficient_quota";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

/** Redirect response (relative or absolute). */
export function redirectResponse(url: string, status: 303 | 307 | 308 = 303): Response {
  return new Response(null, { status, headers: { location: url, ...NO_STORE } });
}

/** `Authorization: Bearer <token>` → token, or null. */
export function getBearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? req.headers.get("Authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  if (!m) return null;
  const token = m[1]!.trim();
  return token.length > 0 ? token : null;
}

/**
 * Same as `getBearer`, but also accepts `X-Api-Key: <token>` (some SDKs, and
 * Anthropic-style clients, use it).
 */
export function getApiToken(req: Request): string | null {
  return getBearer(req) ?? req.headers.get("x-api-key")?.trim() ?? null;
}

export class BodyTooLargeError extends Error {
  constructor(public readonly limit: number) {
    super(`Nội dung request quá lớn (giới hạn ${Math.round(limit / 1024)} KB)`);
    this.name = "BodyTooLargeError";
  }
}

export class InvalidJsonError extends Error {
  constructor(message = "JSON không hợp lệ") {
    super(message);
    this.name = "InvalidJsonError";
  }
}

export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Read and parse a JSON body with a size guard (default 8 MB, matching
 * `serverActions.bodySizeLimit`). Rejects with `BodyTooLargeError` when the
 * declared Content-Length or the streamed size exceeds the limit.
 */
export async function readJsonBody<T = unknown>(req: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<T> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError(maxBytes);

  const text = req.body ? await readLimited(req.body, maxBytes) : "";
  if (text.trim().length === 0) throw new InvalidJsonError("Thiếu nội dung JSON");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new InvalidJsonError();
  }
}

async function readLimited(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new BodyTooLargeError(maxBytes);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder("utf-8").decode(buf);
}

/** Client IP from common proxy headers (fallback "unknown"). */
export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return req.headers.get("x-real-ip")?.trim() ?? "unknown";
}

/** Turn a thrown error into a clean 500 JSON body (never leak internals in production). */
export function serverErrorJson(err: unknown, message = "Đã có lỗi xảy ra, vui lòng thử lại"): Response {
  if (process.env.NODE_ENV !== "production") {
    console.error("[http] unhandled error:", err);
    const detail = err instanceof Error ? err.message : String(err);
    return errorJson(500, `${message} (${detail})`, "server_error");
  }
  console.error("[http] unhandled error:", err);
  return errorJson(500, message, "server_error");
}
