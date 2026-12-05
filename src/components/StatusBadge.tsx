import { CheckCircle2, Clock3, Hourglass, XCircle, Zap } from "lucide-react";
import type { PaymentRow } from "@/lib/types";
import { PAYMENT_STATUS_LABEL } from "@/lib/ui";

/** HTTP status badge: 2xx thành công, 4xx lỗi phía client, 5xx lỗi phía server. */
export function HttpBadge({ status }: { status: number }) {
  const cls =
    status >= 500
      ? "border-[#c98a88]/40 bg-[#c98a88]/10 text-[#c98a88]"
      : status >= 400
        ? "border-[#cf9c80]/40 bg-[#cf9c80]/10 text-[#cf9c80]"
        : "border-[#8fbb9a]/40 bg-[#8fbb9a]/10 text-[#8fbb9a]";
  return (
    <span className={`badge border ${cls}`}>
      {status >= 500 ? (
        <XCircle className="h-3 w-3" />
      ) : status >= 400 ? (
        <Hourglass className="h-3 w-3" />
      ) : (
        <CheckCircle2 className="h-3 w-3" />
      )}
      {status}
    </span>
  );
}

/** Trạng thái thanh toán (pending / paid / failed / expired). */
export function PaymentBadge({ status }: { status: PaymentRow["status"] }) {
  const map: Record<PaymentRow["status"], string> = {
    pending: "border-[#cf9c80]/40 bg-[#cf9c80]/10 text-[#cf9c80]",
    paid: "border-[#8fbb9a]/40 bg-[#8fbb9a]/10 text-[#8fbb9a]",
    failed: "border-[#c98a88]/40 bg-[#c98a88]/10 text-[#c98a88]",
    expired: "border-[#2e2e2e] bg-[#1a1a1a] text-[#8f8f8f]",
  };
  return (
    <span className={`badge border ${map[status] ?? map.expired}`}>
      {status === "pending" ? (
        <Clock3 className="h-3 w-3" />
      ) : status === "paid" ? (
        <CheckCircle2 className="h-3 w-3" />
      ) : (
        <XCircle className="h-3 w-3" />
      )}
      {PAYMENT_STATUS_LABEL[status] ?? status}
    </span>
  );
}

/** Dòng gọi API có dùng stream (SSE) hay không. */
export function StreamBadge({ streamed }: { streamed: boolean }) {
  if (!streamed) {
    return <span className="badge border border-[#2e2e2e] bg-[#1a1a1a] text-[#8f8f8f]">Đồng bộ</span>;
  }
  return (
    <span className="badge border border-[#6b8fff]/40 bg-[#6b8fff]/10 text-[#9db4ff]">
      <Zap className="h-3 w-3" /> Stream
    </span>
  );
}