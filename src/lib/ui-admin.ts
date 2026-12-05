/**
 * Admin statistics — SERVER-ONLY (queries the DB via drizzle).
 * Shared by src/app/api/admin/stats/route.ts and src/app/admin/page.tsx.
 */
import { desc, eq, gte, sql } from "drizzle-orm";
import { db } from "@/db/client";
import * as t from "@/db/schema";
import { findModel, USD_TO_VND } from "@/lib/models";
import { toNumber } from "@/lib/format";
import type { RequestLogRow } from "@/lib/types";

export type AdminStats = {
  revenue: { totalVnd: number; byMethod: Record<string, { count: number; vnd: number }> };
  costUsd: number;
  costVnd: number;
  marginPercent: number;
  requests: { total24h: number; tokens24h: number; credits24h: number };
  recent: RequestLogRow[];
  modelPrices: { modelId: string; inputCreditsPerM: number; outputCreditsPerM: number; enabled: boolean; updatedAt: string }[];
};

export async function getAdminStats(): Promise<AdminStats> {
  const since24h = new Date(Date.now() - 24 * 3600 * 1000);

  const [revenueRows, costRows, r24Rows, recentRows, priceRows] = await Promise.all([
    db
      .select({
        method: t.payments.method,
        count: sql<string>`count(*)`,
        vnd: sql<string>`coalesce(sum(${t.payments.amountVnd}), 0)`,
      })
      .from(t.payments)
      .where(eq(t.payments.status, "paid"))
      .groupBy(t.payments.method),
    db
      .select({
        model: t.requests.model,
        promptTokens: sql<string>`coalesce(sum(${t.requests.promptTokens}), 0)`,
        completionTokens: sql<string>`coalesce(sum(${t.requests.completionTokens}), 0)`,
        credits: sql<string>`coalesce(sum(${t.requests.credits}), 0)`,
      })
      .from(t.requests)
      .groupBy(t.requests.model),
    db
      .select({
        total: sql<string>`count(*)`,
        tokens: sql<string>`coalesce(sum(${t.requests.promptTokens} + ${t.requests.completionTokens}), 0)`,
        credits: sql<string>`coalesce(sum(${t.requests.credits}), 0)`,
      })
      .from(t.requests)
      .where(gte(t.requests.createdAt, since24h)),
    db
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
      .orderBy(desc(t.requests.createdAt))
      .limit(50),
    db.select().from(t.modelPrices).orderBy(t.modelPrices.modelId),
  ]);

  const byMethod: Record<string, { count: number; vnd: number }> = {};
  let totalVnd = 0;
  for (const r of revenueRows) {
    const vnd = toNumber(r.vnd);
    byMethod[r.method] = { count: toNumber(r.count), vnd };
    totalVnd += vnd;
  }

  let costUsd = 0;
  for (const r of costRows) {
    const model = findModel(r.model);
    if (!model) continue;
    if (model.unitPricing) {
      if (model.unitPricing.creditsPerUnit > 0 && model.unitPricing.usdPerUnit > 0) {
        costUsd += (toNumber(r.credits) / model.unitPricing.creditsPerUnit) * model.unitPricing.usdPerUnit;
      }
      continue;
    }
    costUsd +=
      (toNumber(r.promptTokens) / 1e6) * model.pricing.inputUsdPerM +
      (toNumber(r.completionTokens) / 1e6) * model.pricing.outputUsdPerM;
  }
  const costVnd = costUsd * USD_TO_VND;
  const marginPercent = totalVnd > 0 ? Math.round(((totalVnd - costVnd) / totalVnd) * 100) : 0;

  const r24 = r24Rows[0];

  const recent: RequestLogRow[] = recentRows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt.toISOString(),
    model: r.model,
    status: r.status,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    credits: toNumber(r.credits),
    latencyMs: r.latencyMs,
    streamed: r.streamed,
  }));

  const modelPrices = priceRows.map((p) => ({
    modelId: p.modelId,
    inputCreditsPerM: toNumber(p.inputCreditsPerM),
    outputCreditsPerM: toNumber(p.outputCreditsPerM),
    enabled: p.enabled,
    updatedAt: p.updatedAt.toISOString(),
  }));

  return {
    revenue: { totalVnd, byMethod },
    costUsd,
    costVnd,
    marginPercent,
    requests: {
      total24h: toNumber(r24?.total),
      tokens24h: toNumber(r24?.tokens),
      credits24h: toNumber(r24?.credits),
    },
    recent,
    modelPrices,
  };
}
