/**
 * GET /api/payments/[id] — chi tiết một giao dịch (chủ sở hữu hoặc admin).
 *
 * Response (200): { row: PaymentRow & { userId } }
 * 401 chưa đăng nhập; 404 không thấy; 403 không phải chủ sở hữu.
 * Trang /pay/[id] poll route này mỗi 3 giây cho đến khi `status === "paid"`.
 */
import { getSessionUser } from "@/lib/auth";
import { errorJson, json, serverErrorJson } from "@/lib/http";
import { getPaymentWithUser } from "@/payments";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const user = await getSessionUser();
    if (!user) return errorJson(401, "Vui lòng đăng nhập.");

    const { id } = await ctx.params;
    const row = await getPaymentWithUser(id);
    if (!row) return errorJson(404, "Không tìm thấy giao dịch.");
    if (row.userId !== user.id && user.role !== "admin") {
      return errorJson(403, "Bạn không có quyền xem giao dịch này.");
    }

    return json({ row });
  } catch (err) {
    return serverErrorJson(err);
  }
}