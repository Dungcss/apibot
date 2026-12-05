"use client";

import { useState } from "react";
import { AlertCircle, Loader2, Wallet } from "lucide-react";
import type { CheckoutResult, PaymentMethod } from "@/lib/types";
import { CREDIT_VND, TOPUP_MAX_VND, TOPUP_MIN_VND } from "@/lib/plans";
import { formatCredits, formatVnd } from "@/lib/format";
import { MethodPicker } from "./MethodPicker";
import { CheckoutResultView } from "./CheckoutResultView";

const PRESETS = [100_000, 200_000, 500_000, 1_000_000, 2_000_000, 5_000_000];

/**
 * Form nạp credits: preset + số tiền tự do (clamp TOPUP_MIN..TOPUP_MAX) →
 * POST /api/payments/topup → hiển thị CheckoutResult (redirect / QR / lỗi).
 */
export function TopupForm() {
  const [amountStr, setAmountStr] = useState("100000");
  const [method, setMethod] = useState<PaymentMethod>("vnpay");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<CheckoutResult | null>(null);

  const amountRaw = Number(amountStr.replace(/[^\d]/g, ""));
  const amount =
    Number.isFinite(amountRaw) && amountRaw > 0
      ? Math.min(Math.max(amountRaw, TOPUP_MIN_VND), TOPUP_MAX_VND)
      : 0;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setResult(null);
    if (!amount) {
      setErr(`Số tiền nạp phải từ ${formatVnd(TOPUP_MIN_VND)} đến ${formatVnd(TOPUP_MAX_VND)}.`);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/payments/topup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, amountVnd: amount }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setErr(data?.error?.message ?? `Lỗi ${res.status}: không tạo được đơn thanh toán`);
        return;
      }
      if (data && typeof data === "object" && "kind" in data) {
        setResult(data as CheckoutResult);
      } else {
        setResult({ kind: "error", message: "Phản hồi từ máy chủ không đúng định dạng. Thử lại sau." });
      }
    } catch {
      setErr("Không thể kết nối máy chủ. Kiểm tra mạng rồi thử lại.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="card space-y-4 p-5">
      <h2 className="flex items-center gap-2 text-lg font-semibold text-[#fafafa]">
        <Wallet className="h-5 w-5 text-[#aeaeae]" /> Nạp credits
      </h2>
      <p className="text-sm text-[#8f8f8f]">
        1 credit = {formatVnd(CREDIT_VND)}. Credits nạp thêm <strong className="text-[#fafafa]">không hết hạn</strong>.
        Mức cho phép: {formatVnd(TOPUP_MIN_VND)} – {formatVnd(TOPUP_MAX_VND)} mỗi lần.
      </p>

      {err ? (
        <div className="flex items-start gap-2 rounded-[5px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-3 text-sm text-[#c98a88]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{err}</span>
        </div>
      ) : null}

      <div>
        <span className="label">Số tiền nạp</span>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              className={`btn btn-sm font-mono tabular-nums ${amount === p ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setAmountStr(String(p))}
            >
              {formatVnd(p)}
            </button>
          ))}
          <input
            id="topup-custom-amount"
            className="input w-40 font-mono"
            inputMode="numeric"
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
            placeholder="Số tiền khác"
            aria-label="Số tiền nạp (VND)"
          />
        </div>
        {amount ? (
          <p className="mt-2 text-sm text-[#aeaeae] tabular-nums">
            Bạn sẽ nhận <strong className="text-[#fafafa]">{formatCredits(amount / CREDIT_VND)} credits</strong> cho{" "}
            <strong className="text-[#fafafa]">{formatVnd(amount)}</strong>
            {amountRaw < TOPUP_MIN_VND ? ` (đã nâng lên mức tối thiểu ${formatVnd(TOPUP_MIN_VND)})` : ""}
            {amountRaw > TOPUP_MAX_VND ? ` (đã hạ xuống mức tối đa ${formatVnd(TOPUP_MAX_VND)})` : ""}
          </p>
        ) : null}
      </div>

      <div>
        <span className="label">Phương thức thanh toán</span>
        <MethodPicker value={method} onChange={setMethod} disabled={busy} />
      </div>

      <button id="topup-submit-btn" type="submit" className="btn btn-primary w-full sm:w-auto" disabled={busy}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wallet className="h-4 w-4" />}
        Tạo đơn thanh toán
      </button>

      <CheckoutResultView result={result} />
    </form>
  );
}