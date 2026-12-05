/**
 * MoMo Payment API v2.
 *
 * Docs (v2.1.1 Create Order): https://developers.momo.vn/v3/vi/docs/payment/api/wallet/onetime
 * One HTTP call covers both user-facing apps (qr / ATM / credit-card) and wallet checkouts:
 * the returned `payUrl` opens whichever flow the customer picks on MoMo's page.
 *
 * Signature (HMAC-SHA256, hex) is computed over a FIXED parameter order:
 *   accessKey&amount&extraData&ipnUrl&orderId&orderInfo&partnerCode
 *   &redirectUrl&requestId&requestType
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { toAsciiClean } from "@/payments/ascii";
import { payEnv } from "@/payments/config";
import type { CheckoutResult } from "@/lib/types";
import type { PaymentAdapter } from "@/payments/types";

export const MOMO_REQUEST_TYPE = "captureWallet";

export type MomoCreateParams = {
  partnerCode: string;
  accessKey: string;
  amount: number;
  extraData: string;
  ipnUrl: string;
  orderId: string;
  orderInfo: string;
  redirectUrl: string;
  requestId: string;
  requestType: string;
};

/** Field order mandated by MoMo for the create/refund signature. */
export const MOMO_CREATE_SIGN_ORDER = [
  "accessKey",
  "amount",
  "extraData",
  "ipnUrl",
  "orderId",
  "orderInfo",
  "partnerCode",
  "redirectUrl",
  "requestId",
  "requestType",
] as const;

/** Raw string that is HMAC-SHA256'd for Create: `accessKey=..&amount=..&...&requestType=..`. */
export function momoCreateSignString(p: MomoCreateParams): string {
  return MOMO_CREATE_SIGN_ORDER.map((k) => `${k}=${p[k]}`).join("&");
}

/** Hex HMAC-SHA256 Create signature. */
export function momoCreateSignature(p: MomoCreateParams, secretKey: string): string {
  return createHmac("sha256", secretKey).update(momoCreateSignString(p), "utf8").digest("hex");
}

/** Field order of the MoMo **IPN** signature. */
export const MOMO_IPN_SIGN_ORDER = [
  "accessKey",
  "amount",
  "extraData",
  "message",
  "orderId",
  "orderInfo",
  "orderType",
  "partnerCode",
  "payType",
  "requestId",
  "responseTime",
  "resultCode",
  "transId",
] as const;

export type MomoIpnPayload = {
  partnerCode: string;
  orderId: string;
  requestId: string;
  amount: number | string;
  resultCode: number | string;
  message?: string;
  orderInfo?: string;
  orderType?: string;
  payType?: string;
  transId?: number | string | null;
  responseTime?: number | string | null;
  extraData?: string;
  signature?: string;
  localMessage?: string;
  [k: string]: unknown;
};

/** Raw string that is HMAC-SHA256'd for an IPN. `null`/`undefined` fields become empty strings. */
export function momoIpnSignString(p: MomoIpnPayload & { accessKey: string }): string {
  return MOMO_IPN_SIGN_ORDER.map((k) => {
    const v = k === "accessKey" ? p.accessKey : p[k];
    return `${k}=${v === null || v === undefined ? "" : String(v)}`;
  }).join("&");
}

export function momoIpnSignature(p: MomoIpnPayload & { accessKey: string }, secretKey: string): string {
  return createHmac("sha256", secretKey).update(momoIpnSignString(p), "utf8").digest("hex");
}

const HEX_RE = /^[0-9a-f]+$/;

/** Constant-time hex comparison (case-insensitive). */
export function hexEqual(a: string, b: string): boolean {
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (na.length === 0 || na.length % 2 !== 0 || !HEX_RE.test(na) || !HEX_RE.test(nb)) {
    return false;
  }
  const ba = Buffer.from(na, "hex");
  const bb = Buffer.from(nb, "hex");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** Verify an IPN body against `MOMO_SECRET_KEY` + `MOMO_ACCESS_KEY`. */
export function verifyMomoIpn(
  body: unknown,
  cfg: { accessKey: string; secretKey: string },
): { ok: true; data: MomoIpnPayload } | { ok: false; reason: "bad_body" | "missing_signature" | "bad_signature" | "not_configured" } {
  if (!cfg.accessKey || !cfg.secretKey) return { ok: false, reason: "not_configured" };
  if (!body || typeof body !== "object") return { ok: false, reason: "bad_body" };
  const data = body as MomoIpnPayload;
  if (typeof data.signature !== "string" || !data.signature.trim()) {
    return { ok: false, reason: "missing_signature" };
  }
  const expected = momoIpnSignature({ ...data, accessKey: cfg.accessKey }, cfg.secretKey);
  if (!hexEqual(expected, data.signature)) return { ok: false, reason: "bad_signature" };
  return { ok: true, data };
}

/** MoMo `orderInfo` must be ASCII and ≤ 255 chars (it is also echoed back in the IPN and signed). */
export function momoOrderInfo(code: string): string {
  const s = toAsciiClean(`Thanh toan APIBot ${code}`, 255);
  return s || `APIBot ${code}`;
}

export type MomoApiResponse = {
  partnerCode?: string;
  orderId?: string;
  requestId?: string;
  amount?: number;
  responseTime?: number;
  message?: string;
  resultCode?: number;
  payUrl?: string;
  deeplink?: string;
  qrCodeUrl?: string;
  applink?: string;
  [k: string]: unknown;
};

/** Build the JSON body (server-to-server) for POST `${apiEndpoint}/create`. */
export function buildMomoCreateBody(input: {
  partnerCode: string;
  accessKey: string;
  secretKey: string;
  requestId: string;
  orderId: string;
  amountVnd: number;
  orderInfo: string;
  redirectUrl: string;
  ipnUrl: string;
}): Record<string, string | number | boolean> {
  const params: MomoCreateParams = {
    partnerCode: input.partnerCode,
    accessKey: input.accessKey,
    amount: Math.round(input.amountVnd),
    extraData: "",
    ipnUrl: input.ipnUrl,
    orderId: input.orderId,
    orderInfo: input.orderInfo,
    redirectUrl: input.redirectUrl,
    requestId: input.requestId,
    requestType: MOMO_REQUEST_TYPE,
  };
  return {
    partnerCode: input.partnerCode,
    partnerName: "APIBot",
    storeId: "APIBot",
    requestId: input.requestId,
    amount: params.amount,
    orderId: input.orderId,
    orderInfo: input.orderInfo,
    redirectUrl: input.redirectUrl,
    ipnUrl: input.ipnUrl,
    lang: "vi",
    requestType: MOMO_REQUEST_TYPE,
    autoCapture: true,
    extraData: "",
    orderGroupId: "",
    signature: momoCreateSignature(params, input.secretKey),
  };
}

/** Pick the best link out of a MoMo create response (payUrl → deeplink → qrCodeUrl). */
export function momoCheckoutUrl(res: MomoApiResponse): string | null {
  for (const key of ["payUrl", "deeplink", "applink"] as const) {
    const v = res[key];
    if (typeof v === "string" && /^https?:\/\//i.test(v)) return v;
  }
  return null;
}

/** MoMo payment status: success ⇔ `resultCode === 0`. Accepts number or numeric string. */
export function isMomoSuccess(resultCode: unknown): boolean {
  return Number(resultCode) === 0;
}

const CREATE_TIMEOUT_MS = 15_000;

export const momoAdapter: PaymentAdapter = {
  id: "momo",
  isConfigured() {
    const e = payEnv().momo;
    return Boolean(e.partnerCode && e.accessKey && e.secretKey && e.url);
  },
  async createCheckout({ payment, returnUrl }): Promise<CheckoutResult> {
    const e = payEnv().momo;
    if (!e.partnerCode || !e.accessKey || !e.secretKey) {
      return { kind: "error", message: "Cổng MoMo chưa được cấu hình." };
    }
    const requestId = `${payment.code}-${Date.now()}`;
    const body = buildMomoCreateBody({
      partnerCode: e.partnerCode,
      accessKey: e.accessKey,
      secretKey: e.secretKey,
      requestId,
      // MoMo requires ≤ 50 chars for orderId; UUIDs fit.
      orderId: payment.id.slice(0, 50),
      amountVnd: payment.amountVnd,
      orderInfo: momoOrderInfo(payment.code),
      redirectUrl: returnUrl,
      ipnUrl: e.ipnUrl,
    });
    try {
      const res = await fetch(e.url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
      });
      const text = await res.text();
      let json: MomoApiResponse;
      try {
        json = JSON.parse(text) as MomoApiResponse;
      } catch {
        return { kind: "error", message: `MoMo trả về dữ liệu không hợp lệ (HTTP ${res.status}).` };
      }
      if (!isMomoSuccess(json.resultCode)) {
        return { kind: "error", message: `MoMo từ chối tạo giao dịch: ${json.message ?? "không rõ lý do"}.` };
      }
      const url = momoCheckoutUrl(json);
      if (!url) {
        const qr = typeof json.qrCodeUrl === "string" ? json.qrCodeUrl : "";
        if (/^https?:\/\//i.test(qr)) return { kind: "redirect", url: qr };
        return { kind: "error", message: "MoMo không trả về link thanh toán." };
      }
      return { kind: "redirect", url };
    } catch (err) {
      const msg = (err as Error).name === "TimeoutError" ? "hết thời gian chờ" : (err as Error).message;
      return { kind: "error", message: `Không kết nối được MoMo (${msg}). Vui lòng thử lại.` };
    }
  },
};
