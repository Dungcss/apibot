import type { Metadata } from "next";
import { AlertCircle, ShieldCheck } from "lucide-react";
import { requireAdmin } from "@/lib/auth";
import { getAdminStats } from "@/lib/ui-admin";
import { CATALOG, type CatalogModel } from "@/lib/models";
import type { PaymentMethod } from "@/lib/types";
import { METHOD_LABEL } from "@/lib/ui";
import { formatCredits, formatNumber, formatPercent, formatTokens, formatVnd } from "@/lib/format";
import { LogsTable } from "@/components/LogsTable";
import { PriceEditor } from "@/components/PriceEditor";
import { StatCard } from "@/components/StatCard";

export const metadata: Metadata = { title: "Quản trị — APIBot" };

export default async function AdminPage() {
  await requireAdmin();

  let stats: Awaited<ReturnType<typeof getAdminStats>> | null = null;
  let dbError = false;
  try {
    stats = await getAdminStats();
  } catch {
    dbError = true;
  }

  const overrides = new Map((stats?.modelPrices ?? []).map((p) => [p.modelId, p]));
  const priceRows: { model: CatalogModel; isOverride: boolean }[] = CATALOG.map((m) => {
    const o = overrides.get(m.id);
    if (!o) return { model: m, isOverride: false };
    return {
      model: {
        ...m,
        pricing: { ...m.pricing, inputCreditsPerM: o.inputCreditsPerM, outputCreditsPerM: o.outputCreditsPerM },
        enabled: o.enabled,
      },
      isOverride: true,
    };
  });

  const methodRows = Object.entries(stats?.revenue.byMethod ?? {}).sort((a, b) => b[1].vnd - a[1].vnd);
  const modelNames = Object.fromEntries(CATALOG.map((m) => [m.id, m.name]));

  return (
    <>
      <header className="border-b border-[#2e2e2e] pb-5">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa]">
          <ShieldCheck className="h-5 w-5 text-[#c9b28a]" aria-hidden="true" /> Quản trị hệ thống
        </h1>
        <p className="mt-1 text-sm text-[#8f8f8f]">
          Doanh thu, chi phí upstream, công suất 24 giờ và bảng giá runtime (ghi đè vào{" "}
          <code className="inline-code">model_prices</code>).
        </p>
      </header>

      {dbError ? (
        <div role="alert" className="flex items-start gap-2 rounded-[5px] border border-[#cf9c80]/40 bg-[#cf9c80]/10 p-4 text-sm text-[#cf9c80]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div>
            <strong>Chưa đọc được số liệu.</strong> DB có thể chưa được migrate — chạy script migrate rồi tải lại trang.
          </div>
        </div>
      ) : null}

      {stats ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard label="Doanh thu (đã thanh toán)" value={formatVnd(stats.revenue.totalVnd)} tone="emerald" />
            <StatCard
              label="Chi phí upstream"
              value={formatVnd(stats.costVnd)}
              hint={`${stats.costUsd.toFixed(2)} USD · tỷ giá 25.500 ₫`}
              tone="amber"
            />
            <StatCard
              label="Biên gộp"
              value={formatPercent(stats.marginPercent)}
              hint="(doanh thu − chi phí) / doanh thu"
              tone="brand"
            />
            <StatCard
              label="24 giờ qua"
              value={formatNumber(stats.requests.total24h)}
              hint={`${formatTokens(stats.requests.tokens24h)} tokens · ${formatCredits(stats.requests.credits24h)} credits`}
              tone="slate"
            />
          </div>

          {methodRows.length > 0 ? (
            <section role="region" aria-label="Doanh thu theo phương thức" tabIndex={0} className="card overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Doanh thu theo từng cổng thanh toán</caption>
                <thead>
                  <tr>
                    <th scope="col" className="th">Phương thức</th>
                    <th scope="col" className="th">Số giao dịch</th>
                    <th scope="col" className="th text-right">Doanh thu</th>
                  </tr>
                </thead>
                <tbody>
                  {methodRows.map(([method, v]) => (
                    <tr key={method} className="hover:bg-[#1a1a1a]">
                      <td className="td text-[#fafafa]">{METHOD_LABEL[method as PaymentMethod] ?? method}</td>
                      <td className="td text-[#aeaeae]">{formatNumber(v.count)}</td>
                      <td className="td text-right text-[#fafafa]">{formatVnd(v.vnd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ) : null}

          <section className="space-y-3">
            <h2 className="text-base font-semibold text-[#fafafa]">Bảng giá runtime (model_prices)</h2>
            <p className="text-sm text-[#8f8f8f]">
              Giá tính bằng credits / 1M tokens (hoặc giá cố định theo đơn vị đối với model media), áp dụng ngay cho các request kế tiếp. Cột &ldquo;Biên dự kiến&rdquo; so
              với giá USD của catalog. Bỏ tick &ldquo;Bật bán&rdquo; để ẩn model khỏi danh sách public.
            </p>
            <PriceEditor rows={priceRows} />
          </section>

          <section className="space-y-3">
            <h2 className="text-base font-semibold text-[#fafafa]">Request gần đây (mọi người dùng)</h2>
            <LogsTable logs={stats.recent} modelNames={modelNames} />
          </section>
        </>
      ) : null}
    </>
  );
}