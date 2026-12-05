/**
 * Revenue model — single source of truth for both backend + UI.
 *
 * Customer pays:
 *   plan fee (monthly, VND)  →  included credits each month
 *   top-up (VND)            →  extra credits, never expire
 *
 * 1 credit = CREDIT_VND VND, and 1 credit buys `creditsPerMillionTokens`
 * tokens worth of one model (see model catalog pricing).
 */

export const CURRENCY = "VND";

/** 1 credit = 1.000 VND. */
export const CREDIT_VND = 1000;

/** Min/max top-up in VND. */
export const TOPUP_MIN_VND = 50_000;
export const TOPUP_MAX_VND = 50_000_000;

/** Free credits granted on signup (in credits). */
export const SIGNUP_BONUS_CREDITS = 50;

/** Default markup multiplier applied on upstream cost when computing credits. */
export const DEFAULT_MARKUP = 2.0;

/** Included credits rollover to next month? (0 = no rollover). */
export const PLAN_CREDITS_ROLLOVER = false;

export type PlanId = "free" | "pro" | "business" | "enterprise";

export type Plan = {
  id: PlanId;
  name: string;
  /** Monthly price in VND (0 = free). */
  priceVnd: number;
  /** Included credits per month. */
  includedCredits: number;
  /** Requests per minute limit (0 = unlimited / platform limit). */
  rpm: number;
  /** Tokens per day limit (0 = unlimited). */
  tpd: number;
  /** Priority order for gateway queue; lower is better. */
  priority: number;
  /** Concurrent streaming requests. */
  concurrency: number;
  features: string[];
  highlight?: boolean;
};

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    priceVnd: 0,
    includedCredits: 50,
    rpm: 10,
    tpd: 50_000,
    priority: 3,
    concurrency: 2,
    features: ["50 credits dùng thử", "10 request/phút", "Các model phổ thông", "Log request 7 ngày"],
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceVnd: 199_000,
    includedCredits: 300,
    rpm: 60,
    tpd: 0,
    priority: 2,
    concurrency: 8,
    features: ["300 credits/tháng", "60 request/phút", "Toàn bộ model", "Log request 30 ngày", "Ưu tiên hàng đợi"],
    highlight: true,
  },
  business: {
    id: "business",
    name: "Business",
    priceVnd: 990_000,
    includedCredits: 1_800,
    rpm: 300,
    tpd: 0,
    priority: 1,
    concurrency: 32,
    features: ["1.800 credits/tháng", "300 request/phút", "Toàn bộ model + model mới sớm", "Log request 90 ngày", "Ủy quyền nhiều API key"],
  },
  enterprise: {
    id: "enterprise",
    name: "Enterprise",
    priceVnd: 4_990_000,
    includedCredits: 10_000,
    rpm: 1000,
    tpd: 0,
    priority: 0,
    concurrency: 128,
    features: ["10.000 credits/tháng", "1.000 request/phút", "SLA 99.9%", "Log request 365 ngày", "Hỗ trợ riêng qua Zalo/Telegram"],
  },
};

export const PLAN_LIST: Plan[] = [PLANS.free, PLANS.pro, PLANS.business, PLANS.enterprise];

export function planOf(id: string | null | undefined): Plan {
  if (id && id in PLANS) return PLANS[id as PlanId];
  return PLANS.free;
}
