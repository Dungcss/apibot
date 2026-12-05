"use client";

import { useMemo, useState } from "react";
import type { RequestLogRow } from "@/lib/types";
import { formatCredits, formatDateTime, formatLatency, formatNumber, formatTokens, timeAgo } from "@/lib/format";
import { HttpBadge, StreamBadge } from "./StatusBadge";

/**
 * Bảng nhật ký request với lọc phía client: theo model + nhóm trạng thái (tất cả / thành công / lỗi).
 */
export function LogsTable({
  logs,
  modelNames = {},
}: {
  logs: RequestLogRow[];
  modelNames?: Record<string, string>;
}) {
  const [model, setModel] = useState<string>("all");
  const [status, setStatus] = useState<"all" | "ok" | "err">("all");

  const models = useMemo(() => {
    const set = new Set<string>();
    for (const l of logs) set.add(l.model);
    return Array.from(set).sort();
  }, [logs]);

  const filtered = useMemo(
    () =>
      logs.filter((l) => {
        if (model !== "all" && l.model !== model) return false;
        if (status === "ok" && l.status >= 400) return false;
        if (status === "err" && l.status < 400) return false;
        return true;
      }),
    [logs, model, status],
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs text-[#aeaeae]">
          <span className="font-mono uppercase tracking-[0.06em] text-[#8f8f8f]">Model</span>
          <select id="logs-filter-model" className="input w-auto py-1.5" value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="all">Tất cả</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-xs text-[#aeaeae]">
          <span className="font-mono uppercase tracking-[0.06em] text-[#8f8f8f]">Trạng thái</span>
          <select
            id="logs-filter-status"
            className="input w-auto py-1.5"
            value={status}
            onChange={(e) => setStatus(e.target.value as "all" | "ok" | "err")}
          >
            <option value="all">Tất cả</option>
            <option value="ok">Thành công (2xx–3xx)</option>
            <option value="err">Lỗi (4xx–5xx)</option>
          </select>
        </label>
        <span className="font-mono text-xs text-[#878787] tabular-nums">
          Hiển thị {formatNumber(filtered.length)} / {formatNumber(logs.length)} dòng
        </span>
      </div>

      <div role="region" aria-label="Bảng nhật ký request" tabIndex={0} className="card overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Nhật ký request API gần nhất</caption>
          <thead>
            <tr>
              <th scope="col" className="th">Thời gian</th>
              <th scope="col" className="th">Model</th>
              <th scope="col" className="th">Trạng thái</th>
              <th scope="col" className="th">Tokens</th>
              <th scope="col" className="th">Credits</th>
              <th scope="col" className="th">Độ trễ</th>
              <th scope="col" className="th">Kiểu</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td className="td py-8 text-center text-[#8f8f8f]" colSpan={7}>
                  {logs.length === 0
                    ? "Chưa có request nào. Gọi thử API để thấy dữ liệu ở đây."
                    : "Không có dòng nào khớp bộ lọc."}
                </td>
              </tr>
            ) : (
              filtered.map((l) => {
                const displayName = modelNames[l.model];
                return (
                  <tr key={l.id} className="hover:bg-[#1a1a1a]">
                    <td className="td whitespace-nowrap text-[#8f8f8f]" title={formatDateTime(l.createdAt)}>
                      {timeAgo(l.createdAt)}
                    </td>
                    <td className="td">
                      <code className="inline-code">{l.model}</code>
                      {displayName ? <span className="ml-2 text-xs text-[#878787]">{displayName}</span> : null}
                    </td>
                    <td className="td">
                      <HttpBadge status={l.status} />
                    </td>
                    <td className="td whitespace-nowrap">
                      {formatNumber(l.promptTokens)} + {formatNumber(l.completionTokens)}{" "}
                      <span className="text-xs text-[#878787]">({formatTokens(l.promptTokens + l.completionTokens)})</span>
                    </td>
                    <td className="td whitespace-nowrap text-[#fafafa]">{formatCredits(l.credits)}</td>
                    <td className="td whitespace-nowrap text-[#aeaeae]">{formatLatency(l.latencyMs)}</td>
                    <td className="td">
                      <StreamBadge streamed={l.streamed} />
                    </td>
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