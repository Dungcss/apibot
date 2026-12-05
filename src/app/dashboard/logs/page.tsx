import type { Metadata } from "next";
import { ScrollText } from "lucide-react";
import { requireUser } from "@/lib/auth";
import { listRequestLogs } from "@/lib/credits";
import { CATALOG } from "@/lib/models";
import type { RequestLogRow } from "@/lib/types";
import { LogsTable } from "@/components/LogsTable";

export const metadata: Metadata = { title: "Nhật ký request — APIBot" };

export default async function LogsPage() {
  const user = await requireUser();
  let logs: RequestLogRow[] = [];
  try {
    logs = await listRequestLogs(user.id, { limit: 200 });
  } catch {
    // DB chưa sẵn sàng — hiển thị bảng trống.
  }
  const modelNames = Object.fromEntries(CATALOG.map((m) => [m.id, m.name]));

  return (
    <>
      <header className="border-b border-[#2e2e2e] pb-5">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa]">
          <ScrollText className="h-5 w-5 text-[#aeaeae]" aria-hidden="true" /> Nhật ký request
        </h1>
        <p className="mt-1 text-sm text-[#8f8f8f]">
          200 request gần nhất của bạn, mới nhất trước. Lọc theo model và nhóm trạng thái ngay trên trang này.
        </p>
      </header>
      <LogsTable logs={logs} modelNames={modelNames} />
    </>
  );
}