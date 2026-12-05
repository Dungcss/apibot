/**
 * Shared UI helpers — safe for BOTH server and client components.
 * No db / env / next-headers imports here (only pure values + DOM helpers).
 */
import type { ModelKind, ProviderId } from "@/lib/models";
import type { PaymentKind, PaymentMethod } from "@/lib/types";

/** Vietnamese labels for upstream providers (badges, tables). */
export const PROVIDER_LABEL: Record<ProviderId, string> = {
  openai: "Dulaa API",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

/** Badge classes per provider — understated OpenCode Console palette. */
export const PROVIDER_BADGE: Record<ProviderId, string> = {
  openai: "border-[#2e2e2e] bg-[#1a1a1a] text-[#dbdbdb]",
  anthropic: "border-[#cf9c80]/30 bg-[#cf9c80]/10 text-[#cf9c80]",
  gemini: "border-[#6b8fff]/30 bg-[#6b8fff]/10 text-[#6b8fff]",
};

/** Subtle vendor pill styles for model families in catalog & tables. */
export const VENDOR_BADGE: Record<string, string> = {
  Anthropic: "border-[#cf9c80]/30 bg-[#cf9c80]/10 text-[#cf9c80]",
  Google: "border-[#6b8fff]/30 bg-[#6b8fff]/10 text-[#9db4ff]",
  xAI: "border-[#dbdbdb]/25 bg-[#242424] text-[#fafafa]",
  DeepSeek: "border-[#6b8fff]/30 bg-[#6b8fff]/10 text-[#9db4ff]",
  Qwen: "border-[#c9b28a]/30 bg-[#c9b28a]/10 text-[#c9b28a]",
  "Z.ai": "border-[#8fbb9a]/30 bg-[#8fbb9a]/10 text-[#8fbb9a]",
  "Zhipu AI": "border-[#8fbb9a]/30 bg-[#8fbb9a]/10 text-[#8fbb9a]",
  Moonshot: "border-[#c9b28a]/30 bg-[#c9b28a]/10 text-[#c9b28a]",
  NVIDIA: "border-[#8fbb9a]/30 bg-[#8fbb9a]/10 text-[#8fbb9a]",
  Tencent: "border-[#6b8fff]/30 bg-[#6b8fff]/10 text-[#9db4ff]",
  StepFun: "border-[#aeaeae]/30 bg-[#242424] text-[#dbdbdb]",
  "Particle AI": "border-[#c98a88]/30 bg-[#c98a88]/10 text-[#c98a88]",
  SubQ: "border-[#cf9c80]/30 bg-[#cf9c80]/10 text-[#cf9c80]",
  ElevenLabs: "border-[#c9b28a]/30 bg-[#c9b28a]/10 text-[#c9b28a]",
  MiniMax: "border-[#6b8fff]/30 bg-[#6b8fff]/10 text-[#9db4ff]",
  Groq: "border-[#cf9c80]/30 bg-[#cf9c80]/10 text-[#cf9c80]",
  CapCut: "border-[#8fbb9a]/30 bg-[#8fbb9a]/10 text-[#8fbb9a]",
  Dulaa: "border-[#2e2e2e] bg-[#1a1a1a] text-[#dbdbdb]",
};

/** Vietnamese labels for model capability groups. */
export const MODEL_KIND_LABEL: Record<ModelKind, string> = {
  chat: "Hội thoại & Code",
  image: "Tạo ảnh",
  video: "Tạo video",
  audio: "Giọng nói & Âm thanh",
};

/** Vietnamese labels for payment methods. */
export const METHOD_LABEL: Record<PaymentMethod, string> = {
  vnpay: "VNPay",
  momo: "MoMo",
  payos: "PayOS",
  sepay: "Chuyển khoản ngân hàng",
};

/** Short hints under each method picker button. */
export const METHOD_HINT: Record<PaymentMethod, string> = {
  vnpay: "Thẻ nội địa / QR",
  momo: "Ví MoMo",
  payos: "QR chuyển khoản",
  sepay: "CK ngân hàng",
};

/** Display order for payment methods. */
export const PAYMENT_METHOD_ORDER: PaymentMethod[] = ["vnpay", "momo", "payos", "sepay"];

/** Vietnamese labels for payment kinds. */
export const KIND_LABEL: Record<PaymentKind, string> = {
  topup: "Nạp credit",
  plan: "Nâng cấp gói",
};

/** Vietnamese labels for payment status. */
export const PAYMENT_STATUS_LABEL: Record<"pending" | "paid" | "failed" | "expired", string> = {
  pending: "Chờ thanh toán",
  paid: "Đã thanh toán",
  failed: "Thất bại",
  expired: "Hết hạn",
};

/** True when a checkout redirect URL points at the built-in mock payment page. */
export function isMockCheckoutUrl(url: string): boolean {
  return url.includes("/pay/mock/");
}

/** Copy text to the clipboard with a legacy fallback; true on success. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}
