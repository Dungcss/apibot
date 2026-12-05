/**
 * GET /api/payments/vnpay/return — VNPay browser return (query `vnp_*`).
 *
 * Signature-verified (HMAC-SHA512 over sorted params) via `verifyVnpay`;
 * amount + status re-checked against the DB; settle is idempotent
 * (atomic pending→paid). Redirects to `/dashboard?payment=ok|fail`.
 */
import { redirectResponse } from "@/lib/http";
import { payEnv } from "@/payments/config";
import { verifyVnpay } from "@/payments/vnpay";
import { getPaymentById, markPaymentFailed, settlePayment } from "@/payments";

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const params: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    if (key.startsWith("vnp_")) params[key] = value;
  });

  const env = payEnv();
  const result = verifyVnpay(params, env.vnpay.hashSecret);
  if (!result.ok) {
    return redirectResponse(`/dashboard?payment=fail&reason=vnpay_${result.reason}`);
  }
  const data = result.data;

  const txnRef = data.vnp_TxnRef ?? "";
  const row = await getPaymentById(txnRef);
  if (!row) return redirectResponse("/dashboard?payment=fail&reason=not_found");

  // vnp_Amount is the amount × 100 — re-check against the stored amount (never trust the callback alone).
  const amount = Number(data.vnp_Amount ?? "0") / 100;
  if (!Number.isSafeInteger(amount) || amount !== row.amountVnd) {
    return redirectResponse("/dashboard?payment=fail&reason=amount_mismatch");
  }

  const responseCode = data.vnp_ResponseCode ?? "";
  const txStatus = data.vnp_TransactionStatus ?? "";
  const success = responseCode === "00" && (txStatus === "" || txStatus === "0");

  try {
    if (success) {
      await settlePayment(row.id, { providerRef: data.vnp_TransactionNo ?? row.id, raw: data });
      return redirectResponse("/dashboard?payment=ok");
    }
    await markPaymentFailed(row.id);
    return redirectResponse(`/dashboard?payment=fail&reason=vnpay_${responseCode || "unknown"}`);
  } catch (err) {
    console.error("[payments] vnpay/return:", err);
    return redirectResponse("/dashboard?payment=fail&reason=db_error");
  }
}