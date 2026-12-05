import Link from "next/link";
import { ArrowRight } from "lucide-react";
import type { AuthUser } from "@/lib/types";

export function BrandMark({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 28"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M2 4H22V24H2V4ZM6 8V20H18V8H6Z"
        fill="#fafafa"
      />
      <rect x="9" y="11" width="6" height="6" fill="#4b4b4b" />
    </svg>
  );
}

export function SiteHeader({ user }: { user?: AuthUser | null }) {
  return (
    <header className="sticky top-0 z-40 border-b border-[#2e2e2e] bg-[#0c0c0c]/92 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-[1184px] items-center justify-between gap-4 border-x border-[#2e2e2e] px-4 sm:px-6">
        <div className="flex items-center gap-8">
          <Link
            href="/"
            id="nav-brand-link"
            className="flex items-center gap-2.5 text-[#fafafa] transition-opacity hover:opacity-85"
          >
            <BrandMark className="h-[22px] w-[19px]" />
            <span className="font-mono text-[15px] font-semibold tracking-tight">apibot</span>
          </Link>

          <nav aria-label="Điều hướng chính" className="hidden items-center gap-1 md:flex">
            <Link
              href="/#models"
              id="nav-models-link"
              className="rounded-[5px] px-2.5 py-1.5 text-sm text-[#aeaeae] transition-colors hover:bg-[#1a1a1a] hover:text-[#fafafa]"
            >
              Mô hình
            </Link>
            <Link
              href="/#quickstart"
              id="nav-quickstart-link"
              className="rounded-[5px] px-2.5 py-1.5 text-sm text-[#aeaeae] transition-colors hover:bg-[#1a1a1a] hover:text-[#fafafa]"
            >
              Tích hợp
            </Link>
            <Link
              href="/#pricing"
              id="nav-pricing-link"
              className="rounded-[5px] px-2.5 py-1.5 text-sm text-[#aeaeae] transition-colors hover:bg-[#1a1a1a] hover:text-[#fafafa]"
            >
              Bảng giá
            </Link>
            <Link
              href="/docs"
              id="nav-docs-link"
              className="rounded-[5px] px-2.5 py-1.5 text-sm text-[#aeaeae] transition-colors hover:bg-[#1a1a1a] hover:text-[#fafafa]"
            >
              Tài liệu
            </Link>
          </nav>
        </div>

        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <Link
            href="/docs"
            className="btn btn-ghost btn-sm whitespace-nowrap px-2 md:hidden"
          >
            Tài liệu
          </Link>
          {user ? (
            <Link href="/dashboard" id="nav-console-btn" className="btn btn-primary btn-sm whitespace-nowrap">
              <span className="sm:hidden">Console</span>
              <span className="hidden sm:inline">Mở Console</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          ) : (
            <>
              <Link href="/login" id="nav-login-btn" className="btn btn-ghost btn-sm whitespace-nowrap px-2.5">
                Đăng nhập
              </Link>
              <Link href="/register" id="nav-register-btn" className="btn btn-primary btn-sm whitespace-nowrap px-3">
                <span className="sm:hidden">Đăng ký</span>
                <span className="hidden sm:inline">Bắt đầu miễn phí</span>
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
