"use client";

import type { PaymentMethod } from "@/lib/types";
import { METHOD_HINT, METHOD_LABEL, PAYMENT_METHOD_ORDER } from "@/lib/ui";

/**
 * Bộ chọn phương thức thanh toán (VNPay / MoMo / PayOS / SePay).
 * Phương thức chưa cấu hình khóa sẽ chạy chế độ thử (mock) — quyết định phía server.
 */
export function MethodPicker({
  value,
  onChange,
  disabled,
}: {
  value: PaymentMethod;
  onChange: (m: PaymentMethod) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        {PAYMENT_METHOD_ORDER.map((m) => {
          const active = value === m;
          return (
            <label
              key={m}
              className={`flex cursor-pointer items-start gap-3 rounded-[5px] border p-3 transition-colors ${
                active
                  ? "border-[#fafafa]/60 bg-[#242424] text-[#fafafa]"
                  : "border-[#2e2e2e] bg-[#0c0c0c] text-[#aeaeae] hover:border-[#4b4b4b] hover:bg-[#1a1a1a]"
              } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
            >
              <input
                type="radio"
                name="payment-method"
                className="mt-1 accent-[#fafafa]"
                checked={active}
                disabled={disabled}
                onChange={() => onChange(m)}
              />
              <span>
                <span className="block text-sm font-medium text-[#fafafa]">{METHOD_LABEL[m]}</span>
                <span className="block text-xs text-[#8f8f8f]">{METHOD_HINT[m]}</span>
              </span>
            </label>
          );
        })}
      </div>
      <p className="text-xs text-[#878787]">
        Phương thức nào chưa cấu hình khóa thanh toán thật sẽ chạy ở <strong className="text-[#aeaeae]">chế độ thử (mock)</strong> — phù hợp khi test.
      </p>
    </div>
  );
}