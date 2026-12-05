/**
 * POST /api/payments/momo/ipn — MoMo IPN callback (JSON body).
 *
 * Signature-verified (HMAC-SHA256 over `MOMO_IPN_SIGN_ORDER`) via `verifyMomoIpn`;
 * `orderId` is the payment id (adapter sets orderId = payment.id); amount re-checked
 * against the DB; settle is idempotent. Always answers 200 `{ok}` once verified so
 * MoMo stops retrying — failed results mark the payment failed.
 */
import { errorJson, json, readJsonBody, serverErrorJson } from "@/lib/http";
import { payEnv } from "@/payments/config";
import { isMomoSuccess, verifyMomoIpn } from "@/payments/momo";
import { getPaymentById, markPaymentFailed, settlePayment } from "@/payments";

export async function POST(req: Request): Promise<Response> {
  try {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      return errorJson(400, "JSON không hợp lệ.");
    }

    const env = payEnv();
    const result = verifyMomoIpn(body, { accessKey: env.momo.accessKey, secretKey: env.momo.secretKey });
    if (!result.ok) {
      const status = result.reason === "not_configured" ? 503 : 401;
      return errorJson(status, `MoMo IPN: ${result.reason}`);
    }
    const data = result.data;

    const row = await getPaymentById(String(data.orderId ?? ""));
    if (!row || row.method !== "momo") return errorJson(404, "Không tìm thấy giao dịch.");

    // Re-check the amount against the stored row (callbacks are never trusted for money).
    const amount = Number(data.amount);
    if (!Number.isSafeInteger(amount) || amount !== row.amountVnd) {
      return errorJson(400, "Số tiền không khớp.");
    }

    if (isMomoSuccess(data.resultCode)) {
      const settled = await settlePayment(row.id, {
        providerRef: data.transId === null || data.transId === undefined ? undefined : String(data.transId),
        raw: data,
      });
      return json({ ok: true, settled: settled !== null, status: (settled ?? row).status });
    }

    await markPaymentFailed(row.id);
    return json({ ok: true, settled: false, status: "failed" });
  } catch (err) {
    return serverErrorJson(err);
  }
}