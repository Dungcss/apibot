import type { Metadata } from "next";
import { AlertCircle, Wallet } from "lucide-react";
import { requireUser } from "@/lib/auth";
import { getUsageSummary } from "@/lib/credits";
import { listUserPayments } from "@/payments/index";
import type { PaymentRow } from "@/lib/types";
import { planOf } from "@/lib/plans";
import { formatCredits, formatDate, formatVnd } from "@/lib/format";
import { KIND_LABEL, METHOD_LABEL } from "@/lib/ui";
import { PaymentBadge } from "@/components/StatusBadge";
import { StatCard } from "@/components/StatCard";
import { TopupForm } from "@/components/TopupForm";
import { PlanCards } from "@/components/PlanCards";

export const metadata: Metadata = { title: "Ví & Nạp credits — APIBot" };

export default async function BillingPage() {
  const user = await requireUser();
  const plan = planOf(user.plan);

  let balance = { creditBalance: 0, includedCredits: 0 };
  let dbError = false;
  try {
    const s = await getUsageSummary(user.id);
    balance = { creditBalance: s.creditBalance, includedCredits: s.includedCredits };
  } catch {
    dbError = true;
  }

  let payments: PaymentRow[] = [];
  try {
    payments = await listUserPayments(user.id);
  } catch {
    payments = [];
  }

  return (
    <>
      <header className="border-b border-[#2e2e2e] pb-5">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa]">
          <Wallet className="h-5 w-5 text-[#aeaeae]" /> Ví & Nạp credits
        </h1>
        <p className="mt-1 text-sm text-[#8f8f8f]">
          1 credit = {formatVnd(1000)}. Credits nạp thêm không hết hạn; credits theo gói hết hạn theo chu kỳ. Trừ theo thứ
          tự: gói trước, rồi số dư nạp.
        </p>
      </header>

      {dbError ? (
        <div role="alert" className="flex items-start gap-2 rounded-[5px] border border-[#cf9c80]/40 bg-[#cf9c80]/10 p-4 text-sm text-[#cf9c80]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div>
            <strong>Chưa đọc được số dư.</strong> DB có thể chưa được migrate — chạy script migrate rồi tải lại trang.
          </div>
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="Số dư credits (nạp)" value={formatCredits(balance.creditBalance)} hint="Không hết hạn" tone="brand" />
        <StatCard
          label="Credits theo gói"
          value={formatCredits(balance.includedCredits)}
          hint={`Gói ${plan.name}${plan.priceVnd > 0 && user.planRenewsAt ? ` · gia hạn ${formatDate(user.planRenewsAt)}` : ""}`}
          tone="emerald"
        />
        <StatCard
          label="Tổng khả dụng"
          value={formatCredits(balance.creditBalance + balance.includedCredits)}
          hint="Credits có thể dùng ngay"
          tone="slate"
        />
      </div>

      <div className="space-y-6">
        <TopupForm />
        <section className="card space-y-4 p-5">
          <h2 className="text-lg font-semibold text-[#fafafa]">Nâng cấp gói</h2>
          <p className="text-sm text-[#8f8f8f]">
            Chọn phương thức thanh toán bên dưới rồi chọn gói phù hợp với lưu lượng của bạn.
          </p>
          <PlanCards currentPlan={user.plan} />
        </section>
      </div>

      <section className="space-y-3">
        <h2 className="text-base font-semibold text-[#fafafa]">Lịch sử thanh toán</h2>
        <div role="region" aria-label="Lịch sử thanh toán" tabIndex={0} className="card overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Lịch sử nạp credits và nâng cấp gói</caption>
            <thead>
              <tr>
                <th scope="col" className="th">Mã</th>
                <th scope="col" className="th">Loại</th>
                <th scope="col" className="th">Phương thức</th>
                <th scope="col" className="th">Số tiền</th>
                <th scope="col" className="th">Credits</th>
                <th scope="col" className="th">Trạng thái</th>
                <th scope="col" className="th">Ngày tạo</th>
                <th scope="col" className="th">Thanh toán lúc</th>
              </tr>
            </thead>
            <tbody>
              {payments.length === 0 ? (
                <tr>
                  <td className="td py-8 text-center text-[#8f8f8f]" colSpan={8}>
                    Chưa có giao dịch nào.
                  </td>
                </tr>
              ) : (
                payments.map((p) => (
                  <tr key={p.id} className="hover:bg-[#1a1a1a]">
                    <td className="td">
                      <code className="inline-code">{p.code}</code>
                    </td>
                    <td className="td text-[#dbdbdb]">{KIND_LABEL[p.kind] ?? p.kind}</td>
                    <td className="td text-[#aeaeae]">{METHOD_LABEL[p.method] ?? p.method}</td>
                    <td className="td whitespace-nowrap text-[#fafafa]">{formatVnd(p.amountVnd)}</td>
                    <td className="td whitespace-nowrap text-[#fafafa]">{formatCredits(p.credits)}</td>
                    <td className="td">
                      <PaymentBadge status={p.status} />
                    </td>
                    <td className="td whitespace-nowrap text-[#8f8f8f]">{formatDate(p.createdAt)}</td>
                    <td className="td whitespace-nowrap text-[#8f8f8f]">{p.paidAt ? formatDate(p.paidAt) : "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}