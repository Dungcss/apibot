import { Suspense } from "react";
import type { Metadata } from "next";
import { SiteHeader } from "@/components/SiteHeader";
import { RegisterForm } from "@/components/AuthForm";

export const metadata: Metadata = { title: "Đăng ký — APIBot" };

export default function RegisterPage() {
  return (
    <div className="flex min-h-dvh flex-col bg-[#0c0c0c] text-[#fafafa]">
      <SiteHeader />
      <main id="main-content" className="oc-rail flex flex-1 items-center justify-center px-4 py-12">
        <Suspense
          fallback={<div className="card mx-auto w-full max-w-md p-6 text-sm text-[#8f8f8f]">Đang tải biểu mẫu…</div>}
        >
          <RegisterForm />
        </Suspense>
      </main>
    </div>
  );
}