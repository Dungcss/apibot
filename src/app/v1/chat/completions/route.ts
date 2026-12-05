/**
 * POST /v1/chat/completions — OpenAI-compatible chat completions endpoint.
 *
 * Metering, rate limiting and provider dispatch all live in
 * src/gateway/runner.ts (`runChatCompletion`); this route only does auth +
 * body parsing and forwards the client's abort signal.
 */
import { authenticateApiKey } from "@/lib/auth";
import {
  BodyTooLargeError,
  clientIp,
  errorJson,
  getApiToken,
  readJsonBody,
  serverErrorJson,
} from "@/lib/http";
import { runChatCompletion } from "@/gateway/runner";
import type { AuthUser, ChatCompletionRequest } from "@/lib/types";

export const dynamic = "force-dynamic";

const UNAUTHORIZED = "Invalid or missing API key. Send 'Authorization: Bearer <key>' or 'x-api-key: <key>' header.";

export async function POST(req: Request): Promise<Response> {
  const token = getApiToken(req);
  let auth: { user: AuthUser; keyId: string } | null = null;
  try {
    auth = token ? await authenticateApiKey(token) : null;
  } catch {
    auth = null; // fail closed on unexpected auth errors
  }
  if (!auth) {
    return errorJson(401, UNAUTHORIZED, "authentication_error", "invalid_api_key");
  }

  let body: ChatCompletionRequest;
  try {
    body = await readJsonBody<ChatCompletionRequest>(req, 8 * 1024 * 1024);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return errorJson(413, err.message, "invalid_request_error", "body_too_large");
    }
    return errorJson(400, err instanceof Error ? err.message : "Invalid JSON body", "invalid_request_error", "invalid_json");
  }

  try {
    return await runChatCompletion({
      auth: auth.user,
      apiKeyId: auth.keyId,
      body,
      ip: clientIp(req),
      signal: req.signal,
    });
  } catch (err) {
    return serverErrorJson(err);
  }
}