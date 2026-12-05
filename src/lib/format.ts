/**
 * Vietnamese number/date formatting. No dependencies.
 * Pure functions only — safe to import in client components.
 */

const VI = "vi-VN";
const VI_TZ = "Asia/Ho_Chi_Minh";

const UPSTREAM_NULL: Set<unknown> = new Set([undefined, null]);
const NUM_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** 6 decimal places, exact within JS float range (credits are ≤ ~1e12). */
export function round6(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  const scaled = Math.round(Math.abs(n) * 1e6) / 1e6;
  return sign * scaled;
}

/**
 * Coerce a DB numeric (string) or number to a JS number. Never throws:
 * invalid input → 0. Used at the boundary where drizzle returns numeric as string.
 */
export function toNumber(v: string | number | null | undefined): number {
  if (UPSTREAM_NULL.has(v)) return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(v).trim();
  if (s === "" || !NUM_RE.test(s)) return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

/** Credits as a fixed-precision string ready for `numeric(18,6)`. */
export function creditsToDbString(n: number): string {
  if (!Number.isFinite(n)) throw new TypeError("Số credit không hợp lệ");
  return round6(n).toFixed(6);
}

function viNumber(n: number, minimumFractionDigits: number, maximumFractionDigits: number): string {
  if (!Number.isFinite(n)) return "0";
  return new Intl.NumberFormat(VI, { minimumFractionDigits, maximumFractionDigits }).format(n);
}

/** 1234567 → "1.234.567 ₫" (Vietnamese grouping: dot = thousands). */
export function formatVnd(n: number, opts: { suffix?: boolean } = {}): string {
  const suffix = opts.suffix ?? true;
  const s = viNumber(Math.round(Number.isFinite(n) ? n : 0), 0, 0);
  return suffix ? `${s} ₫` : s;
}

/** 1500000 → "1,5 tr" — compact VND for cards/charts. */
export function formatVndCompact(n: number): string {
  const v = Number.isFinite(n) ? n : 0;
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${viNumber(v / 1_000_000_000, 0, 2)} tỷ`;
  if (abs >= 1_000_000) return `${viNumber(v / 1_000_000, 0, 2)} tr`;
  if (abs >= 1_000) return `${viNumber(v / 1_000, 0, 1)} ng`;
  return viNumber(v, 0, 0);
}

/**
 * Credits with Vietnamese decimals: `1234.5` → "1.234,5".
 * Trailing zeros are dropped (min 0, max 6 decimals).
 */
export function formatCredits(n: number | string | null | undefined): string {
  return viNumber(round6(toNumber(n)), 0, 6);
}

/** Credits with exactly `digits` decimals: `formatCreditsFixed(1.2, 2)` → "1,20". */
export function formatCreditsFixed(n: number | string | null | undefined, digits = 2): string {
  const v = toNumber(n);
  const d = Math.min(6, Math.max(0, Math.trunc(digits)));
  return viNumber(v, d, d);
}

/** Plain integer/number with Vietnamese grouping: 1234567 → "1.234.567". */
export function formatNumber(n: number | null | undefined, maximumFractionDigits = 0): string {
  return viNumber(toNumber(n), 0, Math.min(20, Math.max(0, Math.trunc(maximumFractionDigits))));
}

/**
 * 1_234_567 → "1,2M" / "12,3K" / "987" — for token counters in charts and logs.
 */
export function formatTokens(n: number | null | undefined): string {
  const v = toNumber(n);
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${viNumber(v / 1_000_000_000, 0, 1)}B`;
  if (abs >= 1_000_000) return `${viNumber(v / 1_000_000, 0, 1)}M`;
  if (abs >= 1_000) return `${viNumber(v / 1_000, 0, 1)}K`;
  return viNumber(v, 0, 0);
}

/** Percentage: 0.1234 → "12,3%" (input already in percent units, not fraction). */
export function formatPercent(n: number | null | undefined, digits = 1): string {
  const v = toNumber(n);
  return `${viNumber(v, 0, Math.max(0, digits))}%`;
}

/** ~0.42 s → "420 ms", 12.5 s → "12,5 s". */
export function formatLatency(ms: number | null | undefined): string {
  const v = toNumber(ms);
  if (v < 1000) return `${viNumber(Math.round(v), 0, 0)} ms`;
  return `${viNumber(v / 1000, 0, 2)} s`;
}

function parseDate(iso: string | number | Date | null | undefined): Date | null {
  if (iso === null || iso === undefined) return null;
  const d = iso instanceof Date ? iso : new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "4 thg 12, 2026" (timezone Asia/Ho_Chi_Minh). Invalid → "—". */
export function formatDate(iso: string | number | Date | null | undefined): string {
  const d = parseDate(iso);
  if (!d) return "—";
  return new Intl.DateTimeFormat(VI, { day: "numeric", month: "short", year: "numeric", timeZone: VI_TZ }).format(d);
}

/** "4 thg 12, 2026 14:05" in Vietnam time. */
export function formatDateTime(iso: string | number | Date | null | undefined): string {
  const d = parseDate(iso);
  if (!d) return "—";
  return new Intl.DateTimeFormat(VI, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: VI_TZ,
  }).format(d);
}

/** "2026-12-04" in Vietnam time (for chart buckets). */
export function formatDayKey(iso: string | number | Date | null | undefined): string {
  const d = parseDate(iso);
  if (!d) return "";
  // en-CA yields YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: VI_TZ }).format(d);
}

/** "4/12" — short axis label. */
export function formatDayShort(iso: string | number | Date | null | undefined): string {
  const d = parseDate(iso);
  if (!d) return "";
  return new Intl.DateTimeFormat(VI, { day: "numeric", month: "numeric", timeZone: VI_TZ }).format(d);
}

/** "vừa xong", "5 phút trước", "3 giờ trước", "hôm qua", "2 ngày trước", else date. */
export function timeAgo(iso: string | number | Date | null | undefined, now: Date = new Date()): string {
  const d = parseDate(iso);
  if (!d) return "—";
  const diffMs = now.getTime() - d.getTime();
  if (!Number.isFinite(diffMs)) return "—";
  if (diffMs < 0) {
    const ahead = -diffMs;
    if (ahead < 60_000) return "sắp tới";
    if (ahead < 3_600_000) return `${Math.floor(ahead / 60_000)} phút nữa`;
    if (ahead < 86_400_000) return `${Math.floor(ahead / 3_600_000)} giờ nữa`;
    if (ahead < 7 * 86_400_000) return `${Math.floor(ahead / 86_400_000)} ngày nữa`;
    return formatDate(d);
  }
  const sec = Math.floor(diffMs / 1000);
  if (sec < 45) return "vừa xong";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} phút trước`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} giờ trước`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "hôm qua";
  if (days < 30) return `${days} ngày trước`;
  if (days < 365) return `${Math.floor(days / 30)} tháng trước`;
  return formatDate(d);
}

/** Shorten a long email/name for chips: "nguyen…@gmail.com". */
export function truncate(s: string, max = 24): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}
