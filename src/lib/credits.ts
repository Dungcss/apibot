/**
 * Credit accounting — the single source of truth for money movement.
 *
 * Rules (locked, see AGENTS.md):
 *  - credits are numeric(18,6) in the DB; `string` for DB values, `number` for display.
 *  - spend order: PLAN credits first, then top-up balance.
 *  - balance changes go through atomic SQL (UPDATE ... SET col = col - $x ... RETURNING),
 *    never read-modify-write in JS, so concurrent requests can never go negative.
 *
 * Public contract (other agents code against it):
 *  - maybeRolloverUser(user)            — called by getSessionUser/authenticateApiKey.
 *  - debitForUsage(opts)                — gateway charges for a completion.
 *  - grantTopup(userId, credits, desc, paymentId?) — payments settlement.
 *  - settlePlanPurchase(userId, planId, credits, paymentId?) — plan purchase settlement.
 *  - getUsageSummary(userId)            — dashboard summary.
 *  - listRequestLogs(userId, opts?)     — request log table.
 */
import { and, desc, eq, sql } from "drizzle-orm";

import { db, pg } from "@/db/client";
import * as t from "@/db/schema";
import { env } from "@/lib/env";
import { creditsToDbString, formatDayKey, round6, toNumber } from "@/lib/format";
import { computeCredits, findModel } from "@/lib/models";
import type { ModelPricing } from "@/lib/models";
import { planOf, PLAN_CREDITS_ROLLOVER } from "@/lib/plans";
import type { PlanId } from "@/lib/plans";
import type { RequestLogRow, UsagePoint, UsageSummary } from "@/lib/types";

export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const MS_PER_DAY = 86_400_000;
/** 30-day plan cycle, matching src/lib/plans.ts. */
const CYCLE_DAYS = 30;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: string | null | undefined): v is string =>
  typeof v === "string" && UUID_RE.test(v);

/** Result of a debit — mirrors the contract in the lead's brief. */
export type DebitResult = {
  charged: number;
  planRemaining: number;
  balanceRemaining: number;
  sourceUsed: "plan" | "balance" | "none";
};

const ZERO_PRICING: ModelPricing = {
  inputCreditsPerM: 0,
  outputCreditsPerM: 0,
  inputUsdPerM: 0,
  outputUsdPerM: 0,
};

/**
 * Effective pricing for a model: runtime override from `model_prices` wins
 * over the catalog. When `model_prices.enabled === false` (disabled), NEVER
 * fall back to catalog pricing — returns zero pricing so disabled overrides do
 * not accidentally fall back.
 */
export async function resolvePricing(model: string): Promise<ModelPricing> {
  const [override] = await db
    .select({
      input: t.modelPrices.inputCreditsPerM,
      output: t.modelPrices.outputCreditsPerM,
      enabled: t.modelPrices.enabled,
    })
    .from(t.modelPrices)
    .where(eq(t.modelPrices.modelId, model))
    .limit(1);
  if (override) {
    if (!override.enabled) return ZERO_PRICING;
    return {
      inputCreditsPerM: toNumber(override.input),
      outputCreditsPerM: toNumber(override.output),
      inputUsdPerM: 0,
      outputUsdPerM: 0,
    };
  }
  const catalog = findModel(model);
  if (catalog) return catalog.pricing;
  return ZERO_PRICING;
}

/**
 * Idempotent, fast. Called by getSessionUser/authenticateApiKey in src/lib/auth.ts.
 * Skips the DB transaction entirely whenever the current paid cycle hasn't expired.
 */
export async function maybeRolloverUser(user: t.User): Promise<t.User> {
  const plan = planOf(user.plan);
  if (plan.id === "free") return user;
  if (user.planRenewsAt && user.planRenewsAt.getTime() > Date.now()) {
    return user;
  }

  const included = plan.includedCredits;
  const creditsExpr = PLAN_CREDITS_ROLLOVER
    ? sql`${t.users.planCredits} + ${creditsToDbString(included)}::numeric`
    : sql`${creditsToDbString(included)}::numeric`;

  const now = new Date();
  const renewsAt = new Date(now.getTime() + CYCLE_DAYS * MS_PER_DAY);

  const renewed = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(t.users)
      .set({
        planCredits: creditsExpr,
        planCycleStart: now,
        planRenewsAt: renewsAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(t.users.id, user.id),
          sql`${t.users.plan} <> 'free'`,
          sql`(${t.users.planRenewsAt} is null or ${t.users.planRenewsAt} <= now())`,
        ),
      )
      .returning();
    if (!row) return null;
    await tx.insert(t.usageLedger).values({
      userId: user.id,
      kind: "plan_grant",
      credits: creditsToDbString(included),
      source: "plan",
      description: `Tự động gia hạn chu kỳ — gói ${plan.name}`,
    });
    return row;
  });

  return renewed ?? user;
}

async function atomicSpendCredits(opts: {
  userId: string;
  model: string;
  charged: number;
  description: string;
  requestId?: string;
}): Promise<DebitResult> {
  if (env.BILLING_DISABLED) {
    return { charged: 0, planRemaining: 0, balanceRemaining: 0, sourceUsed: "none" };
  }
  const charged = Math.max(0, round6(toNumber(opts.charged)));
  const chargedStr = creditsToDbString(charged);

  return db.transaction(async (tx) => {
    const [before] = await tx
      .select({
        planCredits: t.users.planCredits,
        creditBalance: t.users.creditBalance,
      })
      .from(t.users)
      .where(eq(t.users.id, opts.userId))
      .limit(1);
    if (!before) throw new Error("Không tìm thấy người dùng");

    const [after] = await tx
      .update(t.users)
      .set({
        planCredits: sql`greatest(${t.users.planCredits} - ${chargedStr}::numeric, 0::numeric)`,
        creditBalance: sql`greatest(${t.users.creditBalance} - greatest(${chargedStr}::numeric - ${t.users.planCredits}, 0::numeric), 0::numeric)`,
        updatedAt: new Date(),
      })
      .where(eq(t.users.id, opts.userId))
      .returning({
        planCredits: t.users.planCredits,
        creditBalance: t.users.creditBalance,
      });
    if (!after) throw new Error("Không tìm thấy người dùng");

    const fromPlan = Math.min(toNumber(before.planCredits), charged);
    const fromBalance = Math.min(toNumber(before.creditBalance), charged - fromPlan);
    const sourceUsed: DebitResult["sourceUsed"] =
      charged <= 0 ? "none" : fromPlan > 0 ? "plan" : fromBalance > 0 ? "balance" : "none";

    await tx.insert(t.usageLedger).values({
      userId: opts.userId,
      kind: "request",
      credits: creditsToDbString(-charged),
      source: sourceUsed,
      model: opts.model,
      requestId: isUuid(opts.requestId) ? opts.requestId : null,
      description: opts.description,
    });

    return {
      charged,
      planRemaining: toNumber(after.planCredits),
      balanceRemaining: toNumber(after.creditBalance),
      sourceUsed,
    };
  });
}

/**
 * Atomic spend for one token-priced gateway request.
 * Accepts optional `pricingOverride` from gateway pre-flight to avoid a redundant DB lookup.
 */
export async function debitForUsage(opts: {
  userId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  requestId?: string;
  streamed?: boolean;
  pricingOverride?: ModelPricing;
}): Promise<DebitResult> {
  if (env.BILLING_DISABLED) {
    return { charged: 0, planRemaining: 0, balanceRemaining: 0, sourceUsed: "none" };
  }
  const promptTokens = Math.max(0, Math.trunc(opts.promptTokens || 0));
  const completionTokens = Math.max(0, Math.trunc(opts.completionTokens || 0));
  const pricing = opts.pricingOverride ?? (await resolvePricing(opts.model));
  const charged = Math.max(0, round6(computeCredits({ pricing }, promptTokens, completionTokens)));

  return atomicSpendCredits({
    userId: opts.userId,
    model: opts.model,
    charged,
    requestId: opts.requestId,
    description: `Gọi model ${opts.model}: ${promptTokens} prompt + ${completionTokens} completion tokens`,
  });
}

/**
 * Atomic spend of a fixed credit amount (for image, video, speech/STT unit-priced requests).
 */
export async function debitFixedCredits(opts: {
  userId: string;
  model: string;
  credits: number;
  description?: string;
  requestId?: string;
}): Promise<DebitResult> {
  return atomicSpendCredits({
    userId: opts.userId,
    model: opts.model,
    charged: opts.credits,
    requestId: opts.requestId,
    description: opts.description ?? `Gọi model ${opts.model}`,
  });
}

/**
 * Top-up credits (never expire). The payments agent calls this on settlement.
 *
 * Idempotency note: this function itself is NOT idempotent (each call adds);
 * callers must guard duplicate settlement — the payments table's status
 * transition (pending → paid, atomic) is the natural place. `paymentId` is
 * stored in usage_ledger.request_id when it is a valid uuid, for auditing.
 */
export async function grantTopup(
  userId: string,
  credits: number,
  description: string,
  paymentId?: string,
  tx?: DbTx,
): Promise<void> {
  const amount = Math.max(0, toNumber(credits));
  const amountStr = creditsToDbString(amount);

  const run = async (trx: DbTx) => {
    await trx
      .update(t.users)
      .set({
        creditBalance: sql`${t.users.creditBalance} + ${amountStr}::numeric`,
        updatedAt: new Date(),
      })
      .where(eq(t.users.id, userId));
    await trx.insert(t.usageLedger).values({
      userId,
      kind: "topup",
      credits: amountStr,
      source: "balance",
      description: description || "Nạp credit",
      requestId: isUuid(paymentId) ? paymentId : null,
    });
  };

  if (tx) {
    await run(tx);
  } else {
    await db.transaction(run);
  }
}

/**
 * Plan purchase settlement: sets users.plan, plan credits, and a fresh 30-day
 * cycle, plus one usage_ledger row (kind "plan_grant", source "plan").
 * Called by the payments agent when a plan payment is marked paid.
 */
export async function settlePlanPurchase(
  userId: string,
  planId: PlanId,
  credits: number,
  paymentId?: string,
  tx?: DbTx,
): Promise<void> {
  const plan = planOf(planId);
  const amount = Math.max(0, toNumber(credits));
  const amountStr = creditsToDbString(amount);
  const now = new Date();
  const renewsAt = new Date(now.getTime() + CYCLE_DAYS * MS_PER_DAY);

  const run = async (trx: DbTx) => {
    await trx
      .update(t.users)
      .set({
        plan: plan.id,
        planCredits: amountStr,
        planCycleStart: now,
        planRenewsAt: renewsAt,
        updatedAt: now,
      })
      .where(eq(t.users.id, userId));
    await trx.insert(t.usageLedger).values({
      userId,
      kind: "plan_grant",
      credits: amountStr,
      source: "plan",
      description: `Thanh toán gói ${plan.name}`,
      requestId: isUuid(paymentId) ? paymentId : null,
    });
  };

  if (tx) {
    await run(tx);
  } else {
    await db.transaction(run);
  }
}

/**
 * Dashboard summary.
 *  - creditBalance / includedCredits: current top-up balance and plan credits.
 *  - monthlySpendCredits: credits spent (ledger kind "request") since the
 *    user's current plan cycle start (calendar month for free users).
 *  - totalRequests / totalTokens: all-time, from the requests table.
 *  - series: 30 daily points (Asia/Ho_Chi_Minh), zeros filled; credits and
 *    request counts from usage_ledger, tokens from requests.
 *  - byModel: top 10 models by credits spent this cycle.
 */
export async function getUsageSummary(userId: string): Promise<UsageSummary> {
  const [user] = await db
    .select({
      planCredits: t.users.planCredits,
      creditBalance: t.users.creditBalance,
      planCycleStart: t.users.planCycleStart,
    })
    .from(t.users)
    .where(eq(t.users.id, userId))
    .limit(1);

  const now = new Date();
  const todayKey = formatDayKey(now); // YYYY-MM-DD in Asia/Ho_Chi_Minh
  const midnight = new Date(`${todayKey}T00:00:00+07:00`); // VN has no DST
  const monthStart = new Date(`${todayKey.slice(0, 7)}-01T00:00:00+07:00`);
  const cycleStart = user?.planCycleStart ?? monthStart;
  const seriesStart = new Date(midnight.getTime() - 29 * MS_PER_DAY);

  const [spendRows, ledgerRows, requestRows, totalsRows, modelRows] = await Promise.all([
    pg`
      select coalesce(sum(-credits), 0)::numeric as s
      from usage_ledger
      where user_id = ${userId}::uuid and kind = 'request' and created_at >= ${cycleStart.toISOString()}`,
    pg`
      select to_char((created_at at time zone 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') as day,
             count(*)::int as requests,
             coalesce(sum(-credits), 0)::numeric as credits
      from usage_ledger
      where user_id = ${userId}::uuid and kind = 'request' and created_at >= ${seriesStart.toISOString()}
      group by 1`,
    pg`
      select to_char((created_at at time zone 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') as day,
             count(*)::int as requests,
             coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as tokens
      from requests
      where user_id = ${userId}::uuid and created_at >= ${seriesStart.toISOString()}
      group by 1`,
    pg`
      select count(*)::int as requests,
             coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as tokens
      from requests
      where user_id = ${userId}::uuid`,
    pg`
      select coalesce(model, '') as model,
             coalesce(sum(-credits), 0)::numeric as credits,
             count(*)::int as requests
      from usage_ledger
      where user_id = ${userId}::uuid and kind = 'request' and created_at >= ${cycleStart.toISOString()}
      group by model
      order by credits desc
      limit 10`,
  ]);

  // 30 daily points, oldest first, zero-filled.
  const points: UsagePoint[] = [];
  const byDay = new Map<string, UsagePoint>();
  for (let i = 29; i >= 0; i--) {
    const p: UsagePoint = {
      date: formatDayKey(new Date(midnight.getTime() - i * MS_PER_DAY)),
      credits: 0,
      requests: 0,
      tokens: 0,
    };
    points.push(p);
    byDay.set(p.date, p);
  }
  for (const row of ledgerRows) {
    const p = byDay.get(String(row.day));
    if (!p) continue;
    p.credits = toNumber(row.credits);
    p.requests = toNumber(row.requests);
  }
  for (const row of requestRows) {
    const p = byDay.get(String(row.day));
    if (!p) continue;
    p.tokens = toNumber(row.tokens);
    // Prefer the ledger's request count; fall back to the requests table
    // (e.g. when billing is disabled but requests are still logged).
    if (p.requests === 0) p.requests = toNumber(row.requests);
  }

  const totals = totalsRows[0];
  return {
    creditBalance: toNumber(user?.creditBalance),
    includedCredits: toNumber(user?.planCredits),
    monthlySpendCredits: toNumber(spendRows[0]?.s),
    totalRequests: toNumber(totals?.requests),
    totalTokens: toNumber(totals?.tokens),
    series: points,
    byModel: modelRows.map((r) => ({
      model: String(r.model ?? ""),
      credits: toNumber(r.credits),
      requests: toNumber(r.requests),
    })),
  };
}

/** Newest first; default limit 50, max 200. */
export async function listRequestLogs(
  userId: string,
  opts: { limit?: number } = {},
): Promise<RequestLogRow[]> {
  const limit = Number.isFinite(opts.limit)
    ? Math.min(200, Math.max(1, Math.trunc(opts.limit as number)))
    : 50;

  const rows = await db
    .select({
      id: t.requests.id,
      createdAt: t.requests.createdAt,
      model: t.requests.model,
      status: t.requests.status,
      promptTokens: t.requests.promptTokens,
      completionTokens: t.requests.completionTokens,
      credits: t.requests.credits,
      latencyMs: t.requests.latencyMs,
      streamed: t.requests.streamed,
    })
    .from(t.requests)
    .where(eq(t.requests.userId, userId))
    .orderBy(desc(t.requests.createdAt))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    model: r.model,
    status: r.status,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    credits: toNumber(r.credits),
    latencyMs: r.latencyMs,
    streamed: r.streamed,
  }));
}
