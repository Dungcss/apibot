import { destroySession } from "@/lib/auth";
import { json } from "@/lib/http";
import { withSessionCookie } from "@/lib/ui-route";

/** POST /api/auth/logout → clear the session cookie → { ok: true }. */
export async function POST(): Promise<Response> {
  await destroySession();
  const res = json({ ok: true });
  return await withSessionCookie(res, { clear: true });
}