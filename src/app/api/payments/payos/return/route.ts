/**
 * GET|POST /api/payments/payos/return — PayOS webhook + browser return.
 *
 * Signature-verified (HMAC-SHA256 over sorted `data` keys) via `verifyPayosWebhook`;
 * payment matched by webhook payment-id → transfer-code in the description →
 * pending amount fallback; amount re-checked; settle is idempotent.
 * GET (browser return) → redirect `/dashboard?payment=ok|fail`;
 * POST (webhook) → JSON `{ok, settled}`.
 */
import { errorJson, json, readJsonBody, redirectResponse, serverErrorJson } from "@/lib/http";
import { payosWebhookPaymentId, payEnv } from "@/payments/config";
import { extractPaymentCodes } from "@/payments/codes";
import { isPayosPaid, verifyPayosWebhook } from "@/payments/payos";
import { findPendingPaymentByAmount, getPaymentByCode, getPaymentById, markPaymentFailed, settlePayment } from "@/payments";

/** Query params → webhook-ish body; `data` may arrive as a JSON string. */
function queryToBody(url: URL): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  url.searchParams.forEach((value, key) => {
    out[key] = value;
  });
  if (typeof out.data === "string") {
    try {
      out.data = JSON.parse(out.data);
    } catch {
      /* keep the raw string — verification will reject it */
    }
  }
  return out;
}

/** Verify + match + settle. Returns the settle outcome (never throws for bad input). */
async function handle(body: unknown): Promise<{ verified: boolean; reason?: string; matched: boolean; settled: boolean }> {
  const env = payEnv();
  const result = verifyPayosWebhook(body, env.payos.checksumKey);
  if (!result.ok) return { verified: false, reason: result.reason, matched: false, settled: false };
  if (!result.signatureValid) {
    return {
      verified: false,
      reason: env.payos.checksumKey ? "bad_signature" : "not_configured",
      matched: false,
      settled: false,
    };
  }

  const { payload, data } = result;
  const amount = Number(data.amount);

  // 1) webhook payment-id (works when the order code/description carries a UUID),
  // 2) transfer codes (ABP…) in the description, 3) oldest pending payment with the exact amount.
  let row = null;
  const idFromCode = payosWebhookPaymentId(data);
  if (idFromCode) {
    const candidate = await getPaymentById(idFromCode);
    if (candidate?.method === "payos") row = candidate;
  }
  if (!row) {
    for (const code of extractPaymentCodes(String(data.description ?? ""))) {
      const candidate = await getPaymentByCode(code);
      if (candidate?.method === "payos") {
        row = candidate;
        break;
      }
    }
  }
  if (!row && Number.isSafeInteger(amount) && amount > 0) {
    row = await findPendingPaymentByAmount("payos", amount);
  }
  if (!row) return { verified: true, reason: "no_match", matched: false, settled: false };
  if (row.method !== "payos") {
    return { verified: true, reason: "method_mismatch", matched: false, settled: false };
  }
  if (!Number.isSafeInteger(amount) || amount !== row.amountVnd) {
    return { verified: true, reason: "amount_mismatch", matched: true, settled: false };
  }

  if (isPayosPaid(payload)) {
    const settled = await settlePayment(row.id, {
      providerRef: data.reference ? String(data.reference) : undefined,
      raw: payload,
    });
    return { verified: true, matched: true, settled: settled !== null };
  }
  await markPaymentFailed(row.id);
  return { verified: true, matched: true, settled: false };
}

export async function GET(req: Request): Promise<Response> {
  try {
    const outcome = await handle(queryToBody(new URL(req.url)));
    if (outcome.verified && outcome.settled) return redirectResponse("/dashboard?payment=ok");
    if (outcome.verified) return redirectResponse("/dashboard?payment=fail&reason=payos_unpaid");
    return redirectResponse("/dashboard?payment=fail&reason=payos_signature");
  } catch (err) {
    console.error("[payments] payos/return GET:", err);
    return redirectResponse("/dashboard?payment=fail&reason=db_error");
  }
}

export async function POST(req: Request): Promise<Response> {
  try {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      return errorJson(400, "JSON không hợp lệ.");
    }
    const outcome = await handle(body);
    if (!outcome.verified) {
      const status = outcome.reason === "not_configured" ? 503 : 401;
      return errorJson(status, `PayOS webhook: ${outcome.reason}`);
    }
    return json({ ok: true, ...outcome });
  } catch (err) {
    return serverErrorJson(err);
  }
}