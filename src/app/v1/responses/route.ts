/**
 * POST /v1/responses — OpenAI Responses API endpoint.
 */
import { runOpenAIResponses } from "@/gateway/protocol-proxy";
import { authenticateApiKey } from "@/lib/auth";
import { BodyTooLargeError, clientIp, errorJson, getApiToken, readJsonBody, serverErrorJson } from "@/lib/http";
import type { AuthUser } from "@/lib/types";

export const dynamic = "force-dynamic";

const UNAUTHORIZED = "Invalid or missing API key. Send 'Authorization: Bearer <key>' or 'x-api-key: <key>' header.";

export async function POST(req: Request): Promise<Response> {
  const token = getApiToken(req);
  let auth: { user: AuthUser; keyId: string } | null = null;
  try {
    auth = token ? await authenticateApiKey(token) : null;
  } catch {
    auth = null;
  }
  if (!auth) {
    return errorJson(401, UNAUTHORIZED, "authentication_error", "invalid_api_key");
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody<Record<string, unknown>>(req, 8 * 1024 * 1024);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return errorJson(413, err.message, "invalid_request_error", "body_too_large");
    }
    return errorJson(400, err instanceof Error ? err.message : "Invalid JSON body", "invalid_request_error", "invalid_json");
  }

  try {
    return await runOpenAIResponses({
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
