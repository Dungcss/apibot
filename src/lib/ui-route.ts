/**
 * Server-only helpers for route handlers (UI area).
 */
import { cookies } from "next/headers";
import { SESSION_COOKIE, SESSION_TTL_SECONDS } from "@/lib/auth";
import { env } from "@/lib/env";

/**
 * Belt-and-braces: make sure the session cookie set via `cookies()` in a route
 * handler actually reaches the outgoing Response (Set-Cookie header). If the
 * runtime already merged the jar mutation into the response headers this is a
 * no-op; otherwise we append the header manually so cookie auth always works.
 */
export async function withSessionCookie(res: Response, opts: { clear?: boolean } = {}): Promise<Response> {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  const existing = typeof hdrs.getSetCookie === "function" ? hdrs.getSetCookie() : [];
  const already = existing.some((c) => c.split(";")[0]?.trim().startsWith(`${SESSION_COOKIE}=`));
  if (already) return res;

  if (opts.clear) {
    res.headers.append(
      "set-cookie",
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${env.isProduction ? "; Secure" : ""}`,
    );
    return res;
  }

  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    res.headers.append(
      "set-cookie",
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${env.isProduction ? "; Secure" : ""}`,
    );
  }
  return res;
}
