/**
 * GET /v1/models — OpenAI-compatible model list.
 * Auth: same API-key scheme as /v1/chat/completions (Bearer or x-api-key).
 * Respects runtime `model_prices.enabled = false` overrides via shared cache.
 */
import { authenticateApiKey } from "@/lib/auth";
import { errorJson, getApiToken, json, NO_STORE } from "@/lib/http";
import { resolvePublicModels } from "@/lib/model-runtime";

export const dynamic = "force-dynamic";

const UNAUTHORIZED = "Invalid or missing API key. Send 'Authorization: Bearer <key>' or 'x-api-key: <key>' header.";

export async function GET(req: Request): Promise<Response> {
  const token = getApiToken(req);
  let auth: { user: import("@/lib/types").AuthUser; keyId: string } | null = null;
  try {
    auth = token ? await authenticateApiKey(token) : null;
  } catch {
    auth = null; // fail closed on unexpected auth errors
  }
  if (!auth) {
    return errorJson(401, UNAUTHORIZED, "authentication_error", "invalid_api_key");
  }

  const models = await resolvePublicModels();
  const created = Math.floor(Date.now() / 1000);
  const data = models.map((model) => ({
    id: model.id,
    object: "model",
    created,
    owned_by: model.vendor.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "dulaa",
    kind: model.kind,
    supported_endpoint_types: model.endpoints,
  }));

  return json({ object: "list", data }, { headers: new Headers(NO_STORE) });
}