import Link from "next/link";
import { AlertCircle, Coins, Gauge, TrendingUp, Wallet } from "lucide-react";
import { requireUser } from "@/lib/auth";
import { getUsageSummary, listRequestLogs } from "@/lib/credits";
import { planOf } from "@/lib/plans";
import { formatDate, formatCredits, formatNumber, formatTokens } from "@/lib/format";
import { StatCard } from "@/components/StatCard";
import { UsageChart } from "@/components/UsageChart";
import { LogsTable } from "@/components/LogsTable";
import { CATALOG, findModel } from "@/lib/models";

export const metadata = { title: "Tổng quan — APIBot" };

export default async function DashboardPage() {
  const user = await requireUser();
  const plan = planOf(user.plan);

  let summary: Awaited<ReturnType<typeof getUsageSummary>> | null = null;
  let logs: Awaited<ReturnType<typeof listRequestLogs>> = [];
  let dbError = false;
  try {
    [summary, logs] = await Promise.all([
      getUsageSummary(user.id),
      listRequestLogs(user.id, { limit: 10 }),
    ]);
  } catch {
    dbError = true;
  }

  const byModel = summary?.byModel ?? [];
  const renews = user.planRenewsAt ? formatDate(user.planRenewsAt) : "—";
  const modelNames = Object.fromEntries(CATALOG.map((m) => [m.id, m.name]));

  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2e2e2e] pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-[-0.02em] text-[#fafafa]">Tổng quan</h1>
          <p className="mt-1 text-sm text-[#8f8f8f]">
            Xin chào, <span className="text-[#fafafa]">{user.name}</span> — gói{" "}
            <strong className="font-mono text-[#dbdbdb]">{plan.name}</strong>
            {plan.priceVnd > 0 ? ` · gia hạn ${renews}` : ""}
          </p>
        </div>
        <Link href="/dashboard/billing" className="btn btn-primary btn-sm">
          <Wallet className="h-4 w-4" aria-hidden="true" /> Nạp credits
        </Link>
      </header>

      {dbError ? (
        <div role="alert" className="flex items-start gap-2 rounded-[5px] border border-[#cf9c80]/40 bg-[#cf9c80]/10 p-4 text-sm text-[#cf9c80]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div>
            <strong>Chưa đọc được dữ liệu sử dụng.</strong> Có thể bảng DB chưa được tạo — chạy script migrate (
            <code className="inline-code">scripts/migrate.ts</code>) rồi tải lại trang.
          </div>
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Số dư credits"
          value={summary ? formatCredits(summary.creditBalance) : "—"}
          hint="Credits nạp thêm không hết hạn"
          icon={Wallet}
          tone="brand"
        />
        <StatCard
          label="Credits theo gói"
          value={summary ? formatCredits(summary.includedCredits) : "—"}
          hint={plan.priceVnd > 0 ? `Gia hạn: ${renews}` : "Gói miễn phí — gia hạn theo chu kỳ"}
          icon={Coins}
          tone="emerald"
        />
        <StatCard
          label="Tiêu thụ tháng này"
          value={summary ? formatCredits(summary.monthlySpendCredits) : "—"}
          hint="Credits đã dùng trong tháng hiện tại"
          icon={TrendingUp}
          tone="amber"
        />
        <StatCard
          label="Tổng request"
          value={summary ? formatNumber(summary.totalRequests) : "—"}
          hint={summary ? `${formatTokens(summary.totalTokens)} tokens đã xử lý` : undefined}
          icon={Gauge}
          tone="slate"
        />
      </div>

      {summary ? (
        <section className="card p-5">
          <h2 className="mb-4 text-base font-semibold text-[#fafafa]">Usage theo ngày</h2>
          <UsageChart series={summary.series} />
        </section>
      ) : null}

      {byModel.length > 0 ? (
        <section role="region" aria-label="Thống kê theo model" tabIndex={0} className="card overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Mức tiêu thụ theo từng model trong chu kỳ</caption>
            <thead>
              <tr>
                <th scope="col" className="th">Model</th>
                <th scope="col" className="th">Credits</th>
                <th scope="col" className="th">Số request</th>
              </tr>
            </thead>
            <tbody>
              {byModel.map((m) => (
                <tr key={m.model} className="hover:bg-[#1a1a1a]">
                  <td className="td">
                    <code className="inline-code">{m.model}</code>
                    {findModel(m.model) ? (
                      <span className="ml-2 text-xs text-[#878787]">{findModel(m.model)?.name}</span>
                    ) : null}
                  </td>
                  <td className="td text-[#fafafa]">{formatCredits(m.credits)}</td>
                  <td className="td text-[#aeaeae]">{formatNumber(m.requests)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#fafafa]">Request gần đây</h2>
          <Link href="/dashboard/logs" className="link text-sm">
            Xem tất cả
          </Link>
        </div>
        <LogsTable logs={logs} modelNames={modelNames} />
      </section>
    </>
  );
}