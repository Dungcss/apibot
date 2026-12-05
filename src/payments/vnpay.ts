/**
 * VNPay 2.1.0 — pay URL builder + IPN / return signature verification.
 * Docs: https://sandbox.vnpayment.vn/apis/docs/thanh-toan-pay/pay.html#tao-url-tt
 *
 * Signature rules:
 *  - Sign string = sorted params (by ASCII key order) as `k=v`, joined with `&`,
 *    where each key AND value is RFC3986-encoded with SPACE AS `+` (`encodeVnpay`).
 *  - The query string is the sorted, `encodeURIComponent`-encoded params + `vnp_SecureHash`.
 *  - HMAC-SHA512 with `VNPAY_HASH_SECRET`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { toAsciiClean } from "@/payments/ascii";
import { payEnv } from "@/payments/config";
import type { CheckoutResult } from "@/lib/types";
import type { PaymentAdapter } from "@/payments/types";

export const VNPAY_VERSION = "2.1.0";
/** pay URL expires after this many minutes (vnp_ExpireDate). */
export const VNPAY_EXPIRE_MINUTES = 15;
/** Fixed GMT+7 offset (Vietnam has no DST). */
export const VNPAY_TZ_OFFSET_MS = 7 * 60 * 60 * 1000;

export type VnpayAmountInput = number;
export type VnpayParams = Record<string, string>;

/** VNPay amount: VND × 100, as an integer string (10.000đ → "1000000"). */
export function vnpayAmount(amountVnd: number): string {
  if (!Number.isFinite(amountVnd) || amountVnd <= 0) throw new Error("Số tiền VNPay không hợp lệ");
  const cents = Math.round(amountVnd * 100);
  if (!Number.isSafeInteger(cents)) throw new Error("Số tiền VNPay quá lớn");
  return String(cents);
}

/** VNPay timestamp `yyyyMMddHHmmss` in GMT+7. */
export function vnpayDate(d: Date = new Date()): string {
  const t = new Date(d.getTime() + VNPAY_TZ_OFFSET_MS);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    p(t.getUTCFullYear(), 4) +
    p(t.getUTCMonth() + 1) +
    p(t.getUTCDate()) +
    p(t.getUTCHours()) +
    p(t.getUTCMinutes()) +
    p(t.getUTCSeconds())
  );
}

/** RFC3986 percent-encoding as VNPay expects for signing/query: only A-Z a-z 0-9 - _ . ~ stay literal, space → `+`. */
export function encodeVnpay(v: string): string {
  return encodeURIComponent(v)
    .replace(/%20/g, "+")
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Keys sorted ascending by code unit (VNPay order). */
export function sortKeys(params: VnpayParams): string[] {
  return Object.keys(params).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Sign data: `a=1&b=2` over sorted keys, values encoded with `encodeVnpay`. */
export function vnpaySignData(params: VnpayParams): string {
  return sortKeys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== "")
    .map((k) => `${encodeVnpay(k)}=${encodeVnpay(String(params[k]))}`)
    .join("&");
}

/** HMAC-SHA512 hex signature over `vnpaySignData(params)`. */
export function vnpaySign(params: VnpayParams, secret: string): string {
  return createHmac("sha512", secret).update(vnpaySignData(params), "utf8").digest("hex");
}

/** Query string (sorted, `encodeURIComponent`) with the lowercase `vnp_SecureHash` appended. */
export function vnpayQuery(params: VnpayParams, secureHash: string): string {
  const qs = sortKeys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== "")
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join("&");
  return `${qs}&vnp_SecureHash=${secureHash}`;
}

/** Case-insensitive constant-time hex comparison. */
export function timingSafeHexEqual(expected: string, given: string): boolean {
  const a = Buffer.from(expected.toLowerCase(), "hex");
  const b = Buffer.from(given.trim().toLowerCase(), "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type VnpayVerifyResult =
  | { ok: true; data: Record<string, string> }
  | { ok: false; reason: "missing_signature" | "bad_signature" | "not_configured" };

/** Parameters sent by VNPay that are not part of the signature. */
export const VNPAY_NON_SIGNED = ["vnp_SecureHash", "vnp_SecureHashType"] as const;

/**
 * Verify a VNPay callback (IPN or browser return): take every `vnp_*` param except
 * `vnp_SecureHash`/`vnp_SecureHashType`, recompute HMAC-SHA512 and compare in constant time.
 * Callbacks are never trusted for anything else — amount/payment are re-checked against the DB.
 */
export function verifyVnpay(params: VnpayParams, secret: string | undefined): VnpayVerifyResult {
  if (!secret) return { ok: false, reason: "not_configured" };
  const given = params["vnp_SecureHash"];
  if (!given) return { ok: false, reason: "missing_signature" };
  const signed: VnpayParams = {};
  for (const [k, v] of Object.entries(params)) {
    if ((VNPAY_NON_SIGNED as readonly string[]).includes(k)) continue;
    if (typeof v !== "string" || v === "") continue;
    signed[k] = v;
  }
  const expected = vnpaySign(signed, secret);
  if (timingSafeHexEqual(expected, given)) return { ok: true, data: signed };
  return { ok: false, reason: "bad_signature" };
}

/** `vnp_OrderInfo` must be ASCII (no diacritics) and short. */
export function vnpayOrderInfo(code: string): string {
  const info = toAsciiClean(`Thanh toan APIBot ma ${code}`, 255);
  return info || `APIBot ${code}`;
}

export type VnpayCreateInput = {
  tmnCode: string;
  hashSecret: string;
  url: string;
  returnUrl: string;
  txnRef: string;
  amountVnd: number;
  orderInfo: string;
  ipAddr: string;
  now?: Date;
};

/** Build the signed pay URL for a fresh transaction. */
export function buildVnpayUrl(input: VnpayCreateInput): string {
  const now = input.now ?? new Date();
  const expires = new Date(now.getTime() + VNPAY_EXPIRE_MINUTES * 60 * 1000);
  const params: VnpayParams = {
    vnp_Version: VNPAY_VERSION,
    vnp_Command: "pay",
    vnp_TmnCode: input.tmnCode,
    vnp_Amount: vnpayAmount(input.amountVnd),
    vnp_CurrCode: "VND",
    vnp_TxnRef: input.txnRef,
    vnp_OrderInfo: input.orderInfo,
    vnp_OrderType: "other",
    vnp_Locale: "vn",
    vnp_ReturnUrl: input.returnUrl,
    vnp_IpAddr: input.ipAddr,
    vnp_CreateDate: vnpayDate(now),
    vnp_ExpireDate: vnpayDate(expires),
  };
  const signedKeys = Object.keys(params);
  const secureHash = vnpaySign(params, input.hashSecret);
  // Only the signed fields go in the query (no vnp_SecureHashType in 2.1.0).
  const query: VnpayParams = {};
  for (const k of signedKeys) query[k] = params[k];
  return `${input.url}?${vnpayQuery(query, secureHash)}`;
}

/** Client IP as VNPay wants it (first hop of `x-forwarded-for`), IPv4-mapped IPv6 normalised. */
export function clientIpFrom(headers: Headers): string {
  const fwd = headers.get("x-forwarded-for");
  let ip = (fwd ? fwd.split(",")[0] : headers.get("x-real-ip")) ?? "";
  ip = ip.trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") ip = "127.0.0.1";
  if (!ip) ip = "127.0.0.1";
  // vnp_IpAddr is capped at 45 chars (IPv6) — clients can send garbage.
  return ip.slice(0, 45);
}

export const vnpayAdapter: PaymentAdapter = {
  id: "vnpay",
  isConfigured() {
    const e = payEnv().vnpay;
    return Boolean(e.tmnCode && e.hashSecret && e.url);
  },
  async createCheckout({ payment, returnUrl, ipAddr }): Promise<CheckoutResult> {
    const e = payEnv().vnpay;
    if (!e.tmnCode || !e.hashSecret) {
      return { kind: "error", message: "Cổng VNPay chưa được cấu hình." };
    }
    try {
      const url = buildVnpayUrl({
        tmnCode: e.tmnCode,
        hashSecret: e.hashSecret,
        url: e.url,
        returnUrl: e.returnUrl || returnUrl,
        txnRef: payment.id,
        amountVnd: payment.amountVnd,
        orderInfo: vnpayOrderInfo(payment.code),
        ipAddr: ipAddr || "127.0.0.1",
      });
      return { kind: "redirect", url };
    } catch (err) {
      return { kind: "error", message: `Không tạo được thanh toán VNPay: ${(err as Error).message}` };
    }
  },
};
