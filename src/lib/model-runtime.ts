/**
 * Server-only runtime model resolution & short-TTL cache over `model_prices`.
 * Single source of truth used by `/`, `/docs`, `/v1/models`, and all `/v1/*` gateways.
 */

import { db } from "@/db/client";
import * as t from "@/db/schema";
import { CATALOG, findModel, type CatalogModel } from "@/lib/models";
import { toNumber } from "@/lib/format";

type PriceOverride = {
  inputCreditsPerM: number;
  outputCreditsPerM: number;
  enabled: boolean;
};

const CACHE_TTL_MS = 15_000;
let overrideCache: { expiresAt: number; map: Map<string, PriceOverride> } | null = null;

/** Call after admin updates `model_prices` so overrides take effect immediately. */
export function invalidateModelPricesCache(): void {
  overrideCache = null;
}

async function loadOverrides(): Promise<Map<string, PriceOverride> | null> {
  const now = Date.now();
  if (overrideCache && overrideCache.expiresAt > now) {
    return overrideCache.map;
  }
  try {
    const rows = await db.select().from(t.modelPrices);
    const map = new Map<string, PriceOverride>();
    for (const r of rows) {
      map.set(r.modelId, {
        inputCreditsPerM: toNumber(r.inputCreditsPerM),
        outputCreditsPerM: toNumber(r.outputCreditsPerM),
        enabled: r.enabled,
      });
    }
    overrideCache = { expiresAt: now + CACHE_TTL_MS, map };
    return map;
  } catch {
    return null;
  }
}

function applyOverride(m: CatalogModel, o: PriceOverride | undefined): CatalogModel {
  if (!o) return m;
  return {
    ...m,
    enabled: o.enabled,
    pricing: {
      ...m.pricing,
      inputCreditsPerM: o.inputCreditsPerM >= 0 ? o.inputCreditsPerM : m.pricing.inputCreditsPerM,
      outputCreditsPerM: o.outputCreditsPerM >= 0 ? o.outputCreditsPerM : m.pricing.outputCreditsPerM,
    },
  };
}

/** Public enabled models merged with runtime `model_prices` overrides (for UI & GET /v1/models). */
export async function resolvePublicModels(): Promise<CatalogModel[]> {
  const map = await loadOverrides();
  if (!map) return CATALOG.filter((m) => m.enabled);
  return CATALOG.map((m) => applyOverride(m, map.get(m.id))).filter((m) => m.enabled);
}

export type RuntimeModelResolution =
  | { status: "ok"; model: CatalogModel }
  | { status: "disabled"; model: CatalogModel }
  | { status: "not_found" };

/** Resolve a model id for gateway execution, enforcing `model_prices.enabled = false`. */
export async function resolveRuntimeModel(modelId: string | null | undefined): Promise<RuntimeModelResolution> {
  const found = findModel(modelId);
  if (!found) return { status: "not_found" };
  const map = await loadOverrides();
  if (!map) return { status: "ok", model: found };
  const merged = applyOverride(found, map.get(found.id));
  if (!merged.enabled) return { status: "disabled", model: merged };
  return { status: "ok", model: merged };
}
