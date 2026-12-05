"use client";

import { useMemo, useState } from "react";
import { Check, Copy, Search } from "lucide-react";
import type { CatalogModel, ModelKind } from "@/lib/models";
import { CREDIT_VND } from "@/lib/plans";
import { formatCredits, formatNumber, formatVnd } from "@/lib/format";
import { copyText, MODEL_KIND_LABEL, VENDOR_BADGE } from "@/lib/ui";

const KIND_TABS: Array<{ id: "all" | ModelKind; label: string }> = [
  { id: "all", label: "Tất cả" },
  { id: "chat", label: MODEL_KIND_LABEL.chat },
  { id: "image", label: MODEL_KIND_LABEL.image },
  { id: "video", label: MODEL_KIND_LABEL.video },
  { id: "audio", label: MODEL_KIND_LABEL.audio },
];

function formatContextShort(tokens: number): string {
  if (tokens <= 0) return "—";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return formatNumber(tokens);
}

function endpointLabel(m: CatalogModel): string {
  if (m.kind === "chat") return "Chat · Messages · Responses";
  return m.endpoints[0] ?? "/v1";
}

export function ModelCatalogTable({ models }: { models: CatalogModel[] }) {
  const [kind, setKind] = useState<"all" | ModelKind>("all");
  const [query, setQuery] = useState("");
  const [vendor, setVendor] = useState<string>("all");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const kindCounts = useMemo(() => {
    const counts: Record<"all" | ModelKind, number> = {
      all: models.length,
      chat: 0,
      image: 0,
      video: 0,
      audio: 0,
    };
    for (const m of models) counts[m.kind] += 1;
    return counts;
  }, [models]);

  const kindScoped = useMemo(() => {
    if (kind === "all") return models;
    return models.filter((m) => m.kind === kind);
  }, [models, kind]);

  const vendors = useMemo(() => {
    const set = new Set<string>();
    for (const m of kindScoped) set.add(m.vendor);
    return Array.from(set);
  }, [kindScoped]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return kindScoped.filter((m) => {
      if (vendor !== "all" && m.vendor !== vendor) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.vendor.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q) ||
        m.endpoints.some((e) => e.toLowerCase().includes(q))
      );
    });
  }, [kindScoped, query, vendor]);

  function handleSelectKind(next: "all" | ModelKind) {
    setKind(next);
    setVendor("all");
  }

  async function copyModelId(id: string) {
    if (await copyText(id)) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    }
  }

  return (
    <div className="space-y-4">
      {/* Modality filter pills */}
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Lọc theo nhóm mô hình">
        {KIND_TABS.map((t) => {
          const active = kind === t.id;
          return (
            <button
              key={t.id}
              id={`kind-filter-${t.id}`}
              type="button"
              aria-pressed={active}
              onClick={() => handleSelectKind(t.id)}
              className={`rounded-[4px] border px-3 py-1.5 font-mono text-xs transition-colors ${
                active
                  ? "border-[#fafafa] bg-[#fafafa] font-medium text-[#0c0c0c]"
                  : "border-[#2e2e2e] bg-[#161616] text-[#aeaeae] hover:border-[#4b4b4b] hover:text-[#fafafa]"
              }`}
            >
              {t.label} ({kindCounts[t.id]})
            </button>
          );
        })}
      </div>

      {/* Search + vendor filter pills */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#878787]" aria-hidden="true" />
          <input
            id="model-search-input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm mã, tên mô hình hoặc endpoint…"
            aria-label="Tìm kiếm mô hình"
            className="input pl-9"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Lọc theo hãng">
          <button
            id="vendor-filter-all"
            type="button"
            aria-pressed={vendor === "all"}
            onClick={() => setVendor("all")}
            className={`rounded-[4px] border px-2.5 py-1 font-mono text-xs transition-colors ${
              vendor === "all"
                ? "border-[#fafafa] bg-[#fafafa] font-medium text-[#0c0c0c]"
                : "border-[#2e2e2e] bg-[#161616] text-[#aeaeae] hover:border-[#4b4b4b] hover:text-[#fafafa]"
            }`}
          >
            Tất cả hãng ({kindScoped.length})
          </button>
          {vendors.map((v) => {
            const active = vendor === v;
            const slug = v.toLowerCase().replace(/[^a-z0-9]+/g, "-");
            return (
              <button
                key={v}
                id={`vendor-filter-${slug}`}
                type="button"
                aria-pressed={active}
                onClick={() => setVendor(v)}
                className={`rounded-[4px] border px-2.5 py-1 font-mono text-xs transition-colors ${
                  active
                    ? "border-[#fafafa] bg-[#fafafa] font-medium text-[#0c0c0c]"
                    : "border-[#2e2e2e] bg-[#161616] text-[#aeaeae] hover:border-[#4b4b4b] hover:text-[#fafafa]"
                }`}
              >
                {v}
              </button>
            );
          })}
        </div>
      </div>

      {/* Catalog table */}
      <div
        role="region"
        aria-label="Bảng danh mục mô hình và bảng giá"
        tabIndex={0}
        className="overflow-x-auto rounded-[6px] border border-[#2e2e2e] bg-[#161616]"
      >
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Danh sách các mô hình đang mở bán kèm endpoint và đơn giá credits</caption>
          <thead>
            <tr>
              <th scope="col" className="th">Mô hình</th>
              <th scope="col" className="th">Hãng</th>
              <th scope="col" className="th">Endpoint &amp; Khả năng</th>
              <th scope="col" className="th">Ngữ cảnh</th>
              <th scope="col" className="th text-right">Đơn giá Input / Đơn vị</th>
              <th scope="col" className="th text-right">Đơn giá Output</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td className="td py-8 text-center text-[#8f8f8f]" colSpan={6}>
                  Không tìm thấy mô hình nào khớp từ khóa “{query}”.
                </td>
              </tr>
            ) : (
              filtered.map((m) => {
                const hasTokenPrice = m.pricing.inputCreditsPerM > 0 || m.pricing.outputCreditsPerM > 0;
                const isFree = !hasTokenPrice && (!m.unitPricing || m.unitPricing.creditsPerUnit <= 0);

                return (
                  <tr key={m.id} className="transition-colors hover:bg-[#1a1a1a]">
                    <td className="td">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-[#fafafa]">{m.name}</span>
                        <button
                          type="button"
                          onClick={() => copyModelId(m.id)}
                          title="Nhấn để chép mã model"
                          aria-label={`Sao chép mã model ${m.id}`}
                          className="inline-flex items-center gap-1 rounded-[4px] border border-[#2e2e2e] bg-[#0c0c0c] px-1.5 py-0.5 font-mono text-[11px] text-[#aeaeae] transition-colors hover:border-[#4b4b4b] hover:text-[#fafafa]"
                        >
                          <span>{m.id}</span>
                          {copiedId === m.id ? (
                            <Check className="h-3 w-3 text-[#8fbb9a]" aria-hidden="true" />
                          ) : (
                            <Copy className="h-3 w-3 text-[#878787]" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                      <p className="mt-1 max-w-md text-xs text-[#8f8f8f]">{m.description}</p>
                    </td>
                    <td className="td whitespace-nowrap">
                      <span className={`badge border ${VENDOR_BADGE[m.vendor] ?? "border-[#2e2e2e] bg-[#1a1a1a] text-[#dbdbdb]"}`}>
                        {m.vendor}
                      </span>
                    </td>
                    <td className="td">
                      <div className="flex flex-wrap gap-1">
                        <span className="badge border border-[#2e2e2e] bg-[#0c0c0c] font-mono text-[11px] text-[#dbdbdb]">
                          {endpointLabel(m)}
                        </span>
                        {m.tags.includes("free") ? (
                          <span className="badge border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 text-[#8fbb9a]">Miễn phí</span>
                        ) : null}
                        {m.tags.includes("reasoning") ? (
                          <span className="badge border border-[#2e2e2e] bg-[#0c0c0c] text-[#aeaeae]">Reasoning</span>
                        ) : null}
                        {m.supports.vision ? (
                          <span className="badge border border-[#2e2e2e] bg-[#0c0c0c] text-[#aeaeae]">Vision</span>
                        ) : null}
                        {m.supports.tools ? (
                          <span className="badge border border-[#2e2e2e] bg-[#0c0c0c] text-[#aeaeae]">Tools</span>
                        ) : null}
                      </div>
                    </td>
                    <td className="td whitespace-nowrap font-mono text-xs text-[#aeaeae]">
                      {formatContextShort(m.contextWindow)}
                    </td>

                    {hasTokenPrice ? (
                      <>
                        <td className="td whitespace-nowrap text-right">
                          <div className="font-mono font-medium text-[#fafafa]">
                            {formatCredits(m.pricing.inputCreditsPerM)} cr / 1M
                          </div>
                          <div className="font-mono text-[11px] text-[#878787]">
                            {formatVnd(m.pricing.inputCreditsPerM * CREDIT_VND)}
                          </div>
                        </td>
                        <td className="td whitespace-nowrap text-right">
                          <div className="font-mono font-medium text-[#fafafa]">
                            {formatCredits(m.pricing.outputCreditsPerM)} cr / 1M
                          </div>
                          <div className="font-mono text-[11px] text-[#878787]">
                            {formatVnd(m.pricing.outputCreditsPerM * CREDIT_VND)}
                          </div>
                        </td>
                      </>
                    ) : isFree ? (
                      <td className="td whitespace-nowrap text-right" colSpan={2}>
                        <span className="badge border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 font-mono text-[#8fbb9a]">
                          Miễn phí · 0 cr
                        </span>
                      </td>
                    ) : (
                      <td className="td whitespace-nowrap text-right" colSpan={2}>
                        <div className="font-mono font-medium text-[#fafafa]">
                          {formatCredits(m.unitPricing!.creditsPerUnit)} cr / {m.unitPricing!.unitVi}
                        </div>
                        <div className="font-mono text-[11px] text-[#878787]">
                          {formatVnd(m.unitPricing!.creditsPerUnit * CREDIT_VND)}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
