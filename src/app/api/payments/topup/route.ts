/**
 * POST /api/payments/topup — tạo giao dịch nạp credit.
 *
 * Body: { method: PaymentMethod, amountVnd: number }
 * Response (200): CheckoutResult (thêm `paymentId` — additive, cho UI redirect).
 * 401 khi chưa đăng nhập; 400 khi body/amount không hợp lệ.
 */
import { getSessionUser } from "@/lib/auth";
import { clientIp, errorJson, json, readJsonBody, serverErrorJson } from "@/lib/http";
import { isPaymentMethod } from "@/payments/types";
import { validateTopupAmount } from "@/payments/codes";
import { createPayment } from "@/payments";

export async function POST(req: Request): Promise<Response> {
  try {
    const user = await getSessionUser();
    if (!user) return errorJson(401, "Vui lòng đăng nhập để nạp credit.");

    let body: { method?: unknown; amountVnd?: unknown };
    try {
      body = await readJsonBody(req);
    } catch {
      return errorJson(400, "JSON không hợp lệ.");
    }

    if (!isPaymentMethod(body.method)) {
      return errorJson(400, "Phương thức thanh toán không hợp lệ.");
    }

    const amount = validateTopupAmount(body.amountVnd);
    if (!amount.ok) return errorJson(400, amount.message);

    const { row, checkout } = await createPayment({
      userId: user.id,
      kind: "topup",
      method: body.method,
      amountVnd: amount.amountVnd,
      credits: amount.credits,
      ip: clientIp(req),
    });

    return json({ ...checkout, paymentId: row.id });
  } catch (err) {
    return serverErrorJson(err);
  }
}