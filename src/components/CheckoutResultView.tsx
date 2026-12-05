"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, CheckCircle2, Copy, ExternalLink, Loader2 } from "lucide-react";
import type { CheckoutResult } from "@/lib/types";
import { copyText, isMockCheckoutUrl } from "@/lib/ui";
import { formatVnd } from "@/lib/format";

/**
 * Hiển thị kết quả checkout (từ POST /api/payments/*):
 *  - redirect  → nút mở trang thanh toán (ghi chú nếu là URL mock)
 *  - qr        → ảnh QR + thông tin chuyển khoản + tự dò số dư mỗi 3 giây (tối đa ~3 phút)
 *  - error     → thông báo tiếng Việt
 */
export function CheckoutResultView({ result }: { result: CheckoutResult | null }) {
  const router = useRouter();
  const [paid, setPaid] = useState(false);
  const [checking, setChecking] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const baselineRef = useRef<number | null>(null);

  useEffect(() => {
    baselineRef.current = null;
    setPaid(false);
    setHint(null);
    setCopied(false);
  }, [result]);

  const shouldPoll =
    !!result && (result.kind === "qr" || (result.kind === "redirect" && isMockCheckoutUrl(result.url)));

  useEffect(() => {
    if (!shouldPoll) return;
    let cancelled = false;
    let tries = 0;
    const timer = setInterval(async () => {
      tries += 1;
      if (cancelled || tries > 60) {
        clearInterval(timer);
        return;
      }
      try {
        const res = await fetch("/api/usage", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        const s = data?.summary;
        if (!s) return;
        const total = Number(s.creditBalance ?? 0) + Number(s.includedCredits ?? 0);
        if (baselineRef.current === null) {
          baselineRef.current = total;
          return;
        }
        if (total > baselineRef.current) {
          baselineRef.current = total;
          if (!cancelled) {
            setPaid(true);
            setHint(null);
            clearInterval(timer);
            router.refresh();
          }
        }
      } catch {
        // Lỗi mạng nhất thời — bỏ qua lần dò này.
      }
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [shouldPoll, router]);

  const checkOnce = useCallback(async () => {
    setChecking(true);
    setHint(null);
    try {
      const res = await fetch("/api/usage", { cache: "no-store" });
      if (!res.ok) {
        setHint("Chưa kiểm tra được số dư — thử lại sau ít phút.");
        return;
      }
      const data = await res.json();
      const s = data?.summary;
      if (!s) return;
      const total = Number(s.creditBalance ?? 0) + Number(s.includedCredits ?? 0);
      if (baselineRef.current === null) {
        baselineRef.current = total;
        setHint("Đang theo dõi số dư của bạn…");
        return;
      }
      if (total > baselineRef.current) {
        baselineRef.current = total;
        setPaid(true);
        router.refresh();
      } else {
        setHint("Chưa ghi nhận giao dịch — có thể cần thêm vài phút, hoặc kiểm tra lại lịch sử thanh toán.");
      }
    } catch {
      setHint("Không thể kết nối máy chủ. Thử lại sau.");
    } finally {
      setChecking(false);
    }
  }, [router]);

  if (!result) return null;

  if (result.kind === "error") {
    return (
      <div className="flex items-start gap-2 rounded-[5px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-4 text-sm text-[#c98a88]">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        <div>
          <div className="font-semibold">Thanh toán chưa thành công</div>
          <div>{result.message}</div>
        </div>
      </div>
    );
  }

  if (result.kind === "redirect") {
    const mock = isMockCheckoutUrl(result.url);
    return (
      <div className="space-y-3 rounded-[6px] border border-[#2e2e2e] bg-[#0c0c0c] p-4">
        {mock ? (
          <div className="rounded-[5px] border border-[#cf9c80]/40 bg-[#cf9c80]/10 p-3 text-sm text-[#cf9c80]">
            <strong>Chế độ thử (mock):</strong> phương thức này chưa cấu hình khóa thật, nên giao dịch được mô phỏng để
            test. Số dư sẽ được cộng sau khi bạn xác nhận ở trang mock.
          </div>
        ) : (
          <p className="text-sm text-[#aeaeae]">
            Đang chuyển sang trang thanh toán của đối tác. Sau khi hoàn tất, số dư sẽ tự cập nhật.
          </p>
        )}
        {paid ? (
          <div className="flex items-center gap-2 rounded-[5px] border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 p-3 text-sm font-medium text-[#8fbb9a]">
            <CheckCircle2 className="h-4 w-4" /> Ghi nhận thanh toán thành công — số dư đã cập nhật.
          </div>
        ) : (
          <a href={result.url} target="_blank" rel="noopener noreferrer" className="btn btn-primary">
            Mở trang thanh toán <ExternalLink className="h-4 w-4" />
          </a>
        )}
      </div>
    );
  }

  // result.kind === "qr"
  return (
    <div className="space-y-4 rounded-[6px] border border-[#2e2e2e] bg-[#0c0c0c] p-4">
      {paid ? (
        <div className="flex items-center gap-2 rounded-[5px] border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 p-3 text-sm font-medium text-[#8fbb9a]">
          <CheckCircle2 className="h-4 w-4" /> Ghi nhận thanh toán thành công — số dư đã cập nhật.
        </div>
      ) : (
        <>
          <p className="text-sm text-[#aeaeae]">
            Quét mã QR bằng ứng dụng ngân hàng, hoặc chuyển khoản theo thông tin bên dưới. Nội dung chuyển khoản phải khớp
            để hệ thống tự đối soát.
          </p>
          <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={result.qrCodeUrl}
              alt="Mã QR thanh toán"
              className="h-56 w-56 rounded-[6px] border border-[#2e2e2e] bg-white p-2"
            />
            <dl className="grid flex-1 grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <dt className="text-[#8f8f8f]">Ngân hàng</dt>
              <dd className="font-medium text-[#fafafa]">{result.transfer.bank}</dd>
              <dt className="text-[#8f8f8f]">Số tài khoản</dt>
              <dd className="font-mono text-[#fafafa]">{result.transfer.account}</dd>
              <dt className="text-[#8f8f8f]">Chủ tài khoản</dt>
              <dd className="font-medium text-[#fafafa]">{result.transfer.holder}</dd>
              <dt className="text-[#8f8f8f]">Số tiền</dt>
              <dd className="font-mono font-semibold text-[#fafafa] tabular-nums">
                {formatVnd(result.transfer.amountVnd)}
              </dd>
              <dt className="text-[#8f8f8f]">Nội dung CK</dt>
              <dd>
                <span className="flex items-center gap-2">
                  <code className="inline-code">{result.transfer.content}</code>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={async () => {
                      if (await copyText(result.transfer.content)) {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      }
                    }}
                  >
                    <Copy className="h-3.5 w-3.5" /> {copied ? "Đã chép" : "Chép"}
                  </button>
                </span>
              </dd>
            </dl>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="btn btn-secondary" onClick={checkOnce} disabled={checking}>
              {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
              Đã thanh toán — kiểm tra số dư
            </button>
            {hint ? <span className="text-sm text-[#8f8f8f]">{hint}</span> : null}
          </div>
          <p className="text-xs text-[#878787]">
            Trang này tự dò số dư mỗi 3 giây (tối đa ~3 phút) và tự làm mới khi ghi nhận.
          </p>
        </>
      )}
    </div>
  );
}