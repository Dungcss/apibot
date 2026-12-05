"use client";

import { useMemo, useState } from "react";
import { Loader2, Save, Search } from "lucide-react";
import type { CatalogModel, ModelKind } from "@/lib/models";
import { marginPercent } from "@/lib/models";
import { formatCredits, formatPercent } from "@/lib/format";
import { MODEL_KIND_LABEL, VENDOR_BADGE } from "@/lib/ui";

type Row = { model: CatalogModel; isOverride: boolean };
type Edit = { input: string; output: string; enabled: boolean; saved: boolean };
type Baseline = { input: number; output: number; enabled: boolean; isOverride: boolean };

/**
 * Bảng sửa giá runtime (model_prices) — chỉ admin.
 * PATCH /api/admin/prices { modelId, inputCreditsPerM?, outputCreditsPerM?, enabled? }.
 */
export function PriceEditor({ rows }: { rows: Row[] }) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | ModelKind>("all");
  const [baselines, setBaselines] = useState<Record<string, Baseline>>(() =>
    Object.fromEntries(
      rows.map((r) => [
        r.model.id,
        {
          input: r.model.pricing.inputCreditsPerM,
          output: r.model.pricing.outputCreditsPerM,
          enabled: r.model.enabled,
          isOverride: r.isOverride,
        },
      ]),
    ),
  );
  const [edits, setEdits] = useState<Record<string, Edit>>(() =>
    Object.fromEntries(
      rows.map((r) => [
        r.model.id,
        {
          input: String(r.model.pricing.inputCreditsPerM),
          output: String(r.model.pricing.outputCreditsPerM),
          enabled: r.model.enabled,
          saved: false,
        },
      ]),
    ),
  );
  const [saving, setSaving] = useState<string | null>(null);
  const [err, setErr] = useState<Record<string, string>>({});

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(({ model }) => {
      if (kind !== "all" && model.kind !== kind) return false;
      if (!q) return true;
      return (
        model.id.toLowerCase().includes(q) ||
        model.name.toLowerCase().includes(q) ||
        model.vendor.toLowerCase().includes(q)
      );
    });
  }, [rows, query, kind]);

  function patch(id: string, p: Partial<Edit>) {
    setEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...p } }));
  }

  async function save(id: string) {
    const e = edits[id];
    const nextIn = Number(e.input);
    const nextOut = Number(e.output);
    if (!Number.isFinite(nextIn) || nextIn < 0 || !Number.isFinite(nextOut) || nextOut < 0) {
      setErr((prev) => ({ ...prev, [id]: "Giá phải là số không âm." }));
      return;
    }
    setSaving(id);
    setErr((prev) => ({ ...prev, [id]: "" }));
    try {
      const res = await fetch("/api/admin/prices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          modelId: id,
          inputCreditsPerM: nextIn,
          outputCreditsPerM: nextOut,
          enabled: e.enabled,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setErr((prev) => ({ ...prev, [id]: data?.error?.message ?? `Lỗi ${res.status}` }));
        return;
      }
      setBaselines((prev) => ({
        ...prev,
        [id]: { input: nextIn, output: nextOut, enabled: e.enabled, isOverride: true },
      }));
      patch(id, { saved: true });
      setTimeout(() => patch(id, { saved: false }), 2500);
    } catch {
      setErr((prev) => ({ ...prev, [id]: "Không thể kết nối máy chủ." }));
    } finally {
      setSaving(null);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#878787]" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm model trong bảng giá…"
            aria-label="Tìm model trong bảng giá"
            className="input pl-9"
          />
        </div>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Lọc bảng giá theo nhóm">
          {(["all", "chat", "image", "video", "audio"] as const).map((k) => {
            const active = kind === k;
            const label = k === "all" ? `Tất cả (${rows.length})` : MODEL_KIND_LABEL[k];
            return (
              <button
                key={k}
                type="button"
                aria-pressed={active}
                onClick={() => setKind(k)}
                className={`rounded-[4px] border px-2.5 py-1 font-mono text-xs transition-colors ${
                  active
                    ? "border-[#fafafa] bg-[#fafafa] font-medium text-[#0c0c0c]"
                    : "border-[#2e2e2e] bg-[#161616] text-[#aeaeae] hover:border-[#4b4b4b] hover:text-[#fafafa]"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div role="region" aria-label="Bảng chỉnh sửa giá runtime" tabIndex={0} className="card overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Chỉnh sửa giá credits và trạng thái mở bán cho từng model</caption>
          <thead>
            <tr>
              <th scope="col" className="th">Model</th>
              <th scope="col" className="th">Hãng</th>
              <th scope="col" className="th">Credits / 1M input</th>
              <th scope="col" className="th">Credits / 1M output</th>
              <th scope="col" className="th">Bật bán</th>
              <th scope="col" className="th">Biên dự kiến</th>
              <th scope="col" className="th text-right">Lưu</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map(({ model }) => {
              const e = edits[model.id];
              const base = baselines[model.id] ?? {
                input: model.pricing.inputCreditsPerM,
                output: model.pricing.outputCreditsPerM,
                enabled: model.enabled,
                isOverride: false,
              };
              const isUnitOnly =
                Boolean(model.unitPricing) &&
                base.input === 0 &&
                base.output === 0 &&
                model.pricing.inputUsdPerM === 0 &&
                model.pricing.outputUsdPerM === 0;
              const isFree =
                !model.unitPricing &&
                model.pricing.inputCreditsPerM === 0 &&
                model.pricing.outputCreditsPerM === 0 &&
                model.pricing.inputUsdPerM === 0 &&
                model.pricing.outputUsdPerM === 0;

              const edited =
                e &&
                (Number(e.input) !== base.input ||
                  Number(e.output) !== base.output ||
                  e.enabled !== base.enabled);
              const preview =
                e !== undefined && !isUnitOnly
                  ? marginPercent({
                      ...model,
                      pricing: {
                        ...model.pricing,
                        inputCreditsPerM: Number(e.input) || 0,
                        outputCreditsPerM: Number(e.output) || 0,
                      },
                    })
                  : 0;
              return (
                <tr key={model.id} className="hover:bg-[#1a1a1a]">
                  <td className="td">
                    <code className="inline-code">{model.id}</code>
                    <div className="mt-1 text-xs text-[#8f8f8f]">
                      {model.name}
                      {model.unitPricing
                        ? ` · ${formatCredits(model.unitPricing.creditsPerUnit)} cr/${model.unitPricing.unitVi}`
                        : ""}
                    </div>
                    {base.isOverride ? (
                      <span className="badge mt-1 border border-[#c9b28a]/40 bg-[#c9b28a]/10 text-[#c9b28a]">
                        đã ghi đè
                      </span>
                    ) : null}
                  </td>
                  <td className="td whitespace-nowrap">
                    <span className={`badge border ${VENDOR_BADGE[model.vendor] ?? "border-[#2e2e2e] bg-[#1a1a1a] text-[#dbdbdb]"}`}>
                      {model.vendor}
                    </span>
                  </td>
                  {isUnitOnly ? (
                    <td className="td text-xs text-[#878787]" colSpan={2}>
                      Giá cố định theo đơn vị ({formatCredits(model.unitPricing!.creditsPerUnit)} cr / {model.unitPricing!.unitVi}) — hỗ trợ bật/tắt bán
                    </td>
                  ) : (
                    <>
                      <td className="td">
                        <input
                          className="input w-28 font-mono"
                          inputMode="decimal"
                          aria-label={`Giá input ${model.id}`}
                          value={e?.input ?? ""}
                          onChange={(ev) => patch(model.id, { input: ev.target.value })}
                        />
                      </td>
                      <td className="td">
                        <input
                          className="input w-28 font-mono"
                          inputMode="decimal"
                          aria-label={`Giá output ${model.id}`}
                          value={e?.output ?? ""}
                          onChange={(ev) => patch(model.id, { output: ev.target.value })}
                        />
                      </td>
                    </>
                  )}
                  <td className="td">
                    <input
                      type="checkbox"
                      aria-label={`Bật bán ${model.id}`}
                      className="h-4 w-4 accent-[#fafafa]"
                      checked={e?.enabled ?? model.enabled}
                      onChange={(ev) => patch(model.id, { enabled: ev.target.checked })}
                    />
                  </td>
                  <td className="td whitespace-nowrap font-mono text-[#fafafa]">
                    {isUnitOnly || isFree ? <span className="text-[#878787]">—</span> : formatPercent(preview)}
                  </td>
                  <td className="td text-right">
                    {e?.saved ? <span className="mr-2 font-mono text-xs text-[#8fbb9a]">Đã lưu ✓</span> : null}
                    {err[model.id] ? <div className="mb-1 text-xs text-[#c98a88]">{err[model.id]}</div> : null}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={!edited || saving === model.id}
                      onClick={() => save(model.id)}
                    >
                      {saving === model.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Save className="h-3.5 w-3.5" aria-hidden="true" />}
                      Lưu
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}