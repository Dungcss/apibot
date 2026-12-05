/**
 * POST /api/payments/plan — mua gói (pro / business / enterprise).
 *
 * Body: { planId: "pro"|"business"|"enterprise", method: PaymentMethod }
 * Response (200): CheckoutResult (thêm `paymentId` — additive, cho UI redirect).
 * Gói free bị từ chối (không cần thanh toán).
 */
import { getSessionUser } from "@/lib/auth";
import { clientIp, errorJson, json, readJsonBody, serverErrorJson } from "@/lib/http";
import { planOf } from "@/lib/plans";
import { isPaymentMethod } from "@/payments/types";
import { createPayment } from "@/payments";

export async function POST(req: Request): Promise<Response> {
  try {
    const user = await getSessionUser();
    if (!user) return errorJson(401, "Vui lòng đăng nhập để nâng cấp gói.");

    let body: { planId?: unknown; method?: unknown };
    try {
      body = await readJsonBody(req);
    } catch {
      return errorJson(400, "JSON không hợp lệ.");
    }

    if (!isPaymentMethod(body.method)) {
      return errorJson(400, "Phương thức thanh toán không hợp lệ.");
    }

    const plan = planOf(typeof body.planId === "string" ? body.planId : "");
    if (plan.id === "free" || plan.priceVnd <= 0) {
      return errorJson(400, "Gói không hợp lệ hoặc miễn phí — không cần thanh toán.");
    }

    const { row, checkout } = await createPayment({
      userId: user.id,
      kind: "plan",
      method: body.method,
      amountVnd: plan.priceVnd,
      credits: plan.includedCredits,
      planId: plan.id,
      ip: clientIp(req),
    });

    return json({ ...checkout, paymentId: row.id });
  } catch (err) {
    return serverErrorJson(err);
  }
}