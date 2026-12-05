/**
 * Provider configuration — server only.
 *
 * Provider keys are read from `process.env` here and nowhere else. Adapters are
 * imported by route handlers only, so these values never reach the browser.
 */
import { isPaymentMethod, REQUIRED_ENV, type PaymentRecord } from "@/payments/types";
import type { PaymentMethod } from "@/lib/types";

export type PayEnv = {
  appUrl: string;
  vnpay: {
    tmnCode: string;
    hashSecret: string;
    url: string;
    /** vnp_ReturnUrl can be set explicitly; otherwise `${appUrl}/api/payments/vnpay/return`. */
    returnUrl: string;
  };
  momo: {
    partnerCode: string;
    accessKey: string;
    secretKey: string;
    /** Create-order endpoint (v2.1.1: `{apiEndpoint}/create`). */
    url: string;
    /** Callback endpoint registered in MoMo backoffice (IPN). */
    ipnUrl: string;
    /** `apiEndpoint` adapter contract (v2.1.1 legacy Create Order). */
    apiEndpoint: string;
  };
  payos: {
    clientId: string;
    apiKey: string;
    checksumKey: string;
    url: string;
    returnUrl: string;
    cancelUrl: string;
  };
  sepay: {
    /** `Authorization: Apikey <secret>` set in Sepay backoffice (also accepted as `?secret=`). */
    webhookSecret: string;
    bankAccount: string;
    bankName: string;
    accountHolder: string;
    qrImgUrl: string;
  };
};

function str(name: string): string {
  return (process.env[name] ?? "").trim();
}

function baseUrl(): string {
  const raw = str("NEXT_PUBLIC_APP_URL") || str("APP_URL") || "http://localhost:3000";
  return raw.replace(/\/+$/, "");
}

export function getAppUrl(): string {
  return baseUrl();
}

/** PayOS prints the order code in the bank transfer description; must be a positive int32. */
export const PAYOS_MAX_ORDER_CODE = 2_147_483_647;

function hashOrderCode(orderId: string): number {
  // FNV-1a 32-bit, folded into [1, PAYOS_MAX_ORDER_CODE].
  let h = 0x811c9dc5;
  for (let i = 0; i < orderId.length; i++) {
    h ^= orderId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % PAYOS_MAX_ORDER_CODE) + 1;
}

/** Parse a numeric code (e.g. PayOS `orderCode`) back to a payment UUID. */
export function parsePaymentIdCode(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s);
  return uuid ? uuid[1].toLowerCase() : null;
}

/**
 * PayOS order code for a payment:
 *  - explicit override `payment.raw.payosOrderCode` (set before calling the API),
 *  - else the 15-char UUID prefix + 8 digits of an FNV-1a hash (total 23 digits, < 2^31),
 *  - else a plain numeric code such as `12345` is used as-is.
 */
export function payosOrderCode(payment: Pick<PaymentRecord, "id" | "code"> & { rawCode?: unknown }): number {
  const explicit = payment.rawCode;
  if (typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit > 0) return explicit;
  if (typeof explicit === "string" && /^\d{1,10}$/.test(explicit)) return Number(explicit);
  const id = payment.id;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    const digits = id.replace(/-/g, "").slice(0, 15).replace(/[a-f]/g, (c) => String(c.charCodeAt(0) - 87));
    const code = Number(`${digits}${String(hashOrderCode(id)).padStart(8, "0")}`);
    if (Number.isSafeInteger(code) && code <= PAYOS_MAX_ORDER_CODE) return code;
  }
  if (/^\d{1,10}$/.test(payment.code)) return Number(payment.code);
  return hashOrderCode(payment.code);
}

/**
 * Payment UUID for a PayOS webhook payload. PayOS echoes back `orderCode` and
 * `paymentLinkId`; we recover the UUID from them, falling back to the stored link id.
 */
export function payosWebhookPaymentId(data: {
  orderCode?: unknown;
  paymentLinkId?: unknown;
  reference?: unknown;
  description?: unknown;
  desc?: unknown;
}): string | null {
  return (
    parsePaymentIdCode(data.orderCode) ??
    parsePaymentIdCode(data.paymentLinkId) ??
    parsePaymentIdCode(data.reference) ??
    parsePaymentIdCode(data.description) ??
    parsePaymentIdCode(data.desc)
  );
}

/** Read provider configuration. Cheap — adapters call it per request. */
export function payEnv(): PayEnv {
  const appUrl = baseUrl();
  const momoApiEndpoint = (str("MOMO_API_ENDPOINT") || "https://test-payment.momo.vn/v2/gateway/api")
    .replace(/\/+$/, "")
    .replace(/\/create$/, "");
  return {
    appUrl,
    vnpay: {
      tmnCode: str("VNPAY_TMN_CODE"),
      hashSecret: str("VNPAY_HASH_SECRET"),
      url: str("VNPAY_URL") || "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html",
      returnUrl:
        str("VNPAY_RETURN_URL") ||
        (appUrl ? `${appUrl}/api/payments/vnpay/return` : ""),
    },
    momo: {
      partnerCode: str("MOMO_PARTNER_CODE"),
      accessKey: str("MOMO_ACCESS_KEY"),
      secretKey: str("MOMO_SECRET_KEY"),
      url: (str("MOMO_URL") || `${momoApiEndpoint}/create`).trim(),
      // v2.1.1: same endpoint receives the IPN POST (no separate ipnUrl parameter).
      ipnUrl: (str("MOMO_IPN_URL") || `${appUrl}/api/payments/momo/ipn`).replace(/\/+$/, ""),
      apiEndpoint: momoApiEndpoint,
    },
    payos: {
      clientId: str("PAYOS_CLIENT_ID"),
      apiKey: str("PAYOS_API_KEY"),
      checksumKey: str("PAYOS_CHECKSUM_KEY"),
      url: (str("PAYOS_URL") || "https://api.payos.vn/v2/payment-requests").replace(/\/+$/, ""),
      returnUrl: str("PAYOS_RETURN_URL") || (appUrl ? `${appUrl}/api/payments/payos/return` : ""),
      cancelUrl: str("PAYOS_CANCEL_URL") || (appUrl ? `${appUrl}/api/payments/payos/return?cancel=1` : ""),
    },
    sepay: {
      webhookSecret: str("SEPAY_WEBHOOK_SECRET"),
      bankAccount: str("SEPAY_BANK_ACCOUNT"),
      bankName: str("SEPAY_BANK_NAME"),
      accountHolder: str("SEPAY_ACCOUNT_HOLDER"),
      qrImgUrl: (str("SEPAY_QR_IMG_URL") || "https://qr.sepay.vn/img").replace(/\/+$/, ""),
    },
  };
}

/** Names of the env vars still missing for `method` (empty → ready). */
export function missingEnv(method: PaymentMethod): string[] {
  if (!isPaymentMethod(method)) return [];
  const e = payEnv();
  const values: Record<string, string> = {
    VNPAY_TMN_CODE: e.vnpay.tmnCode,
    VNPAY_HASH_SECRET: e.vnpay.hashSecret,
    MOMO_PARTNER_CODE: e.momo.partnerCode,
    MOMO_ACCESS_KEY: e.momo.accessKey,
    MOMO_SECRET_KEY: e.momo.secretKey,
    PAYOS_CLIENT_ID: e.payos.clientId,
    PAYOS_API_KEY: e.payos.apiKey,
    PAYOS_CHECKSUM_KEY: e.payos.checksumKey,
    SEPAY_BANK_ACCOUNT: e.sepay.bankAccount,
    SEPAY_BANK_NAME: e.sepay.bankName,
    SEPAY_ACCOUNT_HOLDER: e.sepay.accountHolder,
  };
  return REQUIRED_ENV[method].filter((key) => !values[key]);
}
