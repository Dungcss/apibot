/**
 * PayOS — payment link v2 (`POST https://api.payos.vn/v2/payment-requests`).
 *
 * Docs: https://payos.vn/docs/api/
 *  - Create: HMAC-SHA256(checksumKey, `amount=..&cancelUrl=..&description=..&orderCode=..&returnUrl=..`)
 *  - Webhook: `{code, desc, success, data, signature}` where signature is
 *    HMAC-SHA256(checksumKey, "k=v&..." over `data` sorted alphabetically, null/undefined → "").
 */
import { createHmac } from "node:crypto";
import { toAsciiClean } from "@/payments/ascii";
import { payEnv, payosOrderCode, payosWebhookPaymentId } from "@/payments/config";
import type { CheckoutResult } from "@/lib/types";
import type { PaymentAdapter } from "@/payments/types";
import { hexEqual } from "@/payments/momo";

/** Description is printed on the bank transfer and capped at 25 characters by PayOS. */
export const PAYOS_DESC_MAX = 25;

/** Signature fields, in the order PayOS defines them. */
export const PAYOS_CREATE_SIGN_ORDER = ["amount", "cancelUrl", "description", "orderCode", "returnUrl"] as const;

export type PayosCreateInput = {
  amount: number;
  cancelUrl: string;
  description: string;
  orderCode: number;
  returnUrl: string;
};

/** `amount=..&cancelUrl=..&description=..&orderCode=..&returnUrl=..` (values raw, not URL-encoded). */
export function payosCreateSignString(i: PayosCreateInput): string {
  return PAYOS_CREATE_SIGN_ORDER.map((k) => `${k}=${i[k]}`).join("&");
}

export function payosCreateSignature(i: PayosCreateInput, checksumKey: string): string {
  return createHmac("sha256", checksumKey).update(payosCreateSignString(i), "utf8").digest("hex");
}

/** Description: ASCII, no diacritics, ≤ 25 chars, and it must contain the payment code. */
export function payosDescription(code: string): string {
  const s = toAsciiClean(`APIBot ${code}`, PAYOS_DESC_MAX);
  if (s.includes(code)) return s;
  return code.slice(0, PAYOS_DESC_MAX);
}

export type PayosWebhookData = {
  orderCode: number | string;
  amount: number | string;
  description?: string | null;
  accountNumber?: string | null;
  reference?: string | null;
  transactionDateTime?: string | null;
  currency?: string | null;
  paymentLinkId?: string | null;
  code?: string | null;
  desc?: string | null;
  counterAccountBankId?: string | null;
  counterAccountBankName?: string | null;
  counterAccountName?: string | null;
  counterAccountNumber?: string | null;
  virtualAccountName?: string | null;
  virtualAccountNumber?: string | null;
  [k: string]: unknown;
};

export type PayosWebhookPayload = {
  code?: string | number;
  desc?: string;
  success?: boolean;
  data?: PayosWebhookData | null;
  signature?: string | null;
  [k: string]: unknown;
};

function scalarString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Sign string over *every* key of `data` except `signature`, sorted alphabetically. */
export function payosWebhookSignString(data: Record<string, unknown>): string {
  return Object.keys(data)
    .filter((k) => k !== "signature")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => `${k}=${scalarString(data[k])}`)
    .join("&");
}

export function payosWebhookSignature(data: Record<string, unknown>, checksumKey: string): string {
  return createHmac("sha256", checksumKey).update(payosWebhookSignString(data), "utf8").digest("hex");
}

export type PayosVerifyResult =
  | { ok: true; payload: PayosWebhookPayload; data: PayosWebhookData; signatureValid: boolean }
  | { ok: false; reason: "bad_body" | "bad_signature" | "not_configured" };

/**
 * Verify a PayOS webhook. The order code, amount and payment id must additionally be
 * matched against the DB by the caller; this only proves the payload is authentic.
 *
 * When `PAYOS_CHECKSUM_KEY` is configured the signature is mandatory and must match.
 * Without the key (local dev) we accept unsigned test payloads and report
 * `signatureValid: false` so the caller can refuse them in production.
 */
export function verifyPayosWebhook(body: unknown, checksumKey: string): PayosVerifyResult {
  if (!body || typeof body !== "object") return { ok: false, reason: "bad_body" };
  const payload = body as PayosWebhookPayload;
  const data = payload.data;
  if (!data || typeof data !== "object") return { ok: false, reason: "bad_body" };
  const sig = typeof payload.signature === "string" ? payload.signature : "";
  if (!checksumKey) {
    if (sig) return { ok: false, reason: "not_configured" };
    return { ok: true, payload, data, signatureValid: false };
  }
  if (!sig) return { ok: false, reason: "bad_signature" };
  const expected = payosWebhookSignature(data as unknown as Record<string, unknown>, checksumKey);
  if (!hexEqual(expected, sig)) {
    // PayOS signs `data` only; some old samples sign `data` + top-level code/desc/success.
    const withTop = payosWebhookSignature(
      { ...(data as unknown as Record<string, unknown>), code: payload.code, desc: payload.desc, success: payload.success },
      checksumKey,
    );
    if (!hexEqual(withTop, sig)) return { ok: false, reason: "bad_signature" };
  }
  return { ok: true, payload, data, signatureValid: true };
}

/** PayOS success ⇔ webhook `code === "00"`, `success === true`, `data.code === "00"` and `desc === "success"`. */
export function isPayosPaid(payload: PayosWebhookPayload): boolean {
  const top = String(payload.code ?? "");
  const inner = String(payload.data?.code ?? "");
  const desc = String(payload.data?.desc ?? payload.desc ?? "").toLowerCase();
  return top === "00" && payload.success === true && inner === "00" && desc === "success";
}

/** Payment id carried by a PayOS webhook. */
export function payosPaymentId(data: PayosWebhookData): string | null {
  return payosWebhookPaymentId(data);
}

export type PayosCreateResponse = {
  code?: string;
  desc?: string;
  data?: {
    bin?: string;
    accountNumber?: string;
    accountName?: string;
    amount?: number;
    description?: string;
    orderCode?: number;
    currency?: string;
    paymentLinkId?: string;
    status?: string;
    checkoutUrl?: string;
    qrCode?: string;
  } | null;
  signature?: string;
};

const CREATE_TIMEOUT_MS = 15_000;

export const payosAdapter: PaymentAdapter = {
  id: "payos",
  isConfigured() {
    const e = payEnv().payos;
    return Boolean(e.clientId && e.apiKey && e.checksumKey && e.url);
  },
  async createCheckout({ payment, returnUrl }): Promise<CheckoutResult> {
    const e = payEnv().payos;
    if (!e.clientId || !e.apiKey || !e.checksumKey) {
      return { kind: "error", message: "Cổng PayOS chưa được cấu hình." };
    }
    const orderCode = payosOrderCode(payment);
    const sign: PayosCreateInput = {
      amount: Math.round(payment.amountVnd),
      cancelUrl: e.cancelUrl || returnUrl,
      description: payosDescription(payment.code),
      orderCode,
      returnUrl: e.returnUrl || returnUrl,
    };
    const body = {
      orderCode,
      amount: sign.amount,
      description: sign.description,
      items: [{ name: "APIBot credits", quantity: 1, price: sign.amount }],
      cancelUrl: sign.cancelUrl,
      returnUrl: sign.returnUrl,
      signature: payosCreateSignature(sign, e.checksumKey),
    };
    try {
      const res = await fetch(e.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-client-id": e.clientId,
          "x-api-key": e.apiKey,
        },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
      });
      const text = await res.text();
      let json: PayosCreateResponse;
      try {
        json = JSON.parse(text) as PayosCreateResponse;
      } catch {
        return { kind: "error", message: `PayOS trả về dữ liệu không hợp lệ (HTTP ${res.status}).` };
      }
      if (String(json.code ?? "") !== "00" || !json.data) {
        return { kind: "error", message: `PayOS từ chối tạo link: ${json.desc ?? "không rõ lý do"}.` };
      }
      if (json.data.checkoutUrl) return { kind: "redirect", url: json.data.checkoutUrl };
      if (json.data.qrCode) return { kind: "redirect", url: json.data.qrCode };
      return { kind: "error", message: "PayOS không trả về link thanh toán." };
    } catch (err) {
      const msg = (err as Error).name === "TimeoutError" ? "hết thời gian chờ" : (err as Error).message;
      return { kind: "error", message: `Không kết nối được PayOS (${msg}). Vui lòng thử lại.` };
    }
  },
};
