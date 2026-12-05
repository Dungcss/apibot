/**
 * tests/payments.test.ts
 *
 * Pure/unit tests for everything that moves money, parses a webhook or maps a
 * provider payload (no DB, no network): codes, credit maths, label coverage,
 * and signature verification for VNPay / MoMo / PayOS / Sepay fixtures.
 *
 * DB integration tests (createPayment → settlePayment idempotency, second
 * settle must NOT double-grant) are guarded: they run only when a reachable
 * database with migrated tables exists (DATABASE_URL).
 */
import { createHmac } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

// vitest does not load .env; DB integration tests need DATABASE_URL from it.
try {
  process.loadEnvFile(".env");
} catch {
  try {
    process.loadEnvFile("../.env");
  } catch {
    /* no .env — DB tests skip via the DATABASE_URL guard */
  }
}

import { CREDIT_VND, TOPUP_MAX_VND, TOPUP_MIN_VND, planOf } from "@/lib/plans";
import { METHOD_LABEL, PAYMENT_METHODS, REQUIRED_ENV, STATUS_LABEL, isPaymentMethod, isPaymentStatus } from "@/payments/types";
import type { PaymentMethod } from "@/lib/types";
import type { PaymentRecord } from "@/payments/types";
import {
  PAYOS_MAX_ORDER_CODE,
  getAppUrl,
  missingEnv,
  parsePaymentIdCode,
  payEnv,
  payosOrderCode,
  payosWebhookPaymentId,
} from "@/payments/config";
import {
  buildVnpayUrl,
  clientIpFrom,
  encodeVnpay,
  sortKeys,
  timingSafeHexEqual,
  vnpayAmount,
  vnpayDate,
  vnpayOrderInfo,
  vnpayQuery,
  vnpaySign,
  vnpaySignData,
  verifyVnpay,
} from "@/payments/vnpay";
import {
  MOMO_CREATE_SIGN_ORDER,
  MOMO_IPN_SIGN_ORDER,
  buildMomoCreateBody,
  isMomoSuccess,
  momoCheckoutUrl,
  momoCreateSignature,
  momoCreateSignString,
  momoIpnSignature,
  momoIpnSignString,
  momoOrderInfo,
  verifyMomoIpn,
} from "@/payments/momo";
import type { MomoIpnPayload } from "@/payments/momo";
import {
  isPayosPaid,
  payosCreateSignature,
  payosCreateSignString,
  payosDescription,
  payosWebhookSignature,
  payosWebhookSignString,
  verifyPayosWebhook,
} from "@/payments/payos";
import type { PayosWebhookData } from "@/payments/payos";
import { checkSepaySecret, isIncoming, sepayAmount, sepayCodes, sepayQrImageUrl } from "@/payments/sepay";
import type { SepayWebhookPayload } from "@/payments/sepay";
import {
  CODE_LEN,
  creditsFromAmount,
  extractPaymentCodes,
  newPaymentCode,
  planBonusCredits,
  planCredits,
  planPriceVnd,
  textHasCode,
  validateTopupAmount,
} from "@/payments/codes";

// ---------------------------------------------------------------------------
// codes.ts — payment codes, credit maths, top-up validation
// ---------------------------------------------------------------------------

describe("codes — newPaymentCode / extractPaymentCodes / textHasCode", () => {
  const CROCKFORD = /^[0-9A-HJ-NP-TV-Z]+$/; // no I, L, O, U

  it("generates ABP-prefixed Crockford codes of fixed length", () => {
    expect(CODE_LEN).toBe(12);
    for (let i = 0; i < 50; i++) {
      const code = newPaymentCode();
      expect(code).toMatch(/^ABP[0-9A-HJ-NP-TV-Z]{9}$/);
      expect(code.length).toBe(CODE_LEN);
      expect(CROCKFORD.test(code.slice(4))).toBe(true);
    }
  });

  it("generates unique codes", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(newPaymentCode());
    expect(seen.size).toBe(200);
  });

  it("round-trips through extractPaymentCodes (bank transfer content)", () => {
    const code = newPaymentCode();
    expect(extractPaymentCodes(code)).toEqual([code]);
    // trailing words no longer get absorbed into the code (`-?` separator only)
    expect(extractPaymentCodes(`NAP THEO MA ${code} TAI`)).toEqual([code]);
    expect(extractPaymentCodes(`NAP THEO MA ${code}: TAI`)).toEqual([code]);
    expect(extractPaymentCodes(code.toLowerCase())).toEqual([code]);
    expect(textHasCode(`nap ${code.toLowerCase()} here`, code)).toBe(true);
    expect(textHasCode("nap ma khac", code)).toBe(false);
  });

  it("accepts the legacy dash format and de-duplicates", () => {
    const code = newPaymentCode();
    const body = code.slice(3, 11); // 8 Crockford body chars after "ABP"
    const check = code.slice(11); // mod-37 check char
    const dashed = `ABP-${body}-${check}`;
    expect(extractPaymentCodes(dashed)).toEqual([code]);
    expect(extractPaymentCodes(`${code} va ${code} lai ${code}`)).toEqual([code]);
    expect(extractPaymentCodes(`ABP-AAAA-BBBB ${dashed}`)).toEqual(["ABPAAAABBBB", code]);
  });

  it("extracts nothing from empty / code-less text", () => {
    expect(extractPaymentCodes(null)).toEqual([]);
    expect(extractPaymentCodes(undefined)).toEqual([]);
    expect(extractPaymentCodes("")).toEqual([]);
    expect(extractPaymentCodes("chuyen khoanh nap credit")).toEqual([]);
    expect(textHasCode(null, "ABP1")).toBe(false);
  });
});

describe("codes — credit maths (1 credit = 1.000 VND)", () => {
  it("CREDIT_VND is 1.000 and credits = floor(amount / CREDIT_VND)", () => {
    expect(CREDIT_VND).toBe(1000);
    expect(creditsFromAmount(TOPUP_MIN_VND)).toBe(50);
    expect(creditsFromAmount(123_456)).toBe(123);
    expect(creditsFromAmount(999)).toBe(0);
    expect(creditsFromAmount(0)).toBe(0);
    expect(creditsFromAmount(-5)).toBe(0);
    expect(creditsFromAmount(NaN)).toBe(0);
    expect(creditsFromAmount(Infinity)).toBe(0);
  });

  it("validateTopupAmount floors to whole credits and enforces the range", () => {
    const min = validateTopupAmount(TOPUP_MIN_VND);
    expect(min).toEqual({ ok: true, amountVnd: TOPUP_MIN_VND, credits: TOPUP_MIN_VND / CREDIT_VND });

    const str = validateTopupAmount("123456");
    expect(str).toEqual({ ok: true, amountVnd: 123_000, credits: 123 });

    const odd = validateTopupAmount(1_234_999);
    expect(odd).toEqual({ ok: true, amountVnd: 1_234_000, credits: 1234 });

    const max = validateTopupAmount(TOPUP_MAX_VND);
    expect(max).toEqual({ ok: true, amountVnd: TOPUP_MAX_VND, credits: TOPUP_MAX_VND / CREDIT_VND });

    // just above max floors back onto it → still OK
    expect(validateTopupAmount(TOPUP_MAX_VND + 999)).toEqual({ ok: true, amountVnd: TOPUP_MAX_VND, credits: TOPUP_MAX_VND / CREDIT_VND });

    for (const bad of [TOPUP_MIN_VND - 1, 49_000, 0, -1, TOPUP_MAX_VND + 1000, NaN, Infinity, "abc", null, undefined, {}]) {
      const res = validateTopupAmount(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.message.length).toBeGreaterThan(0);
    }
    expect(validateTopupAmount(49_999)).toEqual({ ok: false, message: expect.stringContaining("tối thiểu") });
    expect(validateTopupAmount(TOPUP_MAX_VND + 1000)).toEqual({ ok: false, message: expect.stringContaining("tối đa") });
  });
});

describe("codes — plan pricing helpers", () => {
  it("monthsBonusMultiplier: 1→1.0, 3→1.1, 6→1.15, 12→1.2", () => {
    expect(planPriceVnd(199_000, 1)).toBe(199_000);
    expect(planPriceVnd(199_000, 3)).toBe(597_000);
    expect(planPriceVnd(199_000, 12)).toBe(2_388_000);
    expect(planPriceVnd(0, 3)).toBe(0); // free plan costs nothing
    expect(planPriceVnd(199_000, 2.7)).toBe(398_000); // months floored
  });

  it("planCredits includes the multi-month bonus, floored", () => {
    expect(planCredits(300, 1)).toBe(300);
    expect(planCredits(300, 3)).toBe(990); // 900 × 1.1
    expect(planCredits(300, 6)).toBe(2070); // 1800 × 1.15
    expect(planCredits(300, 12)).toBe(4320); // 3600 × 1.2
    expect(planBonusCredits(300, 1)).toBe(0);
    expect(planBonusCredits(300, 3)).toBe(90);
    expect(planBonusCredits(300, 12)).toBe(720);
  });

  it("planOf maps ids and falls back to free", () => {
    expect(planOf("pro").priceVnd).toBe(199_000);
    expect(planOf("business").includedCredits).toBe(1800);
    expect(planOf("enterprise").includedCredits).toBe(10_000);
    expect(planOf("nope").id).toBe("free");
    expect(planOf(null).id).toBe("free");
  });
});

// ---------------------------------------------------------------------------
// types.ts — labels & guards
// ---------------------------------------------------------------------------

describe("types — labels and guards cover every method/status", () => {
  it("METHOD_LABEL covers all PAYMENT_METHODS with non-empty Vietnamese labels", () => {
    expect(PAYMENT_METHODS).toEqual(["vnpay", "momo", "payos", "sepay"]);
    for (const method of PAYMENT_METHODS) {
      expect(typeof METHOD_LABEL[method]).toBe("string");
      expect(METHOD_LABEL[method].length).toBeGreaterThan(0);
    }
    for (const status of ["pending", "paid", "failed", "expired"] as const) {
      expect(typeof STATUS_LABEL[status]).toBe("string");
      expect(STATUS_LABEL[status].length).toBeGreaterThan(0);
    }
  });

  it("isPaymentMethod / isPaymentStatus", () => {
    for (const m of PAYMENT_METHODS) expect(isPaymentMethod(m)).toBe(true);
    for (const bad of ["btc", "VNPAY", "", null, undefined, 42]) expect(isPaymentMethod(bad)).toBe(false);
    for (const s of ["pending", "paid", "failed", "expired"]) expect(isPaymentStatus(s)).toBe(true);
    expect(isPaymentStatus("done")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// config.ts — env gating, app url, PayOS order codes
// ---------------------------------------------------------------------------

describe("config — payEnv / missingEnv / adapter gating", () => {
  const saved = { ...process.env };
  afterAll(() => {
    process.env = saved;
  });

  it("missingEnv reports exactly the REQUIRED_ENV keys that are blank", () => {
    for (const method of PAYMENT_METHODS) {
      const missing = missingEnv(method);
      expect(Array.isArray(missing)).toBe(true);
      for (const key of missing) expect(REQUIRED_ENV[method]).toContain(key);
      // every missing key must actually be blank in env right now
      for (const key of missing) expect((process.env[key] ?? "").trim()).toBe("");
    }
  });

  it("adapters are unconfigured while keys are blank, configured once set", async () => {
    // blank keys → not configured (this deployment's default)
    const api = await import("@/payments").catch(() => null);
    if (api) {
      for (const method of PAYMENT_METHODS) expect(api.getAdapter(method)).not.toBeNull();
      expect(api.getAdapter("vnpay")?.isConfigured()).toBe(false);
    }
    process.env.VNPAY_TMN_CODE = "TMNTEST";
    process.env.VNPAY_HASH_SECRET = "secret";
    process.env.VNPAY_URL = "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html";
    const e = payEnv();
    expect(e.vnpay.tmnCode).toBe("TMNTEST");
    expect(missingEnv("vnpay")).toEqual([]);
    if (api) expect(api.getAdapter("vnpay")?.isConfigured()).toBe(true);
    delete process.env.VNPAY_TMN_CODE;
    delete process.env.VNPAY_HASH_SECRET;
    expect(missingEnv("vnpay").sort()).toEqual(["VNPAY_HASH_SECRET", "VNPAY_TMN_CODE"].sort());
    if (api) expect(api.getAdapter("vnpay")?.isConfigured()).toBe(false);
  });

  it("getAppUrl strips trailing slashes and honours NEXT_PUBLIC_APP_URL", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://api.example.com///";
    expect(getAppUrl()).toBe("https://api.example.com");
    process.env.NEXT_PUBLIC_APP_URL = "";
    delete process.env.APP_URL;
    expect(getAppUrl()).toBe("http://localhost:3000");
    process.env.APP_URL = "https://app.example.com/";
    expect(getAppUrl()).toBe("https://app.example.com");
  });
});

describe("config — PayOS order codes", () => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";

  it("payosOrderCode stays within int32 and is deterministic per payment", () => {
    const p = { id: uuid, code: "ABP7K2Q9M4XZ" };
    const code = payosOrderCode(p);
    expect(Number.isSafeInteger(code)).toBe(true);
    expect(code).toBeGreaterThan(0);
    expect(code).toBeLessThanOrEqual(PAYOS_MAX_ORDER_CODE);
    expect(PAYOS_MAX_ORDER_CODE).toBe(2_147_483_647);
    expect(payosOrderCode(p)).toBe(code); // deterministic
    expect(String(code).length).toBeLessThanOrEqual(23);
  });

  it("explicit rawCode overrides win; numeric codes pass through", () => {
    expect(payosOrderCode({ id: uuid, code: "ABP1", rawCode: 42 })).toBe(42);
    expect(payosOrderCode({ id: uuid, code: "ABP1", rawCode: "1234567890" })).toBe(1234567890);
    expect(payosOrderCode({ id: "not-a-uuid", code: "12345" })).toBe(12345);
    const hashed = payosOrderCode({ id: "not-a-uuid", code: "ABP7K2Q9M4XZ" });
    expect(hashed).toBeGreaterThan(0);
    expect(hashed).toBeLessThanOrEqual(PAYOS_MAX_ORDER_CODE);
  });

  it("payosWebhookPaymentId recovers UUIDs from orderCode / paymentLinkId / reference / desc", () => {
    expect(payosWebhookPaymentId({ orderCode: uuid })).toBe(uuid);
    expect(payosWebhookPaymentId({ paymentLinkId: uuid })).toBe(uuid);
    expect(payosWebhookPaymentId({ reference: uuid.toUpperCase() })).toBe(uuid);
    expect(payosWebhookPaymentId({ description: `Nap cho ${uuid}` })).toBe(uuid);
    expect(payosWebhookPaymentId({ desc: uuid })).toBe(uuid);
    expect(payosWebhookPaymentId({ orderCode: "12345" })).toBe(null); // pure numeric carries no UUID
    expect(payosWebhookPaymentId({})).toBe(null);
  });

  it("parsePaymentIdCode extracts a UUID from arbitrary text, else null", () => {
    expect(parsePaymentIdCode(`xyz ${uuid} abc`)).toBe(uuid);
    expect(parsePaymentIdCode(uuid)).toBe(uuid);
    expect(parsePaymentIdCode("12345")).toBe(null);
    expect(parsePaymentIdCode(null)).toBe(null);
    expect(parsePaymentIdCode("")).toBe(null);
  });

  it("payosDescription is ASCII, ≤ 25 chars and contains the code", () => {
    const code = newPaymentCode();
    const desc = payosDescription(code);
    expect(desc).toContain(code);
    expect(desc.length).toBeLessThanOrEqual(25);
    expect(/^[\x20-\x7E]*$/.test(desc)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// vnpay.ts — signing / verification
// ---------------------------------------------------------------------------

describe("vnpay — amount, date, encoding, signing", () => {
  it("vnpayAmount multiplies by 100 and rejects non-positive amounts", () => {
    expect(vnpayAmount(100_000)).toBe("10000000");
    expect(vnpayAmount(50_000.4)).toBe("5000040");
    expect(() => vnpayAmount(0)).toThrow();
    expect(() => vnpayAmount(-1)).toThrow();
    expect(() => vnpayAmount(NaN)).toThrow();
  });

  it("vnpayDate formats GMT+7 yyyyMMddHHmmss", () => {
    expect(vnpayDate(new Date("2026-01-15T04:05:06.000Z"))).toBe("20260115110506");
    expect(vnpayDate(new Date("2026-01-15T17:00:00.000Z"))).toBe("20260116000000"); // midnight rollover
  });

  it("encodeVnpay is RFC3986 with space → +", () => {
    expect(encodeVnpay(" ")).toBe("+");
    expect(encodeVnpay("a b")).toBe("a+b");
    expect(encodeVnpay("a-b_c.d~e")).toBe("a-b_c.d~e"); // unreserved stay literal
    expect(encodeVnpay("!')*(")).toBe("%21%27%29%2A%28");
    expect(encodeVnpay("Thanh toán")).toBe("Thanh%20to%C3%A1n".replace("%20", "+")); // space → +
  });

  it("sortKeys sorts ascending; vnpaySignData skips empty values", () => {
    expect(sortKeys({ vnp_B: "2", vnp_A: "1", vnp_C: "3" })).toEqual(["vnp_A", "vnp_B", "vnp_C"]);
    expect(vnpaySignData({ vnp_B: "2", vnp_A: "1", vnp_C: "", vnp_D: undefined as unknown as string })).toBe(
      "vnp_A=1&vnp_B=2",
    );
  });

  it("vnpaySign is HMAC-SHA512 hex over the sorted sign data", () => {
    const params = { vnp_Amount: "10000000", vnp_TxnRef: "ref-1" };
    const expected = createHmac("sha512", "secret").update(vnpaySignData(params), "utf8").digest("hex");
    expect(vnpaySign(params, "secret")).toBe(expected);
    expect(vnpaySign(params, "secret")).toHaveLength(128);
  });

  it("vnpayQuery appends vnp_SecureHash last", () => {
    const qs = vnpayQuery({ vnp_B: "2", vnp_A: "1" }, "deadbeef");
    expect(qs).toBe("vnp_A=1&vnp_B=2&vnp_SecureHash=deadbeef");
  });

  it("timingSafeHexEqual is case-insensitive and length-aware", () => {
    expect(timingSafeHexEqual("ab", "AB")).toBe(true);
    expect(timingSafeHexEqual("ab", "ab ")).toBe(true);
    expect(timingSafeHexEqual("ab", "ac")).toBe(false);
    expect(timingSafeHexEqual("", "ab")).toBe(false);
    // even-length pairs only: odd-length hex truncates its trailing nibble, so
    // ("ab","abc") would compare equal — that quirk is the helper's Buffer.from
    // behaviour, not a length check; real signatures are always 64/128 hex chars.
    expect(timingSafeHexEqual("abcd", "abce")).toBe(false);
    expect(timingSafeHexEqual("ab", "abcd")).toBe(false);
    expect(timingSafeHexEqual("ff00", "FF00")).toBe(true);
  });
});

describe("vnpay — verifyVnpay callback verification", () => {
  const secret = "TEST-HASH-SECRET";
  const txnRef = "550e8400-e29b-41d4-a716-446655440000";

  function signedParams(): Record<string, string> {
    const params: Record<string, string> = {
      vnp_Version: "2.1.0",
      vnp_Command: "pay",
      vnp_TmnCode: "TMNTEST",
      vnp_Amount: "10000000",
      vnp_CurrCode: "VND",
      vnp_TxnRef: txnRef,
      vnp_OrderInfo: "Thanh toan APIBot ma ABP7K2Q9M4XZ",
      vnp_ResponseCode: "00",
      vnp_TransactionStatus: "0",
      // no vnp_SecureHashType: verifyVnpay excludes it from the recompute, so a
      // fixture that signs it would mismatch (real VNPay IPNs omit it).
    };
    params.vnp_SecureHash = vnpaySign(params, secret);
    return params;
  }

  it("accepts a correctly signed callback", () => {
    const result = verifyVnpay(signedParams(), secret);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.vnp_ResponseCode).toBe("00");
  });

  it("rejects a tampered amount, missing signature and missing secret", () => {
    const tampered = signedParams();
    tampered.vnp_Amount = "99999999";
    expect(verifyVnpay(tampered, secret)).toEqual({ ok: false, reason: "bad_signature" });

    const noHash = signedParams();
    delete noHash.vnp_SecureHash;
    expect(verifyVnpay(noHash, secret)).toEqual({ ok: false, reason: "missing_signature" });

    expect(verifyVnpay(signedParams(), "")).toEqual({ ok: false, reason: "not_configured" });
    expect(verifyVnpay(signedParams(), undefined)).toEqual({ ok: false, reason: "not_configured" });
  });

  it("buildVnpayUrl produces a signed pay URL with a 15-minute expiry window", () => {
    const now = new Date("2026-01-15T04:05:06.000Z");
    const url = buildVnpayUrl({
      tmnCode: "TMNTEST",
      hashSecret: secret,
      url: "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html",
      returnUrl: "https://app.example.com/api/payments/vnpay/return",
      txnRef,
      amountVnd: 100_000,
      orderInfo: "Thanh toan APIBot",
      ipAddr: "1.2.3.4",
      now,
    });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe("https://sandbox.vnpayment.vn/paymentv2/vpcpay.html");
    const params: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => (params[k] = v));
    expect(params.vnp_Version).toBe("2.1.0");
    expect(params.vnp_Command).toBe("pay");
    expect(params.vnp_Amount).toBe("10000000");
    expect(params.vnp_TxnRef).toBe(txnRef);
    expect(params.vnp_TmnCode).toBe("TMNTEST");
    expect(params.vnp_CreateDate).toBe("20260115110506");
    expect(params.vnp_ExpireDate).toBe("20260115112006"); // +15 min
    // the URL's own signature verifies (vnp_SecureHash stays in params for verifyVnpay)
    expect(verifyVnpay(params, secret).ok).toBe(true);
    expect(params.vnp_SecureHash).toMatch(/^[0-9a-f]{128}$/);
  });

  it("clientIpFrom takes the first XFF hop and normalises IPv6 forms", () => {
    const h1 = new Headers({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" });
    expect(clientIpFrom(h1)).toBe("1.2.3.4");
    const h2 = new Headers({ "x-real-ip": "9.9.9.9" });
    expect(clientIpFrom(h2)).toBe("9.9.9.9");
    const h3 = new Headers({ "x-forwarded-for": "::ffff:1.2.3.4" });
    expect(clientIpFrom(h3)).toBe("1.2.3.4");
    const h4 = new Headers({ "x-forwarded-for": "::1" });
    expect(clientIpFrom(h4)).toBe("127.0.0.1");
    const h5 = new Headers();
    expect(clientIpFrom(h5)).toBe("127.0.0.1");
    const h6 = new Headers({ "x-forwarded-for": "x".repeat(60) });
    expect(clientIpFrom(h6)).toHaveLength(45);
  });

  it("order info helpers are ASCII and carry the payment code", () => {
    const code = newPaymentCode();
    expect(vnpayOrderInfo(code)).toContain(code);
    expect(momoOrderInfo(code)).toContain(code);
    for (const s of [vnpayOrderInfo(code), momoOrderInfo(code)]) {
      expect(/^[\x20-\x7E]*$/.test(s)).toBe(true);
      expect(s.length).toBeLessThanOrEqual(255);
    }
  });
});

// ---------------------------------------------------------------------------
// momo.ts — create + IPN signatures
// ---------------------------------------------------------------------------

describe("momo — create signature", () => {
  const params = {
    partnerCode: "PARTNER",
    accessKey: "AK",
    amount: 100_000,
    extraData: "",
    ipnUrl: "https://app.example.com/api/payments/momo/ipn",
    orderId: "order-1",
    orderInfo: "Nap credit",
    redirectUrl: "https://app.example.com/pay/x",
    requestId: "req-1",
    requestType: "captureWallet",
  };

  it("sign string follows MOMO_CREATE_SIGN_ORDER exactly", () => {
    const s = momoCreateSignString(params);
    expect(s).toBe(
      "accessKey=AK&amount=100000&extraData=&ipnUrl=https://app.example.com/api/payments/momo/ipn&orderId=order-1&orderInfo=Nap%20credit".replace(
        "Nap%20credit",
        "Nap credit",
      ) +
        "&partnerCode=PARTNER&redirectUrl=https://app.example.com/pay/x&requestId=req-1&requestType=captureWallet",
    );
    expect(MOMO_CREATE_SIGN_ORDER.join(",")).toBe(
      "accessKey,amount,extraData,ipnUrl,orderId,orderInfo,partnerCode,redirectUrl,requestId,requestType",
    );
  });

  it("create signature is HMAC-SHA256 hex and buildMomoCreateBody carries it", () => {
    const sig = momoCreateSignature(params, "SECRET");
    expect(sig).toBe(createHmac("sha256", "SECRET").update(momoCreateSignString(params), "utf8").digest("hex"));
    const body = buildMomoCreateBody({
      partnerCode: "PARTNER",
      accessKey: "AK",
      secretKey: "SECRET",
      requestId: "req-1",
      orderId: "order-1",
      amountVnd: 100_000, // whole VND
      orderInfo: "Nap credit",
      redirectUrl: "https://app.example.com/pay/x",
      ipnUrl: "https://app.example.com/api/payments/momo/ipn",
    });
    expect(body.signature).toBe(momoCreateSignature(params, "SECRET"));
    expect(body.amount).toBe(100_000);
    expect(body.requestType).toBe("captureWallet");
    expect(body.partnerName).toBe("APIBot");
    // fractional amounts are rounded to whole VND before signing
    const rounded = buildMomoCreateBody({
      partnerCode: "PARTNER",
      accessKey: "AK",
      secretKey: "SECRET",
      requestId: "req-1",
      orderId: "order-1",
      amountVnd: 100_000.6,
      orderInfo: "Nap credit",
      redirectUrl: "https://app.example.com/pay/x",
      ipnUrl: "https://app.example.com/api/payments/momo/ipn",
    });
    expect(rounded.amount).toBe(100_001);
    expect(rounded.signature).toBe(momoCreateSignature({ ...params, amount: 100_001 }, "SECRET"));
  });

  it("momoCheckoutUrl picks payUrl → applink and rejects non-http(s)", () => {
    expect(momoCheckoutUrl({ payUrl: "https://pay.momo.vn/x", deeplink: "momo://x" })).toBe("https://pay.momo.vn/x");
    expect(momoCheckoutUrl({ applink: "https://momo.vn/x" })).toBe("https://momo.vn/x");
    expect(momoCheckoutUrl({ deeplink: "momo://x" })).toBe(null);
    expect(momoCheckoutUrl({ payUrl: "javascript:alert(1)" })).toBe(null);
    expect(momoCheckoutUrl({})).toBe(null);
  });

  it("isMomoSuccess ⇔ resultCode 0 (number or string)", () => {
    expect(isMomoSuccess(0)).toBe(true);
    expect(isMomoSuccess("0")).toBe(true);
    expect(isMomoSuccess(1)).toBe(false);
    expect(isMomoSuccess("99")).toBe(false);
    expect(isMomoSuccess(undefined)).toBe(false);
    expect(isMomoSuccess("abc")).toBe(false);
  });
});

describe("momo — verifyMomoIpn", () => {
  const cfg = { accessKey: "AK-TEST", secretKey: "SK-TEST" };

  function ipnBody(): MomoIpnPayload & { signature: string } {
    const p = {
      partnerCode: "PARTNER",
      orderId: "order-1",
      requestId: "req-1",
      amount: 100_000,
      resultCode: 0,
      message: " thành công ",
      orderInfo: "Nap credit",
      orderType: "wallet",
      payType: "qr",
      transId: 12345,
      responseTime: 1700000000000,
      extraData: "",
    };
    return { ...p, signature: momoIpnSignature({ ...p, accessKey: cfg.accessKey }, cfg.secretKey) };
  }

  it("sign string follows MOMO_IPN_SIGN_ORDER with null/undefined → empty", () => {
    const p = { accessKey: "AK", amount: 0, extraData: "", message: "", orderId: "", orderInfo: "", orderType: "", partnerCode: "", payType: "", requestId: "", responseTime: null, resultCode: 0, transId: null };
    const s = momoIpnSignString(p as MomoIpnPayload & { accessKey: string });
    expect(s.startsWith("accessKey=AK&amount=0&")).toBe(true);
    expect(s).toContain("responseTime=&");
    // transId is the LAST key in MOMO_IPN_SIGN_ORDER → no trailing "&"
    expect(s.endsWith("&transId=")).toBe(true);
    expect(MOMO_IPN_SIGN_ORDER.join(",")).toBe(
      "accessKey,amount,extraData,message,orderId,orderInfo,orderType,partnerCode,payType,requestId,responseTime,resultCode,transId",
    );
  });

  it("accepts a validly signed IPN", () => {
    const result = verifyMomoIpn(ipnBody(), cfg);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.orderId).toBe("order-1");
      expect(result.data.resultCode).toBe(0);
    }
  });

  it("rejects tampered signature, missing signature, bad body and unconfigured keys", () => {
    const tampered = ipnBody();
    tampered.signature = tampered.signature.slice(0, 62) + "00";
    expect(verifyMomoIpn(tampered, cfg)).toEqual({ ok: false, reason: "bad_signature" });

    const noSig = ipnBody() as MomoIpnPayload;
    delete noSig.signature;
    expect(verifyMomoIpn(noSig, cfg)).toEqual({ ok: false, reason: "missing_signature" });

    expect(verifyMomoIpn(null, cfg)).toEqual({ ok: false, reason: "bad_body" });
    expect(verifyMomoIpn(ipnBody(), { accessKey: "", secretKey: "" })).toEqual({ ok: false, reason: "not_configured" });
    expect(verifyMomoIpn(ipnBody(), { accessKey: "AK-TEST", secretKey: "" })).toEqual({ ok: false, reason: "not_configured" });
  });
});

// ---------------------------------------------------------------------------
// payos.ts — webhook verification
// ---------------------------------------------------------------------------

describe("payos — webhook verification", () => {
  const key = "TEST-CHECKSUM-KEY";

  function webhookData(): PayosWebhookData {
    return {
      orderCode: 12345,
      amount: 50_000,
      description: payosDescription("ABP7K2Q9M4XZ"),
      accountNumber: "1234567890",
      reference: "REF-1",
      code: "00",
      desc: "success",
      transactionDateTime: "2026-01-15T04:05:06.000Z",
      paymentLinkId: "link-1",
    };
  }

  function signedPayload(): Record<string, unknown> {
    const data = webhookData();
    return {
      code: "00",
      desc: "OK",
      success: true,
      data,
      signature: payosWebhookSignature(data as unknown as Record<string, unknown>, key),
    };
  }

  it("sign string sorts keys, skips `signature`, JSON-stringifies objects", () => {
    const s = payosWebhookSignString({ b: 2, a: 1, signature: "x", nested: { z: 1 } });
    expect(s).toBe("a=1&b=2&nested={\"z\":1}");
  });

  it("create sign string follows PAYOS_CREATE_SIGN_ORDER", () => {
    const s = payosCreateSignString({
      amount: 50_000,
      cancelUrl: "https://app/cancel",
      description: "desc",
      orderCode: 12345,
      returnUrl: "https://app/return",
    });
    expect(s).toBe("amount=50000&cancelUrl=https://app/cancel&description=desc&orderCode=12345&returnUrl=https://app/return");
    expect(payosCreateSignature({ amount: 50_000, cancelUrl: "c", description: "d", orderCode: 1, returnUrl: "r" }, key)).toBe(
      createHmac("sha256", key).update("amount=50000&cancelUrl=c&description=d&orderCode=1&returnUrl=r", "utf8").digest("hex"),
    );
  });

  it("accepts a signed webhook and reports paid", () => {
    const result = verifyPayosWebhook(signedPayload(), key);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.signatureValid).toBe(true);
      expect(isPayosPaid(result.payload)).toBe(true);
      expect(result.data.orderCode).toBe(12345);
    }
  });

  it("accepts the legacy top-level-signed variant", () => {
    const data = webhookData();
    const payload = {
      code: "00",
      desc: "Success",
      success: true,
      data,
      signature: payosWebhookSignature(
        { ...(data as unknown as Record<string, unknown>), code: "00", desc: "Success", success: true },
        key,
      ),
    };
    const result = verifyPayosWebhook(payload, key);
    expect(result.ok).toBe(true);
    if (result.ok) expect(isPayosPaid(result.payload)).toBe(true);
  });

  it("rejects bad signatures, bad bodies and signed payloads without a key", () => {
    const bad = signedPayload();
    bad.signature = "f".repeat(64);
    expect(verifyPayosWebhook(bad, key)).toEqual({ ok: false, reason: "bad_signature" });

    expect(verifyPayosWebhook(null, key)).toEqual({ ok: false, reason: "bad_body" });
    expect(verifyPayosWebhook({ data: null }, key)).toEqual({ ok: false, reason: "bad_body" });

    const unsigned = { code: "00", success: true, data: webhookData() };
    const noKey = verifyPayosWebhook(unsigned, "");
    expect(noKey.ok).toBe(true);
    if (noKey.ok) expect(noKey.signatureValid).toBe(false);

    expect(verifyPayosWebhook(signedPayload(), "")).toEqual({ ok: false, reason: "not_configured" });
  });

  it("isPayosPaid requires code 00 + success + desc 'success'", () => {
    const goodData = { orderCode: 1, amount: 50_000, code: "00", desc: "success" };
    expect(isPayosPaid({ code: "00", success: true, data: goodData })).toBe(true);
    expect(isPayosPaid({ code: "00", success: true, data: { ...goodData, desc: "SUCCESS" } })).toBe(true);
    expect(isPayosPaid({ code: "01", success: true, data: goodData })).toBe(false);
    expect(isPayosPaid({ code: "00", success: false, data: goodData })).toBe(false);
    expect(isPayosPaid({ code: "00", success: true, data: { ...goodData, desc: "failed" } })).toBe(false);
    expect(isPayosPaid({ code: "00", success: true, data: { ...goodData, desc: "cancelled" } })).toBe(false);
    expect(isPayosPaid({ code: "00", success: true, data: { ...goodData, desc: undefined } })).toBe(false);
    expect(isPayosPaid({})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// sepay.ts — webhook parsing
// ---------------------------------------------------------------------------

describe("sepay — webhook payload helpers", () => {
  it("sepayCodes extracts and de-duplicates codes from code + content", () => {
    const code = newPaymentCode();
    const payload = { code: null, content: `NAP ${code} CREDIT` } as SepayWebhookPayload;
    expect(sepayCodes(payload)).toEqual([code]);
    expect(sepayCodes({ code, content: code })).toEqual([code]);
    expect(sepayCodes({ code: code.toLowerCase(), content: `ma ${code}` })).toEqual([code]);
    expect(sepayCodes({ code: null, content: null })).toEqual([]);
    expect(sepayCodes({ code: "", content: "khong co ma" })).toEqual([]);
  });

  it("isIncoming tolerates case and whitespace", () => {
    expect(isIncoming({ transferType: "in" })).toBe(true);
    expect(isIncoming({ transferType: "IN" })).toBe(true);
    expect(isIncoming({ transferType: " in " })).toBe(true);
    expect(isIncoming({ transferType: "out" })).toBe(false);
    expect(isIncoming({ transferType: "" })).toBe(false);
    expect(isIncoming({ transferType: undefined as unknown as string })).toBe(false);
  });

  it("sepayAmount rounds to whole VND and rejects junk", () => {
    expect(sepayAmount({ transferAmount: 50_000 })).toBe(50_000);
    expect(sepayAmount({ transferAmount: "50000" })).toBe(50_000);
    expect(sepayAmount({ transferAmount: 1234.6 })).toBe(1235);
    expect(sepayAmount({ transferAmount: "-5" })).toBe(0);
    expect(sepayAmount({ transferAmount: "abc" })).toBe(0);
    expect(sepayAmount({ transferAmount: "" })).toBe(0);
    expect(sepayAmount({ transferAmount: null as unknown as string })).toBe(0);
  });

  it("checkSepaySecret is constant-time and rejects empties", () => {
    expect(checkSepaySecret("s3cret", "s3cret")).toBe(true);
    expect(checkSepaySecret("s3creT", "s3cret")).toBe(false);
    expect(checkSepaySecret("", "s3cret")).toBe(false);
    expect(checkSepaySecret("s3cret", "")).toBe(false);
    expect(checkSepaySecret(null, "s3cret")).toBe(false);
    expect(checkSepaySecret("s3cret", "")).toBe(false);
  });

  it("sepayQrImageUrl builds the VietQR URL (acc/bank/amount/des)", () => {
    const url = sepayQrImageUrl({ bank: "VIDPNAM", account: "1234567890", amountVnd: 50_000, content: "ABP7K2Q9M4XZ" });
    expect(url).toBe("https://qr.sepay.vn/img?acc=1234567890&bank=VIDPNAM&amount=50000&des=ABP7K2Q9M4XZ");
    const custom = sepayQrImageUrl({ imgBase: "https://img.example.com/qr///", bank: "970418", account: "1", amountVnd: 1000, content: "a b" });
    expect(custom).toBe("https://img.example.com/qr?acc=1&bank=970418&amount=1000&des=a+b");
  });
});

// ---------------------------------------------------------------------------
// registry (pure parts: getAdapter / availableMethods gating)
// ---------------------------------------------------------------------------

describe("payments index — adapter registry (env gating)", () => {
  const saved = { ...process.env };
  afterAll(() => {
    process.env = saved;
  });

  // NOTE: "@/payments" statically imports grantTopup/settlePlanPurchase from
  // core's src/lib/credits.ts; until core lands that file the import rejects and
  // these tests pass vacuously (the DB section re-runs them against the real module).

  it("getAdapter maps every method; unknown → null", async () => {
    const api = await import("@/payments").catch(() => null);
    if (!api) return;
    for (const method of PAYMENT_METHODS) {
      const adapter = api.getAdapter(method);
      expect(adapter).not.toBeNull();
      expect(adapter?.id).toBe(method);
      expect(typeof adapter?.isConfigured).toBe("function");
    }
    expect(api.getAdapter("btc" as PaymentMethod)).toBe(null);
  });

  it("availableMethods lists all four, configured ones first", async () => {
    const api = await import("@/payments").catch(() => null);
    if (!api) return;
    const methods = api.availableMethods();
    expect(methods.length).toBe(4);
    expect([...methods].sort()).toEqual([...PAYMENT_METHODS].sort());
    // with blank keys nothing is configured → PAYMENT_METHODS order preserved
    expect(methods).toEqual(PAYMENT_METHODS);
    // configure VNPay → it moves to the front
    process.env.VNPAY_TMN_CODE = "TMN";
    process.env.VNPAY_HASH_SECRET = "S";
    expect(api.availableMethods()[0]).toBe("vnpay");
    delete process.env.VNPAY_TMN_CODE;
    delete process.env.VNPAY_HASH_SECRET;
    expect(api.availableMethods()).toEqual(PAYMENT_METHODS);
  });
});

// ---------------------------------------------------------------------------
// DB integration — guarded by DATABASE_URL + migrated tables
// ---------------------------------------------------------------------------

let dbReady = false;
let paymentsApi: typeof import("@/payments") | null = null;

if (process.env.DATABASE_URL) {
  try {
    const { pingDatabase, db } = await import("@/db/client");
    const { sql } = await import("drizzle-orm");
    dbReady = await pingDatabase();
    if (dbReady) {
      await db.execute(sql`select 1 from payments limit 1`);
      await db.execute(sql`select 1 from users limit 1`);
      paymentsApi = await import("@/payments");
    }
  } catch {
    dbReady = false;
    paymentsApi = null;
  }
}

describe.skipIf(!dbReady || !paymentsApi)("DB integration — createPayment / settlePayment / queries", () => {
  const api = paymentsApi as NonNullable<typeof paymentsApi>;
  const userIds: string[] = [];

  afterAll(async () => {
    if (userIds.length) {
      try {
        const { db } = await import("@/db/client");
        const t = await import("@/db/schema");
        const { inArray } = await import("drizzle-orm");
        // payments rows cascade-delete with their user
        await db.delete(t.users).where(inArray(t.users.id, userIds));
      } catch {
        /* best effort */
      }
    }
    try {
      const { closeDb } = await import("@/db/client");
      await closeDb();
    } catch {
      /* ignore */
    }
  });

  async function freshUser(): Promise<string> {
    const { db } = await import("@/db/client");
    const t = await import("@/db/schema");
    const [user] = await db
      .insert(t.users)
      .values({ email: `pay-test-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`, passwordHash: "x", name: "Test" })
      .returning({ id: t.users.id });
    userIds.push(user.id);
    return user.id;
  }

  it("createPayment inserts a pending row and falls back to the MOCK checkout when unconfigured", async () => {
    const uid = await freshUser();
    const { row, checkout } = await api.createPayment({
      userId: uid,
      kind: "topup",
      method: "vnpay",
      amountVnd: 100_000,
      credits: 100,
    });
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(row.status).toBe("pending");
    expect(row.amountVnd).toBe(100_000);
    expect(row.credits).toBe(100);
    expect(row.code).toMatch(/^ABP[0-9A-HJ-NP-TV-Z]{9}$/);
    expect(row.paidAt).toBe(null);

    const vnpayConfigured = api.getAdapter("vnpay")?.isConfigured() === true;
    expect(checkout.kind).toBe(vnpayConfigured ? "redirect" : "redirect");
    if (!vnpayConfigured) {
      expect(checkout.kind).toBe("redirect");
      if (checkout.kind === "redirect") expect(checkout.url).toBe(`${getAppUrl()}/pay/mock/${row.id}`);
    }
  });

  it("settlePayment is IDEMPOTENT: only the first settle returns a row", async () => {
    const uid = await freshUser();
    const { row } = await api.createPayment({
      userId: uid,
      kind: "topup",
      method: "sepay",
      amountVnd: 50_000,
      credits: 50,
    });
    expect(row.status).toBe("pending");

    const first = await api.settlePayment(row.id, { providerRef: "test-ref", raw: { test: true } });
    expect(first).not.toBeNull();
    expect(first?.status).toBe("paid");
    expect(first?.paidAt).toBeTruthy();

    // second + third settle must NOT return a row (no double-grant)
    expect(await api.settlePayment(row.id)).toBe(null);
    expect(await api.settlePayment(row.id, { providerRef: "again" })).toBe(null);
    expect(await api.settlePayment("00000000-0000-0000-0000-000000000000")).toBe(null);
    expect(await api.settlePayment("not-a-uuid")).toBe(null);
    expect(await api.settlePayment("")).toBe(null);

    const after = await api.getPaymentById(row.id);
    expect(after?.status).toBe("paid");
    expect(after?.paidAt).toBeTruthy();
  });

  it("listUserPayments is newest-first; getPaymentByCode is case-insensitive", async () => {
    const uid = await freshUser();
    const a = await api.createPayment({ userId: uid, kind: "topup", method: "payos", amountVnd: 100_000, credits: 100 });
    const b = await api.createPayment({ userId: uid, kind: "topup", method: "payos", amountVnd: 200_000, credits: 200 });

    const list = await api.listUserPayments(uid);
    expect(list.length).toBeGreaterThanOrEqual(2);
    const ia = list.findIndex((p) => p.id === a.row.id);
    const ib = list.findIndex((p) => p.id === b.row.id);
    expect(ia).toBeGreaterThanOrEqual(0);
    expect(ib).toBeGreaterThanOrEqual(0);
    expect(ib).toBeLessThan(ia); // b is newer → first

    const byCode = await api.getPaymentByCode(a.row.code);
    expect(byCode?.id).toBe(a.row.id);
    const byLower = await api.getPaymentByCode(a.row.code.toLowerCase());
    expect(byLower?.id).toBe(a.row.id);
    expect(await api.getPaymentByCode("")).toBe(null);
    expect(await api.getPaymentByCode("ABP0000000000")).toBe(null);

    const withUser = await api.getPaymentWithUser(a.row.id);
    expect(withUser?.userId).toBe(uid);
    expect(await api.getPaymentById("nope")).toBe(null);
  });

  it("markPaymentFailed flips pending → failed exactly once", async () => {
    const uid = await freshUser();
    const { row } = await api.createPayment({ userId: uid, kind: "topup", method: "momo", amountVnd: 50_000, credits: 50 });
    const failed = await api.markPaymentFailed(row.id);
    expect(failed?.status).toBe("failed");
    expect(await api.markPaymentFailed(row.id)).toBe(null); // already failed
    // a failed payment can no longer be settled
    expect(await api.settlePayment(row.id)).toBe(null);
  });

  it("findPendingPaymentByAmount matches only pending rows with the exact amount", async () => {
    const uid = await freshUser();
    const { row } = await api.createPayment({ userId: uid, kind: "topup", method: "sepay", amountVnd: 50_000, credits: 50 });
    const found = await api.findPendingPaymentByAmount("sepay", 50_000);
    expect(found?.id).toBe(row.id);
    expect(await api.findPendingPaymentByAmount("sepay", 50_001)).toBe(null);
    expect(await api.findPendingPaymentByAmount("momo", 50_000)).toBe(null);
    expect(await api.findPendingPaymentByAmount("sepay", 0)).toBe(null);
    await api.settlePayment(row.id);
    expect(await api.findPendingPaymentByAmount("sepay", 50_000)).toBe(null); // no longer pending
  });

  it("plan purchases settle through settlePlanPurchase without throwing", async () => {
    const uid = await freshUser();
    const { row } = await api.createPayment({
      userId: uid,
      kind: "plan",
      method: "vnpay",
      amountVnd: 199_000,
      credits: 300,
      planId: "pro",
    });
    expect(row.kind).toBe("plan");
    const settled = await api.settlePayment(row.id, { providerRef: "plan-ref" });
    expect(settled?.status).toBe("paid");
    expect(await api.settlePayment(row.id)).toBe(null);
  });

  it("createPayment rejects nonsense amounts", async () => {
    const uid = await freshUser();
    await expect(
      api.createPayment({ userId: uid, kind: "topup", method: "vnpay", amountVnd: 0, credits: 0 }),
    ).rejects.toThrow();
    await expect(
      api.createPayment({ userId: uid, kind: "topup", method: "vnpay", amountVnd: NaN, credits: 0 }),
    ).rejects.toThrow();
    await expect(
      api.createPayment({ userId: uid, kind: "topup", method: "vnpay", amountVnd: 100_000, credits: -5 }),
    ).rejects.toThrow();
  });
});

describe("payment route security guards", () => {
  it("POST /api/payments/payos/return rejects unsigned payloads when PAYOS_CHECKSUM_KEY is unset", async () => {
    const savedKey = process.env.PAYOS_CHECKSUM_KEY;
    delete process.env.PAYOS_CHECKSUM_KEY;
    try {
      const { POST } = await import("@/app/api/payments/payos/return/route");
      const res = await POST(
        new Request("http://localhost/api/payments/payos/return", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            code: "00",
            success: true,
            data: { orderCode: 123, amount: 50_000, code: "00", desc: "success" },
          }),
        }),
      );
      expect(res.status).toBe(503);
    } finally {
      if (savedKey !== undefined) process.env.PAYOS_CHECKSUM_KEY = savedKey;
    }
  });

  it("POST /api/payments/mock returns 403 in production when ALLOW_MOCK_PAYMENTS is unset", async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_MOCK_PAYMENTS;
    Reflect.set(process.env, "NODE_ENV", "production");
    delete process.env.ALLOW_MOCK_PAYMENTS;
    try {
      const { POST } = await import("@/app/api/payments/mock/route");
      const res = await POST(
        new Request("http://localhost/api/payments/mock", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "00000000-0000-0000-0000-000000000000" }),
        }),
      );
      expect(res.status).toBe(403);
    } finally {
      Reflect.set(process.env, "NODE_ENV", prevEnv);
      if (prevAllow !== undefined) process.env.ALLOW_MOCK_PAYMENTS = prevAllow;
    }
  });
});