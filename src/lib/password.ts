/**
 * Password hashing with scrypt (Node built-in crypto, no deps).
 *
 * Format: `scrypt$N$r$p$salt$hash` where salt/hash are base64.
 * Defaults: N=16384 (2^14), r=8, p=1, 64-byte derived key, 16-byte salt.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

const N = 16_384;
const R = 8;
const P = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;

/** scrypt memory = 128 * N * r bytes = 16 MiB at defaults; Node's default maxmem (32 MiB) is too tight. */
const MAX_MEM = 64 * 1024 * 1024;

function scrypt(password: string, salt: Buffer, keyLen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password.normalize("NFKC"), salt, keyLen, opts, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

export async function hashPassword(pw: string): Promise<string> {
  if (typeof pw !== "string" || pw.length === 0) throw new Error("Mật khẩu không được để trống");
  const salt = randomBytes(SALT_LEN);
  const hash = await scrypt(pw, salt, KEY_LEN, { N, r: R, p: P, maxmem: MAX_MEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

/**
 * Verify a password against a stored hash. Never throws on malformed input —
 * returns false (so a corrupt row can't crash the login route).
 */
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  try {
    if (typeof pw !== "string" || typeof stored !== "string") return false;
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
    if (n <= 1 || n > 1_048_576 || r <= 0 || p <= 0) return false;
    const salt = Buffer.from(parts[4], "base64");
    const expected = Buffer.from(parts[5], "base64");
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = await scrypt(pw, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: Math.max(MAX_MEM, 128 * n * r * 2),
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Minimum password policy used by signUp (and the UI). */
export const PASSWORD_MIN_LENGTH = 8;

export function validatePassword(pw: string): { ok: true } | { ok: false; message: string } {
  if (typeof pw !== "string" || pw.length < PASSWORD_MIN_LENGTH) {
    return { ok: false, message: `Mật khẩu phải có ít nhất ${PASSWORD_MIN_LENGTH} ký tự` };
  }
  if (pw.length > 200) return { ok: false, message: "Mật khẩu quá dài (tối đa 200 ký tự)" };
  if (!/[a-zA-Z]/.test(pw)) return { ok: false, message: "Mật khẩu cần có ít nhất một chữ cái" };
  return { ok: true };
}
