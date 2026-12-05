/**
 * Server-only environment reader.
 *
 * Never import this file from a "use client" component: it exposes secrets.
 * The client may only see `NEXT_PUBLIC_*` values.
 *
 * With `noUncheckedIndexedAccess` disabled we read `process.env` lazily on
 * every access, so scripts that load `.env*` files after import still work.
 */

const DEFAULT_DATABASE_URL = "postgres://apibot:apibot@localhost:5432/apibot";
const DEFAULT_APP_URL = "http://localhost:3000";
const DEFAULT_APP_NAME = "APIBot";
const PLACEHOLDER_SECRET = "change-me-to-a-long-random-string";

/** Trimmed, non-empty env value or undefined. */
function str(key: string): string | undefined {
  const v = process.env[key];
  if (v === undefined) return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function num(key: string, fallback: number): number {
  const v = str(key);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(key: string, fallback = false): boolean {
  const v = str(key)?.toLowerCase();
  if (v === undefined) return fallback;
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Throws in production when a signing secret is still the example value. */
function signingSecret(): string {
  const s = str("AUTH_SECRET");
  if (s && s !== PLACEHOLDER_SECRET) return s;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "[env] AUTH_SECRET chưa được cấu hình (hoặc vẫn là giá trị mẫu). Hãy đặt AUTH_SECRET dài, ngẫu nhiên.",
    );
  }
  // Dev/sandbox fallback: deterministic so sessions survive restarts.
  return "apibot-dev-insecure-auth-secret-do-not-use-in-production";
}

export const env = {
  get NODE_ENV(): string {
    return process.env.NODE_ENV ?? "development";
  },
  get isProduction(): boolean {
    return process.env.NODE_ENV === "production";
  },

  // ---------- App ----------
  get APP_NAME(): string {
    return str("APP_NAME") ?? DEFAULT_APP_NAME;
  },
  /** Public base URL, no trailing slash. */
  get APP_URL(): string {
    const raw = str("NEXT_PUBLIC_APP_URL") ?? str("APP_URL") ?? DEFAULT_APP_URL;
    return raw.replace(/\/+$/, "");
  },

  // ---------- Database ----------
  get DATABASE_URL(): string {
    return str("DATABASE_URL") ?? DEFAULT_DATABASE_URL;
  },
  get TEST_DATABASE_URL(): string | undefined {
    return str("TEST_DATABASE_URL");
  },

  // ---------- Security ----------
  /** HS256 key for session JWTs. */
  get AUTH_SECRET(): string {
    return signingSecret();
  },
  /** AES key material for encrypting provider secrets at rest (defaults to AUTH_SECRET). */
  get ENCRYPTION_KEY(): string {
    return str("ENCRYPTION_KEY") ?? signingSecret();
  },

  // ---------- Upstream providers ----------
  /** OpenAI-compatible base URL. Defaults to api.dulaa.vn/v1 and normalises bare api.dulaa.vn. */
  get OPENAI_BASE_URL(): string {
    const raw = (str("OPENAI_BASE_URL") ?? "https://api.dulaa.vn/v1").replace(/\/+$/, "");
    if (/^https?:\/\/api\.dulaa\.vn$/i.test(raw)) return `${raw}/v1`;
    return raw;
  },
  get OPENAI_API_KEY(): string | undefined {
    return str("OPENAI_API_KEY");
  },
  get ANTHROPIC_API_KEY(): string | undefined {
    return str("ANTHROPIC_API_KEY");
  },
  get GEMINI_API_KEY(): string | undefined {
    return str("GEMINI_API_KEY");
  },
  get ANTHROPIC_BASE_URL(): string {
    return (str("ANTHROPIC_BASE_URL") ?? "https://api.anthropic.com").replace(/\/+$/, "");
  },
  get GEMINI_BASE_URL(): string {
    return (str("GEMINI_BASE_URL") ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  },

  // ---------- Gateway tuning ----------
  get GATEWAY_TIMEOUT_MS(): number {
    return num("GATEWAY_TIMEOUT_MS", 120_000);
  },
  /** When true, requests are metered + logged but credits are not debited (demos, load tests). */
  get BILLING_DISABLED(): boolean {
    return bool("BILLING_DISABLED", false);
  },

  // ---------- Payments ----------
  get VNPAY_TMN_CODE(): string | undefined {
    return str("VNPAY_TMN_CODE");
  },
  get VNPAY_HASH_SECRET(): string | undefined {
    return str("VNPAY_HASH_SECRET");
  },
  get VNPAY_URL(): string {
    return str("VNPAY_URL") ?? "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html";
  },

  get MOMO_PARTNER_CODE(): string | undefined {
    return str("MOMO_PARTNER_CODE");
  },
  get MOMO_ACCESS_KEY(): string | undefined {
    return str("MOMO_ACCESS_KEY");
  },
  get MOMO_SECRET_KEY(): string | undefined {
    return str("MOMO_SECRET_KEY");
  },
  get MOMO_URL(): string {
    return str("MOMO_URL") ?? "https://test-payment.momo.vn/v2/gateway/api/create";
  },

  get PAYOS_CLIENT_ID(): string | undefined {
    return str("PAYOS_CLIENT_ID");
  },
  get PAYOS_API_KEY(): string | undefined {
    return str("PAYOS_API_KEY");
  },
  get PAYOS_CHECKSUM_KEY(): string | undefined {
    return str("PAYOS_CHECKSUM_KEY");
  },

  get SEPAY_WEBHOOK_SECRET(): string | undefined {
    return str("SEPAY_WEBHOOK_SECRET");
  },
  get SEPAY_BANK_ACCOUNT(): string | undefined {
    return str("SEPAY_BANK_ACCOUNT");
  },
  get SEPAY_BANK_NAME(): string | undefined {
    return str("SEPAY_BANK_NAME");
  },
  get SEPAY_ACCOUNT_HOLDER(): string | undefined {
    return str("SEPAY_ACCOUNT_HOLDER");
  },
} as const;

export type ProviderId = "openai" | "anthropic" | "gemini";

export type ProviderKey = {
  provider: ProviderId;
  /** `undefined` when the key is not configured — the adapter should then report "not configured". */
  apiKey: string | undefined;
  baseUrl: string;
  /** true when enough config exists to call the upstream. */
  configured: boolean;
};

/** Upstream provider credentials (server-side only). */
export function providerKeys(): Record<ProviderId, ProviderKey> {
  const openai = env.OPENAI_API_KEY;
  const anthropic = env.ANTHROPIC_API_KEY;
  const gemini = env.GEMINI_API_KEY;
  return {
    openai: { provider: "openai", apiKey: openai, baseUrl: env.OPENAI_BASE_URL, configured: Boolean(openai) },
    anthropic: {
      provider: "anthropic",
      apiKey: anthropic,
      baseUrl: env.ANTHROPIC_BASE_URL,
      configured: Boolean(anthropic),
    },
    gemini: { provider: "gemini", apiKey: gemini, baseUrl: env.GEMINI_BASE_URL, configured: Boolean(gemini) },
  };
}

/** Convenience: credentials for one upstream provider. */
export function providerKey(provider: ProviderId): ProviderKey {
  return providerKeys()[provider];
}

/** Redacted view for admin pages: never return the raw key. */
export function maskedKey(key: string | undefined): string {
  if (!key) return "chưa cấu hình";
  if (key.length <= 8) return "••••" + key.slice(-2);
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}
