import type { Metadata } from "next";
import { Package } from "lucide-react";
import { requireUser } from "@/lib/auth";
import { PlanCards } from "@/components/PlanCards";

export const metadata: Metadata = { title: "Gói plan — APIBot" };

export default async function PlansPage() {
  const user = await requireUser();
  return (
    <>
      <header className="border-b border-[#2e2e2e] pb-5">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa]">
          <Package className="h-5 w-5 text-[#aeaeae]" /> Gói plan
        </h1>
        <p className="mt-1 text-sm text-[#8f8f8f]">
          Nâng cấp gói để tăng giới hạn request/phút, credits mỗi chu kỳ và số luồng đồng thời. Gói hiện tại:{" "}
          <strong className="font-mono text-[#fafafa]">{user.plan}</strong>. Credits của gói mới được cộng ngay khi thanh
          toán thành công.
        </p>
      </header>
      <PlanCards currentPlan={user.plan} />
    </>
  );
}