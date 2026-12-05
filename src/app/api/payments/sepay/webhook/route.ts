/**
 * POST /api/payments/sepay/webhook — Sepay bank-transfer webhook.
 *
 * Secret check: `Authorization: Apikey <SEPAY_WEBHOOK_SECRET>`,
 * constant-time via `checkSepaySecret`. Incoming transfers only; matching by
 * transfer code (`ABP…` in `code`/`content`) first, then by exact pending amount.
 * Enforces `row.method === "sepay"`, `amount >= row.amountVnd`, and `providerRef` replay protection.
 */
import { errorJson, json, readJsonBody, serverErrorJson } from "@/lib/http";
import { payEnv } from "@/payments/config";
import { checkSepaySecret, isIncoming, sepayAmount, sepayCodes, type SepayWebhookPayload } from "@/payments/sepay";
import { findPendingPaymentByAmount, getPaymentByCode, hasPaidProviderRef, settlePayment } from "@/payments";

export async function POST(req: Request): Promise<Response> {
  try {
    const env = payEnv();
    const expected = env.sepay.webhookSecret;

    const authHeader = req.headers.get("authorization") ?? "";
    const provided = authHeader.replace(/^apikey\s+/i, "").trim();

    if (!checkSepaySecret(provided, expected)) {
      return errorJson(401, "Webhook secret không hợp lệ.");
    }

    let body: SepayWebhookPayload;
    try {
      body = (await readJsonBody(req)) as SepayWebhookPayload;
    } catch {
      return errorJson(400, "JSON không hợp lệ.");
    }
    if (!body || typeof body !== "object") return errorJson(400, "JSON không hợp lệ.");

    // Only incoming transfers settle payments.
    if (!isIncoming(body)) return json({ ok: true, ignored: "outgoing" });

    const amount = sepayAmount(body);
    const providerRef =
      body.referenceCode !== null && body.referenceCode !== undefined
        ? String(body.referenceCode).trim()
        : body.id !== null && body.id !== undefined
          ? String(body.id).trim()
          : "";

    if (providerRef && (await hasPaidProviderRef("sepay", providerRef))) {
      return json({ ok: true, ignored: "duplicate_provider_ref" });
    }

    // 1) match by transfer code (content "ABP…" → payments.code, case-insensitive)
    for (const code of sepayCodes(body)) {
      const row = await getPaymentByCode(code);
      if (!row || row.method !== "sepay") continue;
      if (!Number.isSafeInteger(amount) || amount < row.amountVnd || row.amountVnd <= 0) {
        return json({ ok: true, ignored: "amount_insufficient", paymentId: row.id });
      }
      const settled = await settlePayment(row.id, { providerRef: providerRef || undefined, raw: body });
      return json({ ok: true, matched: "code", settled: settled !== null, paymentId: row.id });
    }

    // 2) fallback: oldest pending sepay payment with the exact amount
    if (Number.isSafeInteger(amount) && amount > 0) {
      const row = await findPendingPaymentByAmount("sepay", amount);
      if (row) {
        const settled = await settlePayment(row.id, { providerRef: providerRef || undefined, raw: body });
        return json({ ok: true, matched: "amount", settled: settled !== null, paymentId: row.id });
      }
    }

    // Verified but unmatched — still 200 so Sepay doesn't retry forever.
    return json({ ok: true, matched: "none" });
  } catch (err) {
    return serverErrorJson(err);
  }
}