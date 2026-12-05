/**
 * POST /api/payments/mock — thanh toán GIẢ LẬP (chỉ khi cổng thật chưa cấu hình).
 *
 * Body: { id: paymentId }
 * Chỉ chủ sở hữu giao dịch (hoặc admin) được settle; từ chối (409) khi adapter
 * thật của method đó ĐÃ cấu hình — lúc đó phải đi luồng thật.
 * Idempotent: settlePayment chỉ grant credits một lần (atomic pending→paid).
 *
 * Response (200): { row, mock: true }
 */
import { getSessionUser } from "@/lib/auth";
import { env } from "@/lib/env";
import { errorJson, json, readJsonBody, serverErrorJson } from "@/lib/http";
import { METHOD_LABEL } from "@/payments/types";
import { getAdapter, getPaymentWithUser, settlePayment } from "@/payments";

export async function POST(req: Request): Promise<Response> {
  try {
    if (env.isProduction && process.env.ALLOW_MOCK_PAYMENTS !== "true") {
      return errorJson(403, "Thanh toán giả lập đã bị tắt trong môi trường production.");
    }

    const user = await getSessionUser();
    if (!user) return errorJson(401, "Vui lòng đăng nhập.");

    let body: { id?: unknown };
    try {
      body = await readJsonBody(req);
    } catch {
      return errorJson(400, "JSON không hợp lệ.");
    }

    const id = typeof body.id === "string" ? body.id.trim() : "";
    const row = await getPaymentWithUser(id);
    if (!row) return errorJson(404, "Không tìm thấy giao dịch.");
    if (row.userId !== user.id && user.role !== "admin") {
      return errorJson(403, "Bạn không có quyền thực hiện giao dịch này.");
    }

    const adapter = getAdapter(row.method);
    if (adapter?.isConfigured()) {
      return errorJson(
        409,
        `Cổng ${METHOD_LABEL[row.method]} đã được cấu hình — hãy thanh toán qua cổng thật thay vì giả lập.`,
      );
    }

    const settled = (await settlePayment(row.id, { providerRef: "mock", raw: { mock: true } })) ?? row;
    return json({ row: settled, mock: true });
  } catch (err) {
    return serverErrorJson(err);
  }
}