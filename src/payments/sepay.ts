/**
 * Sepay — automatic bank-transfer reconciliation.
 *
 * Sepay watches the merchant's bank account and POSTs every new transaction to
 * `SEPAY_WEBHOOK_URL` (configured in the Sepay dashboard) with
 * `Authorization: Apikey <SEPAY_WEBHOOK_SECRET>`. We match the transfer content
 * (`code` + `content`) against a pending payment code `ABPxxxxxxxx`.
 *
 * The customer scans the VietQR image rendered by `/pay/[id]`; when any transfer
 * containing the code arrives we settle it (short transfer → stays pending,
 * over-transfer → credits for the amount actually received).
 */
import { timingSafeEqual } from "node:crypto";
import { extractPaymentCodes } from "@/payments/codes";
import { payEnv } from "@/payments/config";
import type { CheckoutResult } from "@/lib/types";
import type { PaymentAdapter } from "@/payments/types";

export type SepayTransferType = "in" | "out";

/** Raw Sepay webhook body (https://sepay.vn/webhooks.html). */
export type SepayWebhookPayload = {
  id: number | string;
  gateway?: string | null;
  transactionDate?: string | null;
  accountNumber?: string | null;
  code?: string | null;
  content?: string | null;
  transferType: SepayTransferType | string;
  transferAmount: number | string;
  accumulated?: number | string | null;
  subAccount?: string | null;
  referenceCode?: string | null;
  description?: string | null;
  [k: string]: unknown;
};

/** Payment codes mentioned by a Sepay payload (checks both `code` and `content`). */
export function sepayCodes(payload: Pick<SepayWebhookPayload, "code" | "content">): string[] {
  const codes = [...extractPaymentCodes(payload.code ?? ""), ...extractPaymentCodes(payload.content ?? "")];
  return codes.filter((c, i) => codes.indexOf(c) === i);
}

/** True when Sepay reports an incoming transfer (`"in"`). `"IN"`/whitespace tolerated. */
export function isIncoming(payload: Pick<SepayWebhookPayload, "transferType">): boolean {
  return String(payload.transferType ?? "").trim().toLowerCase() === "in";
}

/** Integer VND amount from the payload (Sepay may send it as a string). */
export function sepayAmount(payload: Pick<SepayWebhookPayload, "transferAmount">): number {
  const n = typeof payload.transferAmount === "number" ? payload.transferAmount : Number(String(payload.transferAmount ?? "").replace(/[^\d.-]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/** Optional `?secret=` query param compared in constant time (alternative to the header). */
export function checkSepaySecret(provided: string | null | undefined, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** QR image URL for the VietQR code the customer scans. */
export function sepayQrImageUrl(input: {
  imgBase?: string;
  bank: string;
  account: string;
  amountVnd: number;
  content: string;
}): string {
  const base = (input.imgBase || "https://qr.sepay.vn/img").replace(/\/+$/, "");
  const q = new URLSearchParams({
    acc: input.account,
    bank: input.bank,
    amount: String(input.amountVnd),
    des: input.content,
  });
  return `${base}?${q.toString()}`;
}

export const sepayAdapter: PaymentAdapter = {
  id: "sepay",
  isConfigured() {
    const e = payEnv().sepay;
    return Boolean(e.bankAccount && e.bankName);
  },
  async createCheckout({ payment }): Promise<CheckoutResult> {
    const e = payEnv().sepay;
    if (!e.bankAccount || !e.bankName) {
      return { kind: "error", message: "Chuyển khoản ngân hàng chưa được cấu hình." };
    }
    return {
      kind: "qr",
      qrCodeUrl: sepayQrImageUrl({
        imgBase: e.qrImgUrl,
        bank: e.bankName,
        account: e.bankAccount,
        amountVnd: payment.amountVnd,
        content: payment.code,
      }),
      transfer: {
        bank: e.bankName,
        account: e.bankAccount,
        holder: e.accountHolder,
        amountVnd: payment.amountVnd,
        content: payment.code,
      },
    };
  },
};
