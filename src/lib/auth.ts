/**
 * Authentication & authorization (server-only).
 *
 * - Users: scrypt password hashes (`password.ts`), session cookie carrying an
 *   HS256 JWT signed with AUTH_SECRET (`jose`).
 * - Cookie `apibot_session`, 7-day expiry, payload `{ uid, role, ver }`.
 * - API keys for the gateway: bearer `ak_live_<8 hex>_<32 hex>`; only the
 *   SHA-256 of the full key is stored, plus the `ak_live_xxxxxxxx` prefix.
 *
 * This module reads cookies via `next/headers`, so it must only be used from
 * server components, server actions and route handlers.
 */
import { randomBytes } from "node:crypto";
import * as React from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { SignJWT, jwtVerify } from "jose";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db/client";
import * as t from "@/db/schema";
import { env } from "@/lib/env";
import { hmacSha256, sha256Hex, randomCode, randomHex } from "@/lib/crypto";
import { hashPassword, verifyPassword, validatePassword } from "@/lib/password";
import { SIGNUP_BONUS_CREDITS } from "@/lib/plans";
import { maybeRolloverUser } from "@/lib/credits";
import type { AuthUser } from "@/lib/types";

const memoizePerRequest =
  typeof React.cache === "function"
    ? React.cache
    : <T extends (...args: never[]) => unknown>(fn: T): T => fn;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SESSION_COOKIE = "apibot_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const JWT_ISSUER = "apibot";
const JWT_AUDIENCE = "apibot-session";

/** Vietnamese error when credentials are wrong (spec-locked text). */
export const INVALID_CREDENTIALS = "Email hoặc mật khẩu không đúng";

/** Well-formed scrypt hash used to burn the same CPU on unknown emails. */
const DUMMY_HASH =
  "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$" +
  "0c1f4e0c1d8f6c1b7a6f5e4d3c2b1a0908070605040302010010203040506070809a8b7c6d5e4f3021120f3e4d5c6b7a90817263f5e4d3c2b1a0";

// ---------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------

export type SessionPayload = { uid: string; role: "user" | "admin"; ver: number };

/** Sign a session JWT. Pure (no cookies) — used by createSession and tests. */
export async function signSessionToken(
  payload: SessionPayload,
  opts: { expiresInSeconds?: number; secret?: string } = {},
): Promise<string> {
  const secret = new TextEncoder().encode(opts.secret ?? env.AUTH_SECRET);
  const ttl = opts.expiresInSeconds ?? SESSION_TTL_SECONDS;
  return new SignJWT({ uid: payload.uid, role: payload.role, ver: payload.ver })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttl)
    .sign(secret);
}

/** Verify a session JWT. Returns null for expired/invalid tokens. */
export async function verifySessionToken(
  token: string,
  opts: { secret?: string } = {},
): Promise<SessionPayload | null> {
  try {
    const secret = new TextEncoder().encode(opts.secret ?? env.AUTH_SECRET);
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const uid = payload.uid;
    const role = payload.role;
    const ver = payload.ver;
    if (typeof uid !== "string" || (role !== "user" && role !== "admin") || typeof ver !== "number") return null;
    return { uid, role, ver };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// User mapping
// ---------------------------------------------------------------------------

/** Map a DB user row to the shared `AuthUser` shape used across the app. */
export function toAuthUser(u: t.User): AuthUser {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    plan: u.plan,
    planRenewsAt: u.planRenewsAt ? u.planRenewsAt.toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Session cookie lifecycle (server actions / route handlers only)
// ---------------------------------------------------------------------------

async function setSessionCookie(token: string, maxAge = SESSION_TTL_SECONDS): Promise<void> {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: env.isProduction,
    path: "/",
    maxAge,
  });
}

/** Issue a signed session for `userId` and set the cookie. */
export async function createSession(userId: string, role: "user" | "admin"): Promise<void> {
  const [row] = await db
    .select({ ver: t.users.sessionVersion })
    .from(t.users)
    .where(eq(t.users.id, userId))
    .limit(1);
  if (!row) throw new Error("Không tìm thấy người dùng");
  const token = await signSessionToken({ uid: userId, role, ver: row.ver });
  await setSessionCookie(token);

  // Best-effort audit/revocation row; the JWT remains the primary mechanism.
  try {
    const h = await headers();
    await db.insert(t.sessions).values({
      userId,
      tokenHash: sha256Hex(token),
      userAgent: h.get("user-agent")?.slice(0, 400) ?? null,
      ip: h.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 100) ?? null,
      expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
    });
  } catch (err) {
    console.warn("[auth] không ghi được session audit:", err instanceof Error ? err.message : err);
  }

  // Housekeeping: drop expired session rows occasionally (cheap, no await).
  void db
    .delete(t.sessions)
    .where(sql`${t.sessions.expiresAt} < now()`)
    .catch(() => undefined);
}

/** Clear the session cookie (logout) and mark the audit session row revoked. */
export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    try {
      await db
        .update(t.sessions)
        .set({ revokedAt: new Date() })
        .where(and(eq(t.sessions.tokenHash, sha256Hex(token)), isNull(t.sessions.revokedAt)));
    } catch {
      /* best-effort audit revocation */
    }
  }
  jar.delete(SESSION_COOKIE);
}

/** Read + verify the current session; returns the fresh user row or null. */
export const getSessionUser = memoizePerRequest(async (): Promise<AuthUser | null> => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const payload = await verifySessionToken(token);
  if (!payload) return null;

  const tokenHash = sha256Hex(token);
  const [[user], [sessionAudit]] = await Promise.all([
    db.select().from(t.users).where(eq(t.users.id, payload.uid)).limit(1),
    db
      .select({ revokedAt: t.sessions.revokedAt })
      .from(t.sessions)
      .where(eq(t.sessions.tokenHash, tokenHash))
      .limit(1),
  ]);
  if (!user) return null;
  if (sessionAudit?.revokedAt) return null;
  if (user.status !== "active") return null;
  // Revocation: password change / role change / suspend bumps session_version.
  if (user.sessionVersion !== payload.ver) return null;
  if (user.role !== payload.role) return null;

  // Cheap single-user plan-cycle rollover (one UPDATE only when due).
  await maybeRolloverUser(user);
  return toAuthUser(user);
});

/** Safe `next` path (relative, no protocol-relative "//", no backslashes or control chars). */
function safeNext(next: string | undefined): string {
  if (!next) return "/dashboard";
  const trimmed = next.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return "/dashboard";
  }
  return trimmed;
}

/**
 * `PageProps.searchParams` (Next 15 gives a Promise; older callers pass an
 * object) → the validated `next` path.
 */
export async function nextPathFrom(
  searchParams?: Record<string, string | string[] | undefined> | Promise<Record<string, string | string[] | undefined>>,
): Promise<string> {
  if (!searchParams) return "/dashboard";
  const sp = await searchParams;
  const raw = sp.next;
  const next = Array.isArray(raw) ? raw[0] : raw;
  return safeNext(next);
}

/** Require a signed-in user; otherwise redirect to the login page. */
export async function requireUser(next?: string): Promise<AuthUser> {
  const user = await getSessionUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(safeNext(next))}`);
  return user;
}

/** Require an admin; non-signed-in → login, signed-in non-admin → dashboard. */
export async function requireAdmin(): Promise<AuthUser> {
  const user = await getSessionUser();
  if (!user) redirect(`/login?next=${encodeURIComponent("/admin")}`);
  if (user.role !== "admin") redirect("/dashboard");
  return user;
}

// ---------------------------------------------------------------------------
// API keys (gateway auth, no cookies)
// ---------------------------------------------------------------------------

export const API_KEY_RE = /^ak_live_([0-9a-f]{8})_([0-9a-f]{32})$/;

export type GeneratedApiKey = { key: string; prefix: string; hash: string };

/** Parse a bearer token into its prefix + secret. Returns null if malformed. */
export function parseApiKey(key: string): { prefix: string; secret: string } | null {
  const m = API_KEY_RE.exec(key.trim());
  if (!m) return null;
  return { prefix: `ak_live_${m[1]}`, secret: m[2]! };
}

/**
 * Optional pepper: set API_KEY_PEPPER to bind hashes to this deployment.
 * Unset (default) → plain SHA-256 of the key, exactly as specified.
 */
function pepper(): string {
  return process.env.API_KEY_PEPPER ?? "";
}

function apiKeyHash(key: string): string {
  const p = pepper();
  return p ? hmacSha256(p, key) : sha256Hex(key);
}

/** Create a new `ak_live_<8 hex prefix>_<32 hex secret>` key; `hash` = sha256/hmac of the FULL key. */
export function generateApiKey(): GeneratedApiKey {
  const prefixHex = randomBytes(4).toString("hex"); // 8 hex chars
  const secret = randomBytes(16).toString("hex"); // 32 hex chars
  const prefix = `ak_live_${prefixHex}`;
  const key = `${prefix}_${secret}`;
  return { key, prefix, hash: apiKeyHash(key) };
}

/** Create + persist a new API key for a user. Returns the plaintext key (show once). */
export async function createApiKey(userId: string, name = "Default"): Promise<GeneratedApiKey & { id: string }> {
  const last = await db
    .select({ n: sql<string>`count(*)` })
    .from(t.apiKeys)
    .where(and(eq(t.apiKeys.userId, userId), isNull(t.apiKeys.revokedAt)));
  const count = Number(last[0]?.n ?? 0);
  if (count >= 20) throw new Error("Bạn đã đạt giới hạn 20 API key. Hãy thu hồi bớt trước khi tạo mới.");

  const gen = generateApiKey();
  const [row] = await db
    .insert(t.apiKeys)
    .values({ userId, name: name.trim().slice(0, 60) || "Default", prefix: gen.prefix, keyHash: gen.hash })
    .returning({ id: t.apiKeys.id });
  if (!row) throw new Error("Không tạo được API key");
  return { id: row.id, ...gen };
}

/** Revoke an API key owned by `userId` (id or explicit ownership check). Returns true if revoked. */
export async function revokeApiKey(userId: string, keyId: string): Promise<boolean> {
  const rows = await db
    .update(t.apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(t.apiKeys.id, keyId), eq(t.apiKeys.userId, userId), isNull(t.apiKeys.revokedAt)))
    .returning({ id: t.apiKeys.id });
  return rows.length > 0;
}

/** List keys for the dashboard (never includes hashes or plaintext). */
export async function listApiKeys(userId: string): Promise<import("@/lib/types").ApiKeyRow[]> {
  const rows = await db
    .select({
      id: t.apiKeys.id,
      name: t.apiKeys.name,
      prefix: t.apiKeys.prefix,
      lastUsedAt: t.apiKeys.lastUsedAt,
      revokedAt: t.apiKeys.revokedAt,
      createdAt: t.apiKeys.createdAt,
    })
    .from(t.apiKeys)
    .where(eq(t.apiKeys.userId, userId))
    .orderBy(sql`${t.apiKeys.createdAt} desc`);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  }));
}

export type ApiKeyAuth = { user: AuthUser; keyId: string };

/**
 * Authenticate a gateway request from its bearer token.
 * Returns null when the token is malformed, unknown, revoked, or the user is
 * not active. `last_used_at` is refreshed at most once per 60 s (best-effort).
 */
export async function authenticateApiKey(bearer: string): Promise<ApiKeyAuth | null> {
  if (!bearer) return null;
  const key = bearer.trim();
  if (!parseApiKey(key)) return null;

  const hash = apiKeyHash(key);
  const [row] = await db
    .select({
      keyId: t.apiKeys.id,
      accountStatus: t.users.status,
      user: t.users,
    })
    .from(t.apiKeys)
    .innerJoin(t.users, eq(t.users.id, t.apiKeys.userId))
    .where(and(eq(t.apiKeys.keyHash, hash), isNull(t.apiKeys.revokedAt)))
    .limit(1);
  if (!row) return null;
  if (row.accountStatus !== "active") return null;
  if (row.user.status !== "active") return null;

  await maybeRolloverUser(row.user);

  db.update(t.apiKeys)
    .set({ lastUsedAt: new Date() })
    .where(and(eq(t.apiKeys.id, row.keyId), sql`(${t.apiKeys.lastUsedAt} is null or ${t.apiKeys.lastUsedAt} < now() - interval '60 seconds')`))
    .catch((err: unknown) => {
      console.warn("[auth] last_used_at update failed:", err instanceof Error ? err.message : err);
    });

  return { user: toAuthUser(row.user), keyId: row.keyId };
}

// ---------------------------------------------------------------------------
// Email + sign up / sign in
// ---------------------------------------------------------------------------

export function normalizeEmail(email: string): string {
  return String(email ?? "").trim().toLowerCase();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Sign up a new user:
 *  - role "user", plan "free", plan_credits 0, credit_balance SIGNUP_BONUS_CREDITS
 *  - a `grant` ledger row for the bonus
 *  - a starter API key named "Default" (returned in plaintext ONCE)
 * Does NOT create a session — the caller decides (some flows require login).
 *
 * Email uniqueness is race-safe: the insert is wrapped in `onConflictDoNothing`
 * on the lower(email) unique index.
 */
export async function signUp(input: { email: string; name: string; password: string }): Promise<{
  user: AuthUser;
  firstApiKey: string;
}> {
  const email = normalizeEmail(input.email);
  const name = String(input.name ?? "").trim().slice(0, 80);
  if (!EMAIL_RE.test(email)) throw new Error("Email không hợp lệ");
  if (name.length < 2) throw new Error("Họ tên phải có ít nhất 2 ký tự");
  const pwCheck = validatePassword(input.password);
  if (!pwCheck.ok) throw new Error(pwCheck.message);

  const passwordHash = await hashPassword(input.password);

  const created = await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(t.users)
      .values({
        email,
        name,
        passwordHash,
        role: "user",
        plan: "free",
        planCredits: "0",
        creditBalance: String(SIGNUP_BONUS_CREDITS),
        status: "active",
      })
      .onConflictDoNothing()
      .returning();
    if (!user) return null;

    await tx.insert(t.usageLedger).values({
      userId: user.id,
      kind: "grant",
      credits: String(SIGNUP_BONUS_CREDITS),
      source: "balance",
      description: "Thưởng đăng ký",
    });

    const gen = generateApiKey();
    await tx.insert(t.apiKeys).values({
      userId: user.id,
      name: "Default",
      prefix: gen.prefix,
      keyHash: gen.hash,
    });
    return { user, apiKey: gen.key };
  });

  if (!created) throw new Error("Email này đã được sử dụng");
  return { user: toAuthUser(created.user), firstApiKey: created.apiKey };
}

/**
 * Sign in with email + password. Throws `Error("Email hoặc mật khẩu không đúng")`
 * on any failure (unknown email, wrong password, suspended account).
 * Does NOT set the cookie — call `createSession` afterwards.
 */
export async function signIn(email: string, password: string): Promise<AuthUser> {
  const normalized = normalizeEmail(email);
  const [user] = await db.select().from(t.users).where(sql`lower(${t.users.email}) = ${normalized}`).limit(1);
  if (!user) {
    // Constant-ish time: still run a scrypt to avoid trivial user enumeration.
    await verifyPassword(typeof password === "string" ? password : "", DUMMY_HASH);
    throw new Error(INVALID_CREDENTIALS);
  }
  const ok = await verifyPassword(password, user.passwordHash);
  if (!ok) throw new Error(INVALID_CREDENTIALS);
  if (user.status !== "active") throw new Error(INVALID_CREDENTIALS);
  return toAuthUser(user);
}

/** Full server-action helper: verify + set cookie. Returns the user. */
export async function signInWithSession(email: string, password: string): Promise<AuthUser> {
  const user = await signIn(email, password);
  await createSession(user.id, user.role);
  return user;
}

/** Change password: verifies the old one, bumps `session_version` (revokes other sessions). */
export async function changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
  const pwCheck = validatePassword(newPassword);
  if (!pwCheck.ok) throw new Error(pwCheck.message);
  const [user] = await db.select().from(t.users).where(eq(t.users.id, userId)).limit(1);
  if (!user) throw new Error("Không tìm thấy người dùng");
  if (!(await verifyPassword(currentPassword, user.passwordHash))) throw new Error("Mật khẩu hiện tại không đúng");
  const hash = await hashPassword(newPassword);
  await db
    .update(t.users)
    .set({ passwordHash: hash, sessionVersion: sql`${t.users.sessionVersion} + 1`, updatedAt: new Date() })
    .where(eq(t.users.id, userId));
  // Re-issue the current session so the caller is not logged out.
  await createSession(userId, user.role);
}

/** Update display name. */
export async function updateProfile(userId: string, patch: { name?: string }): Promise<void> {
  const name = patch.name?.trim();
  if (name !== undefined && name.length < 2) throw new Error("Họ tên phải có ít nhất 2 ký tự");
  await db
    .update(t.users)
    .set({ ...(name !== undefined ? { name: name.slice(0, 80) } : {}), updatedAt: new Date() })
    .where(eq(t.users.id, userId));
}

/** Generate a unique-ish payment/transfer code: "ABP-XXXXXX". */
export function newPaymentCode(): string {
  return `ABP-${randomCode(6)}`;
}

/** Random identifier for demo/generated data (kept out of hot paths). */
export function randomId(): string {
  return randomHex(16);
}

/**
 * Convenience re-exports so UI pages can import everything data-ish from
 * "@/lib/auth" (the canonical home for these is "@/lib/credits").
 */
export { listRequestLogs, getUsageSummary } from "@/lib/credits";
