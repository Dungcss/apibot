/**
 * Cryptographic helpers (Node built-ins only).
 *
 * - `sha256Hex` / `hmacSha256` for API-key hashing and webhook signatures.
 * - `encryptSecret` / `decryptSecret` for provider keys stored at rest:
 *   AES-256-GCM, key = scrypt(ENCRYPTION_KEY, static salt, 32 bytes) cached in memory.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync } from "node:crypto";
import { env } from "@/lib/env";

export type HmacEncoding = "hex" | "base64" | "base64url";

/** Lowercase hex SHA-256 of a UTF-8 string. */
export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export function sha256HexBuffer(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** HMAC-SHA256 of `data` (UTF-8) with `secret`. Default encoding: hex. */
export function hmacSha256(secret: string, data: string, encoding: HmacEncoding = "hex"): string {
  return createHmac("sha256", secret).update(data, "utf8").digest(encoding);
}

/** Constant-time comparison of two UTF-8 strings (works for different lengths). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return ha.equals(hb) && a.length === b.length;
}

// ---------------------------------------------------------------------------
// AES-256-GCM secret encryption
// ---------------------------------------------------------------------------

const ENC_VERSION = "v1";
const ENC_SALT = "apibot-secret-encryption-v1";
const IV_LEN = 12;
const TAG_LEN = 16;

const keyCache = new Map<string, Buffer>();

function deriveEncKey(master: string): Buffer {
  const cached = keyCache.get(master);
  if (cached) return cached;
  const key = scryptSync(master, ENC_SALT, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  keyCache.set(master, key);
  return key;
}

/**
 * Encrypt a UTF-8 secret. Output format: `v1:<base64(iv | tag | ciphertext)>`.
 * `master` defaults to `env.ENCRYPTION_KEY` (which falls back to AUTH_SECRET).
 */
export function encryptSecret(plain: string, master?: string): string {
  const key = deriveEncKey(master ?? env.ENCRYPTION_KEY);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_VERSION}:${Buffer.concat([iv, tag, ct]).toString("base64")}`;
}

/** Decrypt a value produced by `encryptSecret`. Throws if the payload or key is wrong. */
export function decryptSecret(payload: string, master?: string): string {
  const key = deriveEncKey(master ?? env.ENCRYPTION_KEY);
  const sep = payload.indexOf(":");
  if (sep < 0) throw new Error("Giá trị mã hoá không hợp lệ");
  const version = payload.slice(0, sep);
  if (version !== ENC_VERSION) throw new Error(`Phiên bản mã hoá không hỗ trợ: ${version}`);
  const buf = Buffer.from(payload.slice(sep + 1), "base64");
  if (buf.length < IV_LEN + TAG_LEN) throw new Error("Giá trị mã hoá không hợp lệ");
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/** True when `value` looks like something produced by `encryptSecret`. */
export function isEncryptedSecret(value: string): boolean {
  return typeof value === "string" && value.startsWith(`${ENC_VERSION}:`);
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

/** URL-safe random token (base64url), `bytes` of entropy (default 32 → 43 chars). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Random hex string of `bytes` bytes (default 16 → 32 chars). */
export function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString("hex");
}

/** Base32-like code (no 0/1/I/O) used for payment/transfer codes. */
export function randomCode(length = 6): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const buf = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[buf[i]! % alphabet.length];
  return out;
}
