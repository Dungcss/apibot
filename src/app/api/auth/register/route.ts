import { z } from "zod";
import { createSession, signUp } from "@/lib/auth";
import { BodyTooLargeError, InvalidJsonError, errorJson, json, readJsonBody } from "@/lib/http";
import { withSessionCookie } from "@/lib/ui-route";

const RegisterBody = z.object({
  email: z.string({ message: "Email không hợp lệ" }).min(1, "Thiếu email"),
  name: z.string({ message: "Họ tên không hợp lệ" }).min(1, "Thiếu họ tên"),
  password: z.string({ message: "Mật khẩu không hợp lệ" }).min(1, "Thiếu mật khẩu"),
});

/**
 * POST /api/auth/register  { email, name, password }
 * → signUp (free plan + SIGNUP_BONUS_CREDITS + starter API key) → session cookie
 * → { user, apiKey } — the full API key is returned ONCE (only its hash is stored).
 */
export async function POST(req: Request): Promise<Response> {
  try {
    const raw = await readJsonBody<unknown>(req);
    const parsed = RegisterBody.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return errorJson(400, first?.message ?? "Dữ liệu không hợp lệ", "invalid_request_error");
    }
    const { user, firstApiKey } = await signUp({
      email: parsed.data.email,
      name: parsed.data.name,
      password: parsed.data.password,
    });
    await createSession(user.id, user.role);
    const res = json({ user, apiKey: firstApiKey });
    return await withSessionCookie(res);
  } catch (err) {
    if (err instanceof BodyTooLargeError) return errorJson(413, err.message, "invalid_request_error");
    if (err instanceof InvalidJsonError) return errorJson(400, err.message, "invalid_request_error");
    // signUp throws Vietnamese validation errors ("Email không hợp lệ", ...).
    return errorJson(400, err instanceof Error ? err.message : "Đăng ký thất bại, vui lòng thử lại", "invalid_request_error");
  }
}