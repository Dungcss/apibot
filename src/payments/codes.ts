/**
 * Payment codes and credit maths — pure, no DB, no provider keys.
 *
 * All of these move money, so they are unit-tested in `tests/payments.test.ts`.
 */
import { CREDIT_VND, TOPUP_MAX_VND, TOPUP_MIN_VND } from "@/lib/plans";

/** Crockford base32 alphabet: no I, L, O, U (avoids 1/0/confusion in bank transfer content). */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Prefix every payment code and bank-transfer content carries: `ABP` + 8 chars + check digit. */
export const CODE_PREFIX = "ABP";
/** Fixed body length (Crockford base32 characters). */
export const CODE_BODY_LEN = 8;
/** Total code length: `ABP` + 9. Parsed by Sepay via `/\bABP[A-Z0-9]{6,}\b/`. */
export const CODE_LEN = CODE_PREFIX.length + CODE_BODY_LEN + 1;

/** `node:crypto` via an indirect module lookup so client bundlers never see the import. */
function getBuiltinCrypto(): { randomBytes: (n: number) => Uint8Array } {
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const nodeCrypto = getBuiltin?.("node:crypto");
  if (!nodeCrypto) throw new Error("Không có nguồn số ngẫu nhiên bảo mật (crypto).");
  return nodeCrypto as { randomBytes: (n: number) => Uint8Array };
}

function randomBytes(n: number): Uint8Array {
  const g = globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } };
  if (g.crypto?.getRandomValues) return g.crypto.getRandomValues(new Uint8Array(n));
  // Runtime without WebCrypto on `globalThis` (edge/pre-Node 19) — fall back to node:crypto.
  const nodeCrypto = getBuiltinCrypto();
  return new Uint8Array(nodeCrypto.randomBytes(n));
}

/** Crockford check symbol (mod 37) so typos in transfer content are detectable offline. */
function checkChar(code: string): string {
  let acc = 0;
  for (const ch of code) acc = (acc * 32 + CROCKFORD.indexOf(ch)) % 37;
  return CROCKFORD[acc % 32];
}

/** Generate a fresh payment code, e.g. `ABP7K2Q9M4XZ` (12 characters, `ABP` + base32 body + check char). */
export function newPaymentCode(): string {
  const bytes = randomBytes(CODE_BODY_LEN);
  let body = "";
  for (let i = 0; i < CODE_BODY_LEN; i++) body += CROCKFORD[bytes[i] % 32];
  return CODE_PREFIX + body + checkChar(body);
}

/**
 * Extract every payment code from free text (bank transfer `content` or Sepay `code`).
 * Case-insensitive; also accepts the legacy dash format `ABP-EFGH-2345`.
 * Returns de-duplicated uppercase codes in order of appearance.
 */
export function extractPaymentCodes(text: string | null | undefined): string[] {
  if (!text) return [];
  const upper = text.toUpperCase();
  const out: string[] = [];
  // `-?` (dash only): `[-\s]?` used to absorb space-separated trailing words
  // ("MA <code> TAI" → "<codetAI…>"), breaking code lookups in webhook payloads.
  const re = /\bABP(?:-?[A-Z0-9]){6,14}\b/g;
  let m: globalThis.RegExpExecArray | null;
  while ((m = re.exec(upper)) !== null) {
    const code = m[0].replace(/[-\s]/g, "");
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

/** True when `operatorOrContent` mentions `code`. */
export function textHasCode(operatorOrContent: string | null | undefined, code: string): boolean {
  if (!operatorOrContent) return false;
  return extractPaymentCodes(operatorOrContent).includes(code.toUpperCase());
}

/**
 * Credits purchased by a VND amount: `floor(amount / CREDIT_VND)`.
 * Never fractional (1 credit = 1.000 VND exactly); amounts below 1.000 VND yield 0.
 */
export function creditsFromAmount(amountVnd: number): number {
  if (!Number.isFinite(amountVnd) || amountVnd <= 0) return 0;
  return Math.floor(amountVnd / CREDIT_VND);
}

// ---------- Plan pricing ----------

export type PlanMonths = 1 | 3 | 6 | 12;
export const PLAN_MONTHS: PlanMonths[] = [1, 3, 6, 12];

const MONTH_BONUS: Record<number, number> = { 1: 0, 3: 0.1, 6: 0.15, 12: 0.2 };

/** Multi-month bonus multiplier: 1 → 1.0, 3 → 1.1, 6 → 1.15, 12 → 1.2 (defaults to 1.0). */
export function monthsBonusMultiplier(months: number): number {
  return 1 + (MONTH_BONUS[months] ?? 0);
}

/** Total VND for a plan over N months (multi-month is charged per month, bonus is in credits only). */
export function planPriceVnd(pricePerMonth: number, months: number): number {
  if (!Number.isFinite(pricePerMonth) || pricePerMonth <= 0) return 0;
  const m = Math.max(1, Math.floor(months));
  return Math.round(pricePerMonth * m);
}

/** Credits granted for a plan purchase (included credits × months × bonus), rounded down. */
export function planCredits(includedCredits: number, months: number): number {
  const m = Math.max(1, Math.floor(months));
  const base = Math.max(0, includedCredits) * m;
  return Math.floor(base * monthsBonusMultiplier(m) + 1e-9);
}

/**
 * Bonus credits only (what multi-month adds on top of `includedCredits × months`),
 * exposed so the UI can say "tặng thêm X credits".
 */
export function planBonusCredits(includedCredits: number, months: number): number {
  const m = Math.max(1, Math.floor(months));
  return planCredits(includedCredits, m) - Math.max(0, includedCredits) * m;
}

// ---------- Top-up validation ----------

export const TOPUP_RANGE = { min: TOPUP_MIN_VND, max: TOPUP_MAX_VND } as const;

/**
 * Validate a requested top-up amount. Amounts are rounded to whole 1.000 VND
 * (1 credit) because credits are integral units.
 * Returns `{ ok: true, amountVnd, credits }` or `{ ok: false, message }` (Vietnamese).
 */
export function validateTopupAmount(
  amountVnd: unknown,
): { ok: true; amountVnd: number; credits: number } | { ok: false; message: string } {
  const n = typeof amountVnd === "string" ? Number(amountVnd) : amountVnd;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    return { ok: false, message: "Số tiền nạp không hợp lệ." };
  }
  const rounded = Math.floor(n / CREDIT_VND) * CREDIT_VND;
  if (rounded < TOPUP_MIN_VND) {
    return { ok: false, message: `Số tiền nạp tối thiểu là ${TOPUP_MIN_VND.toLocaleString("vi-VN")}đ.` };
  }
  if (rounded > TOPUP_MAX_VND) {
    return { ok: false, message: `Số tiền nạp tối đa là ${TOPUP_MAX_VND.toLocaleString("vi-VN")}đ mỗi lần.` };
  }
  return { ok: true, amountVnd: rounded, credits: creditsFromAmount(rounded) };
}
