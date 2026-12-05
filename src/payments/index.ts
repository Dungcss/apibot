/**
 * Payments — persistence + orchestration (owner: payments agent).
 *
 * - `createPayment` inserts a `pending` row and produces the CheckoutResult via
 *   the method's adapter; when the adapter is NOT configured (all provider keys
 *   are empty in this deployment) it falls back to the MOCK flow:
 *   `{kind:"redirect", url: "<appUrl>/pay/mock/<paymentId>"}`.
 * - `settlePayment` is IDEMPOTENT: the pending→paid transition is a single
 *   atomic `UPDATE ... WHERE status='pending' RETURNING *`; only the caller
 *   that gets a row back grants credits (via core's `@/lib/credits`).
 * - Webhook/return signature verification lives in the adapter modules
 *   (vnpay.ts / momo.ts / payos.ts / sepay.ts) — route handlers wire them.
 */
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db/client";
import * as t from "@/db/schema";
import { grantTopup, settlePlanPurchase } from "@/lib/credits";
import type { PlanId } from "@/lib/plans";
import { creditsToDbString, toNumber } from "@/lib/format";
import type { CheckoutResult, PaymentKind, PaymentMethod, PaymentRow } from "@/lib/types";
import { PAYMENT_METHODS } from "@/payments/types";
import type { PaymentAdapter, PaymentRecord } from "@/payments/types";
import { getAppUrl } from "@/payments/config";
import { newPaymentCode } from "@/payments/codes";
import { vnpayAdapter } from "@/payments/vnpay";
import { momoAdapter } from "@/payments/momo";
import { payosAdapter } from "@/payments/payos";
import { sepayAdapter } from "@/payments/sepay";

/** Adapter registry — one entry per payment method. */
const ADAPTERS: Record<PaymentMethod, PaymentAdapter> = {
  vnpay: vnpayAdapter,
  momo: momoAdapter,
  payos: payosAdapter,
  sepay: sepayAdapter,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Adapter for a method, or null when unknown. */
export function getAdapter(method: PaymentMethod): PaymentAdapter | null {
  return ADAPTERS[method] ?? null;
}

/** All methods, configured ones first (stable PAYMENT_METHODS order within each group). */
export function availableMethods(): PaymentMethod[] {
  const configured: PaymentMethod[] = [];
  const rest: PaymentMethod[] = [];
  for (const method of PAYMENT_METHODS) {
    if (getAdapter(method)?.isConfigured()) configured.push(method);
    else rest.push(method);
  }
  return [...configured, ...rest];
}

/** DB row → shared `PaymentRow` (credits numeric-string → number for display). */
function toPaymentRow(row: t.Payment): PaymentRow {
  return {
    id: row.id,
    kind: row.kind,
    method: row.method,
    amountVnd: Number(row.amountVnd),
    credits: toNumber(row.credits),
    status: row.status,
    planId: row.planId,
    code: row.code,
    createdAt: row.createdAt.toISOString(),
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
  };
}

/** DB row → adapter-facing `PaymentRecord`. */
function toRecord(row: t.Payment): PaymentRecord {
  return {
    id: row.id,
    userId: row.userId,
    kind: row.kind,
    method: row.method,
    amountVnd: Number(row.amountVnd),
    credits: toNumber(row.credits),
    status: row.status,
    planId: row.planId,
    code: row.code,
    createdAt: row.createdAt,
    returnUrl: "",
  };
}

/**
 * Build the CheckoutResult for an existing payment WITHOUT persisting anything:
 *  - adapter not configured (or unknown) → MOCK: redirect to `/pay/mock/<id>`
 *  - adapter configured → `adapter.createCheckout(...)` (VNPay URL / MoMo link /
 *    PayOS checkout / Sepay VietQR), errors become `{kind:"error"}` in Vietnamese.
 */
export async function buildCheckout(
  record: PaymentRecord,
  opts: { ip?: string; returnUrl?: string } = {},
): Promise<CheckoutResult> {
  const returnUrl = opts.returnUrl || `${getAppUrl()}/pay/${record.id}`;
  const adapter = getAdapter(record.method);
  if (!adapter || !adapter.isConfigured()) {
    return { kind: "redirect", url: `${getAppUrl()}/pay/mock/${record.id}` };
  }
  try {
    return await adapter.createCheckout({ payment: { ...record, returnUrl }, returnUrl, ipAddr: opts.ip });
  } catch (err) {
    return { kind: "error", message: `Không tạo được thanh toán: ${(err as Error).message}` };
  }
}

/**
 * Create a pending payment row and produce its checkout.
 * `credits` is stored as numeric(18,6) via `creditsToDbString`.
 */
export async function createPayment(opts: {
  userId: string;
  kind: PaymentKind;
  method: PaymentMethod;
  amountVnd: number;
  credits: number;
  planId?: string | null;
  ip?: string;
  returnUrl?: string;
}): Promise<{ row: PaymentRow; checkout: CheckoutResult }> {
  const amountVnd = Math.round(opts.amountVnd);
  const credits = opts.credits;
  if (!Number.isSafeInteger(amountVnd) || amountVnd <= 0) throw new Error("Số tiền thanh toán không hợp lệ.");
  if (!Number.isFinite(credits) || credits < 0) throw new Error("Số credit không hợp lệ.");

  const [inserted] = await db
    .insert(t.payments)
    .values({
      userId: opts.userId,
      kind: opts.kind,
      method: opts.method,
      amountVnd,
      credits: creditsToDbString(credits),
      status: "pending",
      planId: opts.planId ?? null,
      code: newPaymentCode(),
      providerRef: null,
      raw: {},
    })
    .returning();
  if (!inserted) throw new Error("Không tạo được giao dịch thanh toán.");

  const record = toRecord(inserted);
  const checkout = await buildCheckout(record, { ip: opts.ip, returnUrl: opts.returnUrl });
  return { row: toPaymentRow(inserted), checkout };
}

/**
 * IDEMPOTENT settle: atomically flip `pending → paid` and grant credits.
 *
 * The UPDATE carries `WHERE status='pending'` — concurrent webhook retries race
 * here and exactly ONE caller gets the row back, so `grantTopup` /
 * `settlePlanPurchase` run at most once per payment. Returns the settled row,
 * or null when the payment was already settled / not found / not pending.
 */
export async function settlePayment(
  paymentId: string,
  opts: { providerRef?: string; raw?: unknown } = {},
): Promise<PaymentRow | null> {
  const id = String(paymentId ?? "").trim();
  if (!UUID_RE.test(id)) return null;

  const patch: Partial<t.NewPayment> = { status: "paid", paidAt: new Date(), creditedAt: new Date() };
  if (opts.providerRef) patch.providerRef = String(opts.providerRef).slice(0, 200);
  if (opts.raw !== undefined) patch.raw = (opts.raw as Record<string, unknown> | null) ?? null;

  const settledRow = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(t.payments)
      .set(patch)
      .where(and(eq(t.payments.id, id), eq(t.payments.status, "pending")))
      .returning();
    if (!row) return null;

    // This caller won the atomic pending→paid transition inside the transaction: grant credits once.
    const credits = toNumber(row.credits);
    if (row.kind === "topup") {
      await grantTopup(row.userId, credits, `Nạp credit — mã ${row.code}`, paymentId, tx);
    } else if (row.kind === "plan" && row.planId) {
      // settlePlanPurchase re-resolves via planOf(); unknown ids fall back to free there.
      await settlePlanPurchase(row.userId, row.planId as PlanId, credits, paymentId, tx);
    }
    return row;
  });

  return settledRow ? toPaymentRow(settledRow) : null;
}

/** Mark a pending payment failed (atomic pending→failed). Returns the row or null. */
export async function markPaymentFailed(paymentId: string): Promise<PaymentRow | null> {
  const id = String(paymentId ?? "").trim();
  if (!UUID_RE.test(id)) return null;
  const [row] = await db
    .update(t.payments)
    .set({ status: "failed" })
    .where(and(eq(t.payments.id, id), eq(t.payments.status, "pending")))
    .returning();
  return row ? toPaymentRow(row) : null;
}

/** The user's payments, newest first (consumed by the UI dashboard). */
export async function listUserPayments(userId: string): Promise<PaymentRow[]> {
  const rows = await db
    .select()
    .from(t.payments)
    .where(eq(t.payments.userId, userId))
    .orderBy(desc(t.payments.createdAt));
  return rows.map(toPaymentRow);
}

/** Payment by UUID (null when malformed/missing). */
export async function getPaymentById(id: string): Promise<PaymentRow | null> {
  const row = await fetchPayment(id);
  return row ? toPaymentRow(row) : null;
}

/** Payment by UUID as the full adapter-facing record (includes userId). */
export async function getPaymentRecordById(id: string): Promise<PaymentRecord | null> {
  const row = await fetchPayment(id);
  return row ? toRecord(row) : null;
}

/** Payment by UUID with `userId` exposed (route handlers use this for ownership checks). */
export async function getPaymentWithUser(id: string): Promise<(PaymentRow & { userId: string }) | null> {
  const row = await fetchPayment(id);
  return row ? { ...toPaymentRow(row), userId: row.userId } : null;
}

/** Payment by its human-readable transfer code (e.g. `ABP7K2Q9M4XZ`, case-insensitive input). */
export async function getPaymentByCode(code: string): Promise<PaymentRow | null> {
  const c = String(code ?? "").trim().toUpperCase();
  if (!c) return null;
  const [row] = await db.select().from(t.payments).where(eq(t.payments.code, c)).limit(1);
  return row ? toPaymentRow(row) : null;
}

/** Oldest pending payment for `method` with the exact amount (Sepay/PayOS amount-match fallback). */
export async function findPendingPaymentByAmount(method: PaymentMethod, amountVnd: number): Promise<PaymentRow | null> {
  const amount = Math.round(Number(amountVnd));
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const rows = await db
    .select()
    .from(t.payments)
    .where(
      and(
        eq(t.payments.method, method),
        eq(t.payments.amountVnd, amount),
        eq(t.payments.status, "pending"),
      ),
    )
    .orderBy(t.payments.createdAt)
    .limit(1);
  return rows[0] ? toPaymentRow(rows[0]) : null;
}

async function fetchPayment(id: string): Promise<t.Payment | null> {
  const v = String(id ?? "").trim();
  if (!UUID_RE.test(v)) return null;
  const [row] = await db.select().from(t.payments).where(eq(t.payments.id, v)).limit(1);
  return row ?? null;
}

/** Whether a paid payment for `method` already recorded `providerRef` (replay defense). */
export async function hasPaidProviderRef(method: PaymentMethod, providerRef: string): Promise<boolean> {
  const ref = String(providerRef ?? "").trim();
  if (!ref) return false;
  const [row] = await db
    .select({ id: t.payments.id })
    .from(t.payments)
    .where(
      and(
        eq(t.payments.method, method),
        eq(t.payments.status, "paid"),
        eq(t.payments.providerRef, ref.slice(0, 200)),
      ),
    )
    .limit(1);
  return Boolean(row);
}