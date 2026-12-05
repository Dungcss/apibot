import type { Metadata } from "next";
import { requireAdmin } from "@/lib/auth";
import { DashNav } from "@/components/DashNav";

export const metadata: Metadata = { title: "Quản trị — APIBot" };

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const user = await requireAdmin();
  return (
    <div className="min-h-dvh bg-[#0c0c0c] text-[#fafafa]">
      <div className="mx-auto flex max-w-[1280px] flex-col gap-6 px-4 py-6 lg:flex-row">
        <DashNav user={user} />
        <main id="main-content" className="min-w-0 flex-1 space-y-6">{children}</main>
      </div>
    </div>
  );
}
