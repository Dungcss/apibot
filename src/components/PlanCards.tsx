"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Check, Loader2 } from "lucide-react";
import type { CheckoutResult, PaymentMethod } from "@/lib/types";
import { PLAN_LIST, type Plan } from "@/lib/plans";
import { formatCredits, formatNumber, formatVnd } from "@/lib/format";
import { MethodPicker } from "./MethodPicker";
import { CheckoutResultView } from "./CheckoutResultView";

/**
 * Thẻ mua gói (pro / business / enterprise) → POST /api/payments/plan.
 * Gói hiện tại của người dùng được đánh dấu và vô hiệu hóa nút mua.
 */
export function PlanCards({ currentPlan }: { currentPlan?: string | null }) {
  const router = useRouter();
  const [method, setMethod] = useState<PaymentMethod>("vnpay");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<CheckoutResult | null>(null);

  const paidPlans: Plan[] = PLAN_LIST.filter((p) => p.priceVnd > 0);

  async function buy(planId: string) {
    setErr(null);
    setResult(null);
    setBusyId(planId);
    try {
      const res = await fetch("/api/payments/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId, method }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setErr(data?.error?.message ?? `Lỗi ${res.status}: không tạo được đơn thanh toán`);
        return;
      }
      if (data && typeof data === "object" && "kind" in data) {
        setResult(data as CheckoutResult);
        if ((data as CheckoutResult).kind === "redirect" || (data as CheckoutResult).kind === "qr") {
          router.refresh();
        }
      } else {
        setResult({ kind: "error", message: "Phản hồi từ máy chủ không đúng định dạng. Thử lại sau." });
      }
    } catch {
      setErr("Không thể kết nối máy chủ. Kiểm tra mạng rồi thử lại.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      {err ? (
        <div className="flex items-start gap-2 rounded-[5px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-3 text-sm text-[#c98a88]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{err}</span>
        </div>
      ) : null}

      <div>
        <span className="label">Phương thức thanh toán</span>
        <MethodPicker value={method} onChange={setMethod} disabled={busyId !== null} />
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        {paidPlans.map((p) => {
          const isCurrent = p.id === currentPlan;
          const busy = busyId === p.id;
          return (
            <div
              key={p.id}
              className={`flex flex-col rounded-[6px] border bg-[#161616] p-5 ${
                p.highlight ? "border-[#fafafa]/50" : "border-[#2e2e2e]"
              } ${isCurrent ? "opacity-90" : ""}`}
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-lg font-semibold text-[#fafafa]">{p.name}</h3>
                {p.highlight ? (
                  <span className="badge border border-[#c9b28a]/40 bg-[#c9b28a]/10 text-[#c9b28a]">
                    Khuyên dùng
                  </span>
                ) : null}
              </div>
              <div className="mt-2 font-mono tabular-nums">
                <span className="text-2xl font-semibold tracking-tight text-[#fafafa]">{formatVnd(p.priceVnd)}</span>
                <span className="text-xs text-[#878787]"> / chu kỳ</span>
              </div>
              <ul className="mt-4 flex-1 space-y-2 border-t border-[#2e2e2e] pt-4 text-sm text-[#aeaeae]">
                {p.features.map((f) => (
                  <li key={f} className="flex items-start gap-2">
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#8fbb9a]" />
                    <span>{f}</span>
                  </li>
                ))}
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#8fbb9a]" />
                  <span className="tabular-nums">
                    {formatCredits(p.includedCredits)} credits mỗi chu kỳ ·{" "}
                    {p.rpm === 0 ? "không giới hạn" : `${formatNumber(p.rpm)} req/phút`} ·{" "}
                    {p.tpd === 0 ? "không giới hạn" : `${formatNumber(p.tpd)} tokens/ngày`}
                  </span>
                </li>
              </ul>
              <button
                type="button"
                className={`btn mt-5 w-full ${p.highlight ? "btn-primary" : "btn-secondary"}`}
                disabled={isCurrent || busy}
                onClick={() => buy(p.id)}
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {isCurrent ? "Gói hiện tại" : "Nâng cấp — " + formatVnd(p.priceVnd)}
              </button>
            </div>
          );
        })}
      </div>

      <CheckoutResultView result={result} />
    </div>
  );
}