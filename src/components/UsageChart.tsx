"use client";

import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { UsagePoint } from "@/lib/types";
import { formatCredits, formatDayShort, formatNumber } from "@/lib/format";

const TOOLTIP_STYLE = {
  backgroundColor: "#161616",
  border: "1px solid #2e2e2e",
  borderRadius: "6px",
  color: "#fafafa",
  fontSize: "12px",
};

/**
 * Biểu đồ sử dụng theo ngày (Area = credits, Bar = số request).
 * Dữ liệu: UsageSummary.series — UsagePoint { date, credits, requests, tokens }.
 */
export function UsageChart({ series }: { series: UsagePoint[] }) {
  if (!series.length) {
    return (
      <p className="py-8 text-center text-sm text-[#8f8f8f]">
        Chưa có dữ liệu sử dụng. Gọi thử một request tới <code className="inline-code">/v1/chat/completions</code> rồi
        tải lại trang.
      </p>
    );
  }
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div>
        <h3 className="mb-3 font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">
          Credits tiêu thụ theo ngày
        </h3>
        <div className="h-56 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={series} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <defs>
                <linearGradient id="creditsFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#fafafa" stopOpacity={0.22} />
                  <stop offset="100%" stopColor="#fafafa" stopOpacity={0.01} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#242424" />
              <XAxis
                dataKey="date"
                tickFormatter={(v) => formatDayShort(String(v))}
                tick={{ fontSize: 11, fill: "#8f8f8f" }}
                stroke="#2e2e2e"
                minTickGap={16}
              />
              <YAxis
                tickFormatter={(v) => formatNumber(Number(v))}
                tick={{ fontSize: 11, fill: "#8f8f8f" }}
                stroke="#2e2e2e"
                width={56}
              />
              <Tooltip
                contentStyle={TOOLTIP_STYLE}
                itemStyle={{ color: "#fafafa" }}
                labelStyle={{ color: "#8f8f8f" }}
                labelFormatter={(v) => `Ngày ${formatDayShort(String(v))}`}
                formatter={(value) => [`${formatCredits(Number(value))} credits`, "Tiêu thụ"]}
              />
              <Area type="monotone" dataKey="credits" stroke="#fafafa" strokeWidth={1.75} fill="url(#creditsFill)" />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>
      <div>
        <h3 className="mb-3 font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">
          Số request theo ngày
        </h3>
        <div className="h-56 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={series} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#242424" />
              <XAxis
                dataKey="date"
                tickFormatter={(v) => formatDayShort(String(v))}
                tick={{ fontSize: 11, fill: "#8f8f8f" }}
                stroke="#2e2e2e"
                minTickGap={16}
              />
              <YAxis
                tickFormatter={(v) => formatNumber(Number(v))}
                tick={{ fontSize: 11, fill: "#8f8f8f" }}
                stroke="#2e2e2e"
                width={56}
                allowDecimals={false}
              />
              <Tooltip
                contentStyle={TOOLTIP_STYLE}
                itemStyle={{ color: "#fafafa" }}
                labelStyle={{ color: "#8f8f8f" }}
                labelFormatter={(v) => `Ngày ${formatDayShort(String(v))}`}
                formatter={(value) => [formatNumber(Number(value)), "Requests"]}
              />
              <Bar dataKey="requests" fill="#6b8fff" radius={[3, 3, 0, 0]} maxBarSize={24} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}