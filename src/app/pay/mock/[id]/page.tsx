import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { formatCredits, formatDateTime, formatVnd } from "@/lib/format";
import { planOf } from "@/lib/plans";
import { METHOD_LABEL, STATUS_LABEL } from "@/payments/types";
import { getPaymentWithUser } from "@/payments";
import { SiteHeader } from "@/components/SiteHeader";
import MockSettleButton from "./mock-settle-button";

export default async function MockPayPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  const row = await getPaymentWithUser(id);
  if (!row || (row.userId !== user.id && user.role !== "admin")) notFound();

  const plan = row.kind === "plan" && row.planId ? planOf(row.planId) : null;
  const paid = row.status === "paid";

  return (
    <div className="min-h-screen bg-[#0c0c0c] text-[#fafafa]">
      <SiteHeader user={user} />
      <main className="mx-auto w-full max-w-xl px-4 py-10">
        <div className="mb-6 flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold tracking-tight text-[#fafafa]">
            {row.kind === "topup" ? "Nạp credit" : plan ? `Nâng cấp gói ${plan.name}` : "Thanh toán"}
          </h1>
          <span
            className={`badge border px-2.5 py-1 text-xs ${
              paid
                ? "border-[#8fbb9a]/40 bg-[#8fbb9a]/10 text-[#8fbb9a]"
                : "border-[#cf9c80]/40 bg-[#cf9c80]/10 text-[#cf9c80]"
            }`}
          >
            {STATUS_LABEL[row.status]}
          </span>
        </div>

        <div className="rounded-[5px] border border-[#cf9c80]/40 bg-[#cf9c80]/10 p-4 text-sm text-[#cf9c80]">
          <p className="font-medium">Cổng thanh toán chưa cấu hình — đây là môi trường giả lập.</p>
          <p className="mt-1 text-[#cf9c80]/90">
            Không có tiền thật được trừ. Nút bên dưới đánh dấu giao dịch là đã thanh toán để bạn thử luồng sản phẩm;
            khi gắn key của cổng thật (VNPay/MoMo/PayOS/Sepay) hệ thống sẽ tự dùng cổng đó.
          </p>
        </div>

        <div className="card mt-6 p-6">
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Số tiền</dt>
              <dd className="mt-1 font-mono text-lg font-semibold text-[#fafafa] tabular-nums">
                {formatVnd(row.amountVnd)}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Credit nhận được</dt>
              <dd className="mt-1 font-mono text-lg font-semibold text-[#fafafa] tabular-nums">
                {formatCredits(row.credits)}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Phương thức (giả lập)</dt>
              <dd className="mt-1 font-medium text-[#dbdbdb]">{METHOD_LABEL[row.method]}</dd>
            </div>
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Mã giao dịch</dt>
              <dd className="mt-1 font-mono text-sm text-[#dbdbdb]">{row.code}</dd>
            </div>
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Tạo lúc</dt>
              <dd className="mt-1 text-sm text-[#aeaeae]">{formatDateTime(row.createdAt)}</dd>
            </div>
            {row.paidAt ? (
              <div>
                <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Thanh toán lúc</dt>
                <dd className="mt-1 text-sm text-[#aeaeae]">{formatDateTime(row.paidAt)}</dd>
              </div>
            ) : null}
          </dl>
        </div>

        <div className="mt-6">
          {paid ? (
            <div className="rounded-[6px] border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 p-6 text-center">
              <p className="font-medium text-[#8fbb9a]">Đã thanh toán (giả lập) — credit đã được cộng vào tài khoản.</p>
              <Link href="/dashboard?payment=ok" className="btn btn-primary mt-4">
                Về trang tổng quan
              </Link>
            </div>
          ) : (
            <MockSettleButton id={row.id} />
          )}
        </div>
      </main>
    </div>
  );
}
