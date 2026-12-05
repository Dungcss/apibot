import { createApiKey, getSessionUser, listApiKeys, revokeApiKey } from "@/lib/auth";
import { BodyTooLargeError, errorJson, json, readJsonBody, serverErrorJson } from "@/lib/http";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET /api/keys → { keys: ApiKeyRow[] } (no hashes, no plaintext). */
export async function GET(): Promise<Response> {
  const user = await getSessionUser();
  if (!user) return errorJson(401, "Chưa đăng nhập", "authentication_error");
  try {
    return json({ keys: await listApiKeys(user.id) });
  } catch (err) {
    return serverErrorJson(err);
  }
}

/**
 * POST /api/keys  { name? } → { id, name, prefix, key }.
 * The full key is shown ONCE (only its SHA-256 is stored). Max 20 active keys.
 */
export async function POST(req: Request): Promise<Response> {
  const user = await getSessionUser();
  if (!user) return errorJson(401, "Chưa đăng nhập", "authentication_error");
  try {
    let body: Record<string, unknown> = {};
    try {
      body = await readJsonBody<Record<string, unknown>>(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return errorJson(413, err.message, "invalid_request_error");
      }
      body = {}; // name is optional
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "Default";
    const gen = await createApiKey(user.id, name);
    return json({ id: gen.id, name: name.slice(0, 60) || "Default", prefix: gen.prefix, key: gen.key });
  } catch (err) {
    // createApiKey throws Vietnamese errors (20-key limit, ...).
    return errorJson(400, err instanceof Error ? err.message : "Tạo API key thất bại", "invalid_request_error");
  }
}

/** DELETE /api/keys?id=<uuid> → revoke → { ok: true } | 404. */
export async function DELETE(req: Request): Promise<Response> {
  const user = await getSessionUser();
  if (!user) return errorJson(401, "Chưa đăng nhập", "authentication_error");
  try {
    const rawId = new URL(req.url).searchParams.get("id");
    const id = rawId?.trim() ?? "";
    if (!id) return errorJson(400, "Thiếu id của API key", "invalid_request_error");
    if (!UUID_RE.test(id)) return errorJson(400, "ID của API key không hợp lệ", "invalid_request_error");
    const ok = await revokeApiKey(user.id, id);
    if (!ok) return errorJson(404, "Không tìm thấy API key", "not_found_error");
    return json({ ok: true });
  } catch (err) {
    return serverErrorJson(err);
  }
}