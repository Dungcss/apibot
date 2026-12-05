import { z } from "zod";
import { createSession, signIn } from "@/lib/auth";
import { BodyTooLargeError, InvalidJsonError, errorJson, json, readJsonBody } from "@/lib/http";
import { withSessionCookie } from "@/lib/ui-route";

const LoginBody = z.object({
  email: z.string({ message: "Email không hợp lệ" }).min(1, "Thiếu email"),
  password: z.string({ message: "Mật khẩu không hợp lệ" }).min(1, "Thiếu mật khẩu"),
});

/**
 * POST /api/auth/login  { email, password }
 * → signIn → session cookie → { user }. Wrong credentials → 400 (Vietnamese).
 */
export async function POST(req: Request): Promise<Response> {
  try {
    const raw = await readJsonBody<unknown>(req);
    const parsed = LoginBody.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return errorJson(400, first?.message ?? "Dữ liệu không hợp lệ", "invalid_request_error");
    }
    const user = await signIn(parsed.data.email, parsed.data.password);
    await createSession(user.id, user.role);
    const res = json({ user });
    return await withSessionCookie(res);
  } catch (err) {
    if (err instanceof BodyTooLargeError) return errorJson(413, err.message, "invalid_request_error");
    if (err instanceof InvalidJsonError) return errorJson(400, err.message, "invalid_request_error");
    return errorJson(400, err instanceof Error ? err.message : "Đăng nhập thất bại, vui lòng thử lại", "invalid_request_error");
  }
}