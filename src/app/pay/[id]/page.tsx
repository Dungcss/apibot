import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { formatCredits, formatDateTime, formatVnd } from "@/lib/format";
import { planOf } from "@/lib/plans";
import type { CheckoutResult } from "@/lib/types";
import { clientIpFrom } from "@/payments/vnpay";
import { METHOD_LABEL, STATUS_LABEL } from "@/payments/types";
import { buildCheckout, getPaymentRecordById, getPaymentWithUser } from "@/payments";
import { SiteHeader } from "@/components/SiteHeader";
import PaymentPoller from "./payment-poller";

export default async function PayPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  const row = await getPaymentWithUser(id);
  if (!row || (row.userId !== user.id && user.role !== "admin")) notFound();

  let checkout: CheckoutResult | null = null;
  if (row.status === "pending") {
    const record = await getPaymentRecordById(row.id);
    if (record) {
      const h = await headers();
      checkout = await buildCheckout(record, { ip: clientIpFrom(h) });
    }
  }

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
                : row.status === "failed" || row.status === "expired"
                  ? "border-[#c98a88]/40 bg-[#c98a88]/10 text-[#c98a88]"
                  : "border-[#cf9c80]/40 bg-[#cf9c80]/10 text-[#cf9c80]"
            }`}
          >
            {STATUS_LABEL[row.status]}
          </span>
        </div>

        <div className="card p-6">
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Số tiền</dt>
              <dd className="mt-1 font-mono text-lg font-semibold text-[#fafafa] tabular-nums">
                {formatVnd(row.amountVnd)}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Credit</dt>
              <dd className="mt-1 font-mono text-lg font-semibold text-[#fafafa] tabular-nums">
                {formatCredits(row.credits)}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">Phương thức</dt>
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

        {row.status === "pending" ? (
          <div className="mt-6 space-y-4">
            {checkout?.kind === "redirect" ? (
              <div className="card p-6 text-center">
                <a href={checkout.url} className="btn btn-primary w-full">
                  Tiếp tục thanh toán
                </a>
                <p className="mt-3 text-sm text-[#8f8f8f]">
                  Sau khi thanh toán xong, trang này sẽ tự cập nhật (mất tối đa vài giây).
                </p>
              </div>
            ) : null}

            {checkout?.kind === "qr" ? (
              <div className="card p-6">
                <h2 className="mb-4 font-semibold text-[#fafafa]">Chuyển khoản thanh toán</h2>
                <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={checkout.qrCodeUrl}
                    alt={`Mã QR chuyển khoản — ${checkout.transfer.content}`}
                    className="h-56 w-56 rounded-[6px] border border-[#2e2e2e] bg-white p-2"
                  />
                  <dl className="w-full space-y-2 text-sm">
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#8f8f8f]">Ngân hàng</dt>
                      <dd className="text-right font-medium text-[#fafafa]">{checkout.transfer.bank}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#8f8f8f]">Số tài khoản</dt>
                      <dd className="text-right font-mono font-medium text-[#fafafa]">{checkout.transfer.account}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#8f8f8f]">Chủ tài khoản</dt>
                      <dd className="text-right font-medium text-[#fafafa]">{checkout.transfer.holder}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#8f8f8f]">Số tiền</dt>
                      <dd className="text-right font-mono font-semibold text-[#fafafa] tabular-nums">
                        {formatVnd(checkout.transfer.amountVnd)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#8f8f8f]">Nội dung chuyển khoản</dt>
                      <dd className="text-right font-mono font-semibold text-[#c9b28a]">{checkout.transfer.content}</dd>
                    </div>
                  </dl>
                </div>
                <p className="mt-4 text-sm text-[#8f8f8f]">
                  Quét mã QR hoặc chuyển khoản đúng nội dung phía trên — giao dịch được ghi nhận tự động.
                </p>
              </div>
            ) : null}

            {checkout?.kind === "error" ? (
              <div className="rounded-[5px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-4 text-sm text-[#c98a88]">
                {checkout.message}
              </div>
            ) : null}

            {!checkout ? (
              <div className="card p-6 text-center text-sm text-[#8f8f8f]">Đang chuẩn bị liên kết thanh toán…</div>
            ) : null}

            <PaymentPoller id={row.id} />
          </div>
        ) : null}

        {paid ? (
          <div className="mt-6 rounded-[6px] border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 p-6 text-center">
            <p className="font-medium text-[#8fbb9a]">Thanh toán thành công — credit đã được cộng vào tài khoản.</p>
            <Link href="/dashboard?payment=ok" className="btn btn-primary mt-4">
              Về trang tổng quan
            </Link>
          </div>
        ) : null}

        {row.status === "failed" || row.status === "expired" ? (
          <div className="mt-6 rounded-[6px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-6 text-center">
            <p className="text-sm text-[#c98a88]">
              {row.status === "failed"
                ? "Giao dịch thất bại. Vui lòng thử lại hoặc chọn phương thức thanh toán khác."
                : "Giao dịch đã hết hạn."}
            </p>
            <Link href="/dashboard" className="btn btn-secondary mt-4">
              Về trang tổng quan
            </Link>
          </div>
        ) : null}
      </main>
    </div>
  );
}
