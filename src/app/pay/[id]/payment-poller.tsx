"use client";

import { useEffect } from "react";

/**
 * Poll `GET /api/payments/[id]` mỗi `intervalMs` (mặc định 3s) cho đến khi
 * giao dịch đổi trạng thái:
 *  - paid    → `/dashboard?payment=ok`
 *  - failed/expired → `/dashboard?payment=fail`
 *  - 401 (hết phiên) → `/login?next=/pay/<id>`
 * Lỗi mạng không làm dừng poll.
 */
export default function PaymentPoller({ id, intervalMs = 3000 }: { id: string; intervalMs?: number }) {
  useEffect(() => {
    let stopped = false;
    const timer = setInterval(async () => {
      if (stopped) return;
      try {
        const res = await fetch(`/api/payments/${id}`, { cache: "no-store" });
        if (res.status === 401) {
          stopped = true;
          clearInterval(timer);
          window.location.assign(`/login?next=${encodeURIComponent(`/pay/${id}`)}`);
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as { row?: { status?: string } };
        const status = data?.row?.status;
        if (status === "paid") {
          stopped = true;
          clearInterval(timer);
          window.location.replace("/dashboard?payment=ok");
        } else if (status === "failed" || status === "expired") {
          stopped = true;
          clearInterval(timer);
          window.location.replace("/dashboard?payment=fail");
        }
      } catch {
        /* lỗi mạng — giữ nguyên poll */
      }
    }, intervalMs);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [id, intervalMs]);

  return null;
}