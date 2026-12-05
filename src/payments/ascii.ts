/**
 * Vietnamese → ASCII transliteration.
 *
 * VNPay, MoMo and PayOS reject (or mangle) non-ASCII characters in order info /
 * descriptions, so every payment order must be passed through `toAscii()` first.
 */

const FROM =
  "àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ" +
  "ÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ";

const TO =
  "aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiooooooooooooooooouuuuuuuuuuuyyyyyd" +
  "AAAAAAAAAAAAAAAAAEEEEEEEEEEEIIIOOOOOOOOOOOOOOOOOUUUUUUUUUUUYYYYYD";

const MAP: Record<string, string> = {};
for (let i = 0; i < FROM.length; i++) MAP[FROM[i]] = TO[i] ?? "";

/** Equivalent to JS `\s` (includes NBSP, en/em space, line separators). */
const RE_SPACE = /[\s\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;
/** ASCII control characters. */
const RE_CONTROL = /[\u0000-\u001f\u007f]+/g;
/** Locale markers left over from `toUpperCase()` (e.g. "i\u0307"). */
const RE_MARK = /[\u0300-\u036f]/g;

function normalizeChar(ch: string): string {
  const mapped = MAP[ch];
  if (mapped !== undefined) return mapped;
  // Any other accented Latin letter (é in "café", ñ, ç, ...) → base letter via NFD.
  if (ch.charCodeAt(0) < 0x80) return ch;
  const decomposed = ch.normalize("NFD").replace(RE_MARK, "");
  return decomposed.replace(/[^\x20-\x7e]/g, "");
}

/** Convert a string to printable ASCII: removes Vietnamese diacritics (đ→d, Đ→D) and non-ASCII. */
export function toAscii(s: string): string {
  let out = "";
  for (const ch of s) out += normalizeChar(ch);
  return out.normalize("NFC");
}

/**
 * Collapse whitespace, strip control characters and cut to `maxLength` characters.
 * Every payment provider has a length cap on order info — never truncate the code.
 */
export function toAsciiClean(s: string, maxLength?: number): string {
  const clean = toAscii(s).replace(RE_CONTROL, " ").replace(RE_SPACE, " ").trim();
  if (maxLength === undefined || clean.length <= maxLength) return clean;
  return clean.slice(0, maxLength).trim();
}

/** True when the string is pure printable ASCII (0x20..0x7e). */
export function isAscii(s: string): boolean {
  return /^[\x20-\x7e]*$/.test(s);
}
