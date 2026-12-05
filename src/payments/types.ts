/**
 * Payment adapter contract shared by VNPay / MoMo / PayOS / Sepay / mock.
 *
 * Adapters are stateless and only READ payment keys from `process.env` (never
 * from the DB, never in a client bundle). `index.ts` owns persistence.
 */
import type { CheckoutResult, PaymentKind, PaymentMethod } from "@/lib/types";

/** Payment status as stored in `payments.status`. */
export type PaymentStatus = "pending" | "paid" | "failed" | "expired";

/** The slice of the `payments` row every adapter needs (DB row → this record). */
export type PaymentRecord = {
  id: string;
  userId: string;
  kind: PaymentKind;
  method: PaymentMethod;
  /** Amount the customer must pay, in whole VND. */
  amountVnd: number;
  /** Credits granted on settlement. */
  credits: number;
  status: PaymentStatus;
  planId: string | null;
  /** Human-readable transfer code, e.g. `ABP7K2Q9M4XZ`. Unique. */
  code: string;
  createdAt: Date;
  /** Absolute URL on our domain the provider redirects the browser back to. */
  returnUrl: string;
};

export type CheckoutInput = {
  payment: PaymentRecord;
  /** Absolute URL the provider sends the browser to after payment (VNPay/MoMo/PayOS return URL). */
  returnUrl: string;
  /** Customer IP (VNPay requires vnp_IpAddr); route handlers pass `clientIpFrom(headers)`. */
  ipAddr?: string;
};

export type PaymentAdapter = {
  id: PaymentMethod;
  /** False → UI/`createPayment` must use the mock flow (`/pay/mock/<id>`). */
  isConfigured(): boolean;
  createCheckout(input: CheckoutInput): Promise<CheckoutResult>;
};

/** Env keys of each provider that must be present for a real (non-mock) checkout. */
export const REQUIRED_ENV: Record<PaymentMethod, string[]> = {
  vnpay: ["VNPAY_TMN_CODE", "VNPAY_HASH_SECRET"],
  momo: ["MOMO_PARTNER_CODE", "MOMO_ACCESS_KEY", "MOMO_SECRET_KEY"],
  payos: ["PAYOS_CLIENT_ID", "PAYOS_API_KEY", "PAYOS_CHECKSUM_KEY"],
  sepay: ["SEPAY_BANK_ACCOUNT", "SEPAY_BANK_NAME", "SEPAY_ACCOUNT_HOLDER"],
};

export const PAYMENT_METHODS: PaymentMethod[] = ["vnpay", "momo", "payos", "sepay"];

export function isPaymentMethod(v: unknown): v is PaymentMethod {
  return typeof v === "string" && (PAYMENT_METHODS as string[]).includes(v);
}

export function isPaymentStatus(v: unknown): v is PaymentStatus {
  return v === "pending" || v === "paid" || v === "failed" || v === "expired";
}

/** Human labels (Vietnamese) for badges / payment history. */
export const METHOD_LABEL: Record<PaymentMethod, string> = {
  vnpay: "VNPay",
  momo: "MoMo",
  payos: "PayOS (chuyển khoản / QR)",
  sepay: "Chuyển khoản ngân hàng (Sepay)",
};

export const STATUS_LABEL: Record<PaymentStatus, string> = {
  pending: "Chờ thanh toán",
  paid: "Đã thanh toán",
  failed: "Thất bại",
  expired: "Hết hạn",
};
