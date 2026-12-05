"use client";

import Link from "next/link";
import { useState } from "react";

/**
 * Nút "Đã thanh toán (giả lập)" — POST /api/payments/mock {id}.
 * Chỉ chủ sở hữu giao dịch (hoặc admin) mới settle được; route từ chối
 * (409) khi cổng thật của method đó đã cấu hình. Idempotent phía server.
 */
export default function MockSettleButton({ id }: { id: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function settle() {
    if (busy || done) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/payments/mock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (res.ok) {
        setDone(true);
        return;
      }
      setError(data?.error?.message ?? "Có lỗi xảy ra, vui lòng thử lại.");
    } catch {
      setError("Không kết nối được server — kiểm tra mạng rồi thử lại.");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="rounded-[6px] border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 p-6 text-center">
        <p className="font-medium text-[#8fbb9a]">Đã thanh toán (giả lập) — credit đã được cộng vào tài khoản.</p>
        <Link href="/dashboard?payment=ok" className="btn btn-primary mt-4">
          Về trang tổng quan
        </Link>
      </div>
    );
  }

  return (
    <div className="card p-6 text-center">
      <button
        id="mock-settle-btn"
        type="button"
        onClick={settle}
        disabled={busy}
        className="btn btn-primary w-full sm:w-auto"
      >
        {busy ? "Đang xử lý…" : "Đã thanh toán (giả lập)"}
      </button>
      {error ? <p className="mt-3 text-sm text-[#c98a88]">{error}</p> : null}
      <p className="mt-3 text-sm text-[#8f8f8f]">
        Bấm nút để mô phỏng cổng thanh toán xác nhận — giao dịch sẽ chuyển sang “Đã thanh toán”.
      </p>
    </div>
  );
}
