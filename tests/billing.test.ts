/**
 * tests/billing.test.ts — credits / money-path tests.
 *
 * Unit tests (pure money paths) always run.
 * Integration tests (real DB) run only when DATABASE_URL is set — the .env in
 * the project root is loaded automatically:
 *   npx vitest run tests/billing.test.ts
 * They use random test emails and clean up after themselves.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb, db, pg } from "@/db/client";
import * as t from "@/db/schema";
import {
  creditsToDbString,
  formatCredits,
  formatDayKey,
  formatVnd,
  round6,
  toNumber,
} from "@/lib/format";
import { CATALOG, computeCredits, computeUnitCredits, findImageModel, findModel, marginPercent } from "@/lib/models";
import {
  debitFixedCredits,
  debitForUsage,
  getUsageSummary,
  grantTopup,
  listRequestLogs,
  maybeRolloverUser,
  resolvePricing,
  settlePlanPurchase,
} from "@/lib/credits";
import { getAdminStats } from "@/lib/ui-admin";
import { runMigrations } from "../scripts/migrate";

// Load .env so the DATABASE_URL-gated integration tests work out of the box.
function loadTestEnv(): void {
  try {
    const raw = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".env"),
      "utf8",
    );
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const key = m[1]!;
      let val = (m[2] ?? "").trim();
      if (
        val.length >= 2 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
  } catch {
    /* no .env — integration suite stays skipped unless DATABASE_URL is exported */
  }
}
loadTestEnv();

/** Object.is(-0, 0) is false; marginPercent can legitimately return -0. */
const norm = (n: number): number => (Object.is(n, -0) ? 0 : n);

// ---------------------------------------------------------------------------
// Unit: computeCredits (catalog pricing — synced from api.dulaa.vn)
// ---------------------------------------------------------------------------

describe("computeCredits — catalog pricing", () => {
  it("qwen3.8-flash: 0.76 in / 2.4 out credits per 1M", () => {
    const m = findModel("qwen3.8-flash")!;
    expect(computeCredits(m, 1_000_000, 2_000_000)).toBeCloseTo(5.56, 6);
    expect(computeCredits(m, 1_000_000, 1_000_000)).toBeCloseTo(3.16, 6);
    expect(computeCredits(m, 0, 0)).toBe(0);
  });

  it("deepseek-v4.1-flash-1017: 1.53 in / 6.12 out credits per 1M", () => {
    const m = findModel("deepseek-v4.1-flash-1017")!;
    expect(computeCredits(m, 500_000, 250_000)).toBeCloseTo(2.295, 6); // 0.765 + 1.53
    expect(computeCredits(m, 1_000_000, 2_000_000)).toBeCloseTo(13.77, 6); // 1.53 + 12.24
  });

  it("glm-5.3, qwen4-max, and claude-sonnet-5-5: exact 2x credit pricing per 1M", () => {
    const glm = findModel("glm-5.3")!;
    expect(computeCredits(glm, 1_000_000, 500_000)).toBeCloseTo(18.14, 6); // 7.14 + 11
    const qwenMax = findModel("qwen4-max")!;
    expect(computeCredits(qwenMax, 1_000_000, 1_000_000)).toBeCloseTo(30.65, 6); // 7.65 + 23
    const sonnet = findModel("claude-sonnet-5-5")!;
    expect(computeCredits(sonnet, 1_000_000, 1_000_000)).toBe(61); // 10 + 51
  });

  it("unit pricing: grok-imagine-image-2.0 charges per generated image", () => {
    const img = findImageModel("grok-imagine-image-2.0")!;
    expect(img).toBeDefined();
    expect(computeUnitCredits(img, 2)).toBeCloseTo(0.408, 6);
  });

  it("keeps fractional credits at 1e-6 precision", () => {
    const m = findModel("qwen3.8-flash")!;
    expect(computeCredits(m, 100_000, 333_333)).toBeCloseTo(0.875999, 6);
  });

  it("accepts a runtime-override pricing object (model_prices shape)", () => {
    const override = {
      pricing: { inputCreditsPerM: 100, outputCreditsPerM: 200, inputUsdPerM: 0, outputUsdPerM: 0 },
    };
    expect(computeCredits(override, 1_000_000, 1_000_000)).toBe(300);
  });

  it("findModel resolves all 56 enabled Dulaa catalog rows", () => {
    expect(CATALOG).toHaveLength(56);
    expect(findModel("claude-sonnet-5-5")?.vendor).toBe("Anthropic");
    expect(findModel("gemini-4-carbon")?.vendor).toBe("Google");
    expect(findModel("grok-4.7")?.vendor).toBe("xAI");
    expect(findModel("deepseek-v4.1-flash-1017")?.id).toBe("deepseek-v4.1-flash-1017");
    expect(findModel("glm-5.4")?.vendor).toBe("Z.ai");
    expect(findModel("qwen3.8-flash")?.vendor).toBe("Qwen");
    expect(findModel("qwen4-35b-a3b-uncensored")?.kind).toBe("chat");
    expect(findModel("subq-savant-1.4")?.vendor).toBe("SubQ");
    expect(findModel("grok-imagine-image-2.0")?.kind).toBe("image");
    expect(findModel("grok-imagine-video-1.5")?.kind).toBe("video");
    expect(findModel("grok-tts")?.kind).toBe("audio");
    expect(findModel("gpt-4o")).toBeUndefined(); // retired model
    expect(findModel("no-such-model")).toBeUndefined();
    expect(findModel(null)).toBeUndefined();
    expect(findModel(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Unit: marginPercent
// ---------------------------------------------------------------------------

describe("marginPercent", () => {
  it("matches hand-computed values (~98–100% for paid models, 0% for free)", () => {
    const expected: Array<[string, number]> = [
      ["deepseek-v4.1-flash-1017", 99],
      ["glm-5.3", 98],
      ["qwen3.8-flash", 100],
      ["qwen4-max", 100],
      ["claude-sonnet-5-5", 99],
      ["qwen4-35b-a3b-uncensored", 0],
      ["subq-savant-1.4", 0],
      ["grok-imagine-image-2.0", 100],
    ];
    for (const [id, want] of expected) {
      const m = findModel(id);
      expect(m).toBeDefined();
      expect(norm(marginPercent(m!)), id).toBe(want);
    }
  });

  it("is always an integer percent for all 56 catalog models", () => {
    for (const m of CATALOG) {
      expect(Number.isInteger(marginPercent(m))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Unit: money string formatting
// ---------------------------------------------------------------------------

describe("creditsToDbString", () => {
  it("fixes 6 decimals for numeric(18,6)", () => {
    expect(creditsToDbString(1.2345678)).toBe("1.234568");
    expect(creditsToDbString(0)).toBe("0.000000");
    expect(creditsToDbString(-35)).toBe("-35.000000");
    expect(creditsToDbString(0.0000004)).toBe("0.000000");
    expect(creditsToDbString(1e6)).toBe("1000000.000000");
  });

  it("throws TypeError on non-finite input", () => {
    expect(() => creditsToDbString(NaN)).toThrow(TypeError);
    expect(() => creditsToDbString(Infinity)).toThrow(TypeError);
    expect(() => creditsToDbString(NaN)).toThrow("Số credit không hợp lệ");
  });
});

describe("toNumber / round6", () => {
  it("coerces DB numerics safely, never throws", () => {
    expect(toNumber("37.000000")).toBe(37);
    expect(toNumber("0.000263")).toBe(0.000263);
    expect(toNumber(null)).toBe(0);
    expect(toNumber(undefined)).toBe(0);
    expect(toNumber("")).toBe(0);
    expect(toNumber("abc")).toBe(0);
    expect(toNumber(NaN)).toBe(0);
    expect(round6(1.2345678)).toBe(1.234568);
    expect(round6(NaN)).toBe(0);
  });
});

describe("formatCredits / formatVnd", () => {
  it("formatCredits uses Vietnamese decimals and drops trailing zeros", () => {
    expect(formatCredits(1234.5)).toBe("1.234,5");
    expect(formatCredits(0)).toBe("0");
    expect(formatCredits("100.5")).toBe("100,5");
    expect(formatCredits(null)).toBe("0");
    expect(formatCredits(undefined)).toBe("0");
    expect(formatCredits(1234.567891)).toBe("1.234,567891");
    expect(formatCredits(-3.25)).toBe("-3,25");
  });

  it("formatVnd groups thousands with dots and appends ₫ by default", () => {
    expect(formatVnd(1234567)).toBe("1.234.567 ₫");
    expect(formatVnd(1234567, { suffix: false })).toBe("1.234.567");
    expect(formatVnd(0)).toBe("0 ₫");
    expect(formatVnd(199000)).toBe("199.000 ₫");
  });
});

// ---------------------------------------------------------------------------
// Integration: real DB (skipped when DATABASE_URL is not set)
// ---------------------------------------------------------------------------

const MS_DAY = 86_400_000;
const RUN = Math.random().toString(36).slice(2, 8);
const TEST_EMAIL = `billing.test.${RUN}@test.local`;
const ROLLOVER_EMAIL = `billing.test.rollover.${RUN}@test.local`;
const OVERRIDE_MODEL = `ovr-test-${RUN}`;

const dbEnabled = Boolean(process.env.DATABASE_URL);

describe.skipIf(!dbEnabled)("billing integration — real DB", () => {
  let userId = "";
  let rolloverUserId = "";

  const setBalances = async (planCredits: number, balance: number): Promise<void> => {
    await db
      .update(t.users)
      .set({
        planCredits: creditsToDbString(planCredits),
        creditBalance: creditsToDbString(balance),
      })
      .where(eq(t.users.id, userId));
  };

  const countLedger = async (kind: string, who = userId): Promise<number> => {
    const rows = await pg`
      select count(*)::int as n
      from usage_ledger
      where user_id = ${who}::uuid and kind = ${kind}::ledger_kind`;
    return toNumber(rows[0]?.n);
  };

  beforeAll(async () => {
    await runMigrations();

    const [u] = await db
      .insert(t.users)
      .values({
        email: TEST_EMAIL,
        name: "Billing Test",
        passwordHash: "not-a-real-hash",
        role: "user",
        plan: "free",
        planCredits: "0",
        creditBalance: "0",
        status: "active",
      })
      .returning();
    userId = u!.id;

    const [r] = await db
      .insert(t.users)
      .values({
        email: ROLLOVER_EMAIL,
        name: "Rollover Test",
        passwordHash: "not-a-real-hash",
        role: "user",
        plan: "pro",
        planCredits: "0",
        creditBalance: "0",
        status: "active",
        planRenewsAt: new Date(Date.now() - MS_DAY), // yesterday → due for rollover
      })
      .returning();
    rolloverUserId = r!.id;
  });

  afterAll(async () => {
    try {
      if (userId) {
        await db.delete(t.users).where(inArray(t.users.email, [TEST_EMAIL, ROLLOVER_EMAIL]));
      }
      await db.delete(t.modelPrices).where(eq(t.modelPrices.modelId, OVERRIDE_MODEL));
    } finally {
      await closeDb();
    }
  });

  it("charges catalog pricing and spends plan credits first", async () => {
    await setBalances(100, 0);
    const res = await debitForUsage({
      userId,
      model: "qwen3.8-flash",
      promptTokens: 1_000_000,
      completionTokens: 2_000_000,
    });
    expect(res.charged).toBe(5.56); // 0.76 + 4.8
    expect(res.planRemaining).toBe(94.44);
    expect(res.balanceRemaining).toBe(0);
    expect(res.sourceUsed).toBe("plan");

    const [u] = await db.select().from(t.users).where(eq(t.users.id, userId)).limit(1);
    expect(toNumber(u!.planCredits)).toBe(94.44);
    expect(toNumber(u!.creditBalance)).toBe(0);
    expect(await countLedger("request")).toBe(1); // exactly one ledger row per debit
  });

  it("applies an enabled model_prices override; nothing available → source none", async () => {
    await db.insert(t.modelPrices).values({
      modelId: OVERRIDE_MODEL,
      inputCreditsPerM: "10",
      outputCreditsPerM: "20",
      enabled: true,
    });
    await setBalances(0, 0);
    const res = await debitForUsage({
      userId,
      model: OVERRIDE_MODEL,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });
    expect(res.charged).toBe(30); // override: 10 + 20 per 1M
    expect(res.planRemaining).toBe(0);
    expect(res.balanceRemaining).toBe(0);
    expect(res.sourceUsed).toBe("none");
  });

  it("splits across plan then balance, and never goes negative", async () => {
    // plan 20, balance 100, charge 30 → plan exhausted, 20 taken from balance
    await setBalances(20, 100);
    const res = await debitForUsage({
      userId,
      model: OVERRIDE_MODEL,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });
    expect(res.charged).toBe(30);
    expect(res.planRemaining).toBe(0);
    expect(res.balanceRemaining).toBe(90);
    expect(res.sourceUsed).toBe("plan");

    // balance-only user (free plan)
    await setBalances(0, 100);
    const res2 = await debitForUsage({
      userId,
      model: OVERRIDE_MODEL,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });
    expect(res2.planRemaining).toBe(0);
    expect(res2.balanceRemaining).toBe(70);
    expect(res2.sourceUsed).toBe("balance");
  });

  it("spends only what is available when credits run short", async () => {
    await setBalances(5, 5);
    const res = await debitForUsage({
      userId,
      model: OVERRIDE_MODEL,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });
    expect(res.charged).toBe(30); // charged > available (10) → spend what exists
    expect(res.planRemaining).toBe(0);
    expect(res.balanceRemaining).toBe(0);

    const [u] = await db.select().from(t.users).where(eq(t.users.id, userId)).limit(1);
    expect(toNumber(u!.planCredits)).toBe(0);
    expect(toNumber(u!.creditBalance)).toBe(0); // never negative
  });

  it("ignores a disabled override row (unknown model → zero pricing)", async () => {
    await db
      .update(t.modelPrices)
      .set({ enabled: false })
      .where(eq(t.modelPrices.modelId, OVERRIDE_MODEL));
    await setBalances(50, 50);
    const res = await debitForUsage({
      userId,
      model: OVERRIDE_MODEL,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });
    expect(res.charged).toBe(0);
    expect(res.sourceUsed).toBe("none");
    expect(res.planRemaining).toBe(50);
    expect(res.balanceRemaining).toBe(50);
    await db.delete(t.modelPrices).where(eq(t.modelPrices.modelId, OVERRIDE_MODEL));
  });

  it("maybeRolloverUser renews an expired paid plan exactly once; free is a no-op", async () => {
    const [before] = await db
      .select()
      .from(t.users)
      .where(eq(t.users.id, rolloverUserId))
      .limit(1);
    expect(before!.plan).toBe("pro");

    const after = await maybeRolloverUser(before!);
    expect(toNumber(after!.planCredits)).toBe(300); // PLANS.pro.includedCredits
    expect(after!.planRenewsAt).toBeInstanceOf(Date);
    expect((after!.planRenewsAt as Date).getTime()).toBeGreaterThan(Date.now() + 29 * MS_DAY - 60_000);
    expect(await countLedger("plan_grant", rolloverUserId)).toBe(1);

    // second call: cycle is fresh → no-op, no duplicate grant
    const [fresh] = await db
      .select()
      .from(t.users)
      .where(eq(t.users.id, rolloverUserId))
      .limit(1);
    const after2 = await maybeRolloverUser(fresh!);
    expect(toNumber(after2!.planCredits)).toBe(300);
    expect(await countLedger("plan_grant", rolloverUserId)).toBe(1);

    // free user → no-op
    const [freeUser] = await db
      .select()
      .from(t.users)
      .where(eq(t.users.id, userId))
      .limit(1);
    const beforeFree = toNumber(freeUser!.planCredits);
    const afterFree = await maybeRolloverUser(freeUser!);
    expect(toNumber(afterFree!.planCredits)).toBe(beforeFree);
    expect(await countLedger("plan_grant", userId)).toBe(0);
  });

  it("grantTopup adds balance and writes one ledger row; negative is clamped", async () => {
    await setBalances(0, 0);
    await grantTopup(userId, 100, "Nạp thử nghiệm");
    const [u] = await db.select().from(t.users).where(eq(t.users.id, userId)).limit(1);
    expect(toNumber(u!.creditBalance)).toBe(100);
    expect(await countLedger("topup")).toBe(1);

    await grantTopup(userId, -50, "Âm"); // clamped to 0, never negative
    const [u2] = await db.select().from(t.users).where(eq(t.users.id, userId)).limit(1);
    expect(toNumber(u2!.creditBalance)).toBe(100);
  });

  it("settlePlanPurchase switches plan, resets the cycle, writes the ledger", async () => {
    await settlePlanPurchase(userId, "business", 1800);
    const [u] = await db.select().from(t.users).where(eq(t.users.id, userId)).limit(1);
    expect(u!.plan).toBe("business");
    expect(toNumber(u!.planCredits)).toBe(1800);
    expect(u!.planCycleStart).toBeInstanceOf(Date);
    expect(u!.planRenewsAt).toBeInstanceOf(Date);
    const span = (u!.planRenewsAt as Date).getTime() - (u!.planCycleStart as Date).getTime();
    expect(span).toBeGreaterThan(29 * MS_DAY);
    expect(span).toBeLessThan(31 * MS_DAY);
    expect(await countLedger("plan_grant")).toBe(1);
  });

  it("getUsageSummary aggregates spend, series and byModel", async () => {
    // Fresh cycle start (yesterday) so monthly spend is deterministic.
    await db
      .update(t.users)
      .set({ planCycleStart: new Date(Date.now() - MS_DAY) })
      .where(eq(t.users.id, userId));

    const before = await getUsageSummary(userId);
    expect(before.series).toHaveLength(30);
    expect(before.series[0]!.date).toBe(formatDayKey(new Date(Date.now() - 29 * MS_DAY)));
    expect(before.series[29]!.date).toBe(formatDayKey(new Date()));

    const res = await debitForUsage({
      userId,
      model: "qwen3.8-flash",
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });
    expect(res.charged).toBe(3.16); // 0.76 + 2.4

    const after = await getUsageSummary(userId);
    expect(after.monthlySpendCredits - before.monthlySpendCredits).toBeCloseTo(3.16, 6);
    expect(after.series[29]!.credits - before.series[29]!.credits).toBeCloseTo(3.16, 6);
    expect(after.series[29]!.requests - before.series[29]!.requests).toBe(1);
    expect(after.includedCredits - before.includedCredits).toBeCloseTo(-3.16, 6);
    expect(after.creditBalance).toBe(before.creditBalance); // plan covered the charge
    expect(after.byModel.some((m) => m.model === "qwen3.8-flash" && m.credits > 0)).toBe(true);

    // requests table feeds totalRequests / totalTokens / series tokens
    await db.insert(t.requests).values({
      userId,
      model: "qwen3.8-flash",
      status: 200,
      promptTokens: 100,
      completionTokens: 50,
      credits: "0.002100",
      latencyMs: 42,
      streamed: false,
    });
    const after2 = await getUsageSummary(userId);
    expect(after2.totalRequests - after.totalRequests).toBe(1);
    expect(after2.totalTokens - after.totalTokens).toBe(150);
  });

  it("debitFixedCredits charges unit media spend plan-first", async () => {
    await setBalances(1, 5);
    const res = await debitFixedCredits({
      userId,
      model: "grok-imagine-image-2.0",
      credits: 1.5,
      description: "Test fixed media debit",
    });
    expect(res.charged).toBe(1.5);
    expect(res.planRemaining).toBe(0);
    expect(res.balanceRemaining).toBe(4.5);
    expect(res.sourceUsed).toBe("plan");
  });

  it("listRequestLogs is newest-first and clamps the limit", async () => {
    const base = Date.now();
    for (let i = 0; i < 3; i++) {
      await db.insert(t.requests).values({
        userId,
        model: "qwen3.8-flash",
        status: 200,
        promptTokens: 10,
        completionTokens: 5,
        credits: "0.000210",
        latencyMs: 10 + i,
        streamed: i === 0,
        createdAt: new Date(base + i * 1000),
      });
    }

    const logs = await listRequestLogs(userId, { limit: 2 });
    expect(logs).toHaveLength(2);
    expect(new Date(logs[0]!.createdAt).getTime()).toBeGreaterThanOrEqual(
      new Date(logs[1]!.createdAt).getTime(),
    );
    expect(logs[0]!.model).toBe("qwen3.8-flash");
    expect(logs[0]!.credits).toBe(0.00021);
    expect(logs[0]!.streamed).toBe(false); // newest row (i=2)

    const all = await listRequestLogs(userId); // default limit 50
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all.length).toBeLessThanOrEqual(50);

    const clamped = await listRequestLogs(userId, { limit: 5000 });
    expect(clamped.length).toBeLessThanOrEqual(200);
  });

  it("resolvePricing returns zero pricing when model_prices.enabled = false", async () => {
    const modelId = "claude-sonnet-5-5";
    const prev = await db.select().from(t.modelPrices).where(eq(t.modelPrices.modelId, modelId)).limit(1);
    try {
      await db
        .insert(t.modelPrices)
        .values({ modelId, inputCreditsPerM: "5.000000", outputCreditsPerM: "10.000000", enabled: false })
        .onConflictDoUpdate({
          target: t.modelPrices.modelId,
          set: { enabled: false },
        });
      const pricing = await resolvePricing(modelId);
      expect(pricing).toEqual({
        inputCreditsPerM: 0,
        outputCreditsPerM: 0,
        inputUsdPerM: 0,
        outputUsdPerM: 0,
      });
    } finally {
      if (prev[0]) {
        await db
          .update(t.modelPrices)
          .set({
            inputCreditsPerM: prev[0].inputCreditsPerM,
            outputCreditsPerM: prev[0].outputCreditsPerM,
            enabled: prev[0].enabled,
          })
          .where(eq(t.modelPrices.modelId, modelId));
      } else {
        await db.delete(t.modelPrices).where(eq(t.modelPrices.modelId, modelId));
      }
    }
  });

  it("getAdminStats computes non-zero upstream costUsd for unitPricing media models", async () => {
    const before = await getAdminStats();
    const [inserted] = await db
      .insert(t.requests)
      .values({
        userId,
        model: "grok-imagine-image-2.0",
        status: 200,
        promptTokens: 0,
        completionTokens: 0,
        credits: "0.204000",
        latencyMs: 120,
        streamed: false,
      })
      .returning({ id: t.requests.id });
    try {
      const after = await getAdminStats();
      expect(after.costUsd - before.costUsd).toBeCloseTo(0.004, 6);
    } finally {
      if (inserted?.id) {
        await db.delete(t.requests).where(eq(t.requests.id, inserted.id));
      }
    }
  });
});
