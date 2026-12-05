/**
 * POST /v1/messages — Anthropic Messages API endpoint (SDK anthropic / Claude Code).
 */
import { runAnthropicMessages } from "@/gateway/protocol-proxy";
import { authenticateApiKey } from "@/lib/auth";
import { BodyTooLargeError, clientIp, getApiToken, json, NO_STORE, readJsonBody, serverErrorJson } from "@/lib/http";
import type { AuthUser } from "@/lib/types";

export const dynamic = "force-dynamic";

const UNAUTHORIZED = "Invalid or missing API key. Send 'x-api-key: <key>' or 'Authorization: Bearer <key>' header.";

export async function POST(req: Request): Promise<Response> {
  const token = getApiToken(req);
  let auth: { user: AuthUser; keyId: string } | null = null;
  try {
    auth = token ? await authenticateApiKey(token) : null;
  } catch {
    auth = null;
  }
  if (!auth) {
    return json(
      { type: "error", error: { type: "authentication_error", code: "invalid_api_key", message: UNAUTHORIZED } },
      { status: 401, headers: new Headers(NO_STORE) },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody<Record<string, unknown>>(req, 8 * 1024 * 1024);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return json(
        { type: "error", error: { type: "invalid_request_error", code: "body_too_large", message: err.message } },
        { status: 413, headers: new Headers(NO_STORE) },
      );
    }
    return json(
      {
        type: "error",
        error: {
          type: "invalid_request_error",
          code: "invalid_json",
          message: err instanceof Error ? err.message : "Invalid JSON body",
        },
      },
      { status: 400, headers: new Headers(NO_STORE) },
    );
  }

  try {
    return await runAnthropicMessages({
      auth: auth.user,
      apiKeyId: auth.keyId,
      body,
      headers: req.headers,
      ip: clientIp(req),
      signal: req.signal,
    });
  } catch (err) {
    return serverErrorJson(err);
  }
}
