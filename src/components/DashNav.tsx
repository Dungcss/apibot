"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import {
  BookOpen,
  KeyRound,
  LayoutDashboard,
  Loader2,
  LogOut,
  Package,
  ScrollText,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { AuthUser } from "@/lib/types";
import { truncate } from "@/lib/format";
import { BrandMark } from "./SiteHeader";

type NavItem = { href: string; label: string; icon: LucideIcon; exact?: boolean };

/** Thanh điều hướng Console: Tổng quan, API Keys, Nhật ký, Ví & Nạp credits, Gói plan (+ Quản trị). */
export function DashNav({ user }: { user: AuthUser }) {
  const pathname = usePathname();
  const router = useRouter();
  const [loggingOut, setLoggingOut] = useState(false);

  const items: NavItem[] = [
    { href: "/dashboard", label: "Tổng quan", icon: LayoutDashboard, exact: true },
    { href: "/dashboard/keys", label: "API Keys", icon: KeyRound },
    { href: "/dashboard/logs", label: "Nhật ký", icon: ScrollText },
    { href: "/dashboard/billing", label: "Ví & Nạp credits", icon: Wallet },
    { href: "/dashboard/plans", label: "Gói plan", icon: Package },
  ];
  if (user.role === "admin") items.push({ href: "/admin", label: "Quản trị", icon: ShieldCheck });

  function isActive(href: string, exact?: boolean): boolean {
    if (exact) return pathname === href;
    return pathname === href || pathname.startsWith(`${href}/`);
  }

  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (res.ok) {
        router.push("/login");
        router.refresh();
      }
    } catch {
      // Giữ nguyên trang; người dùng có thể thử lại.
    } finally {
      setLoggingOut(false);
    }
  }

  const initials = (user.name || user.email).trim().slice(0, 2).toUpperCase();

  return (
    <nav aria-label="Điều hướng Console" className="lg:w-60 lg:shrink-0">
      <div className="card sticky top-6 flex flex-col gap-1 p-3">
        <div className="mb-2 flex items-center justify-between border-b border-[#2e2e2e] px-2 pb-3 pt-1">
          <Link href="/" className="flex items-center gap-2 text-[#fafafa] transition-opacity hover:opacity-85">
            <BrandMark className="h-[18px] w-[16px]" />
            <span className="font-mono text-sm font-semibold tracking-tight">apibot</span>
          </Link>
          <span className="rounded-[4px] border border-[#2e2e2e] bg-[#0c0c0c] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-[#8f8f8f]">
            Console
          </span>
        </div>

        {items.map((it) => {
          const active = isActive(it.href, it.exact);
          const Icon = it.icon;
          return (
            <Link
              key={it.href}
              href={it.href}
              className={`flex items-center gap-2.5 rounded-[5px] px-3 py-2 text-sm font-medium transition-colors ${
                active
                  ? "bg-[#242424] text-[#fafafa]"
                  : "text-[#8f8f8f] hover:bg-[#1a1a1a] hover:text-[#fafafa]"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {it.label}
            </Link>
          );
        })}

        <Link
          href="/docs"
          className="flex items-center gap-2.5 rounded-[5px] px-3 py-2 text-sm font-medium text-[#8f8f8f] transition-colors hover:bg-[#1a1a1a] hover:text-[#fafafa]"
        >
          <BookOpen className="h-4 w-4 shrink-0" />
          Tài liệu API
        </Link>

        <div className="mt-3 border-t border-[#2e2e2e] pt-3">
          <div className="flex items-center gap-2.5 px-2 py-1">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[5px] border border-[#2e2e2e] bg-[#242424] font-mono text-xs font-semibold text-[#fafafa]">
              {initials}
            </span>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-[#fafafa]">{truncate(user.name, 24)}</div>
              <div className="truncate font-mono text-[11px] text-[#8f8f8f]" title={user.email}>
                {truncate(user.email, 26)} · {user.plan}
              </div>
            </div>
          </div>
          <button
            id="console-logout-btn"
            type="button"
            onClick={logout}
            disabled={loggingOut}
            className="btn btn-ghost btn-sm mt-2 w-full justify-start"
          >
            {loggingOut ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogOut className="h-4 w-4" />}
            Đăng xuất
          </button>
        </div>
      </div>
    </nav>
  );
}