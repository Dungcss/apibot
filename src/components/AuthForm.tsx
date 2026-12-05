"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { AlertCircle, KeyRound, Loader2, LogIn, UserPlus } from "lucide-react";
import { copyText } from "@/lib/ui";
import { formatCredits } from "@/lib/format";
import { SIGNUP_BONUS_CREDITS } from "@/lib/plans";

function safeDest(next: string | null): string {
  if (!next) return "/dashboard";
  const trimmed = next.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return "/dashboard";
  }
  return trimmed;
}

async function postJson(url: string, body: unknown): Promise<{ ok: boolean; message: string; data?: any }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return { ok: false, message: data?.error?.message ?? `Lỗi ${res.status}: không thể kết nối`, data: data ?? undefined };
    }
    return { ok: true, message: "", data: data ?? undefined };
  } catch {
    return { ok: false, message: "Không thể kết nối máy chủ. Kiểm tra mạng rồi thử lại." };
  }
}

/** Form đăng nhập → POST /api/auth/login → router.push(next ?? /dashboard). */
export function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const out = await postJson("/api/auth/login", { email, password });
      if (!out.ok) {
        setErr(out.message);
        return;
      }
      router.push(safeDest(params.get("next")));
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="card mx-auto w-full max-w-md space-y-4 p-6">
      <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight text-[#fafafa]">
        <LogIn className="h-5 w-5 text-[#aeaeae]" aria-hidden="true" /> Đăng nhập Console
      </h1>
      <p className="text-sm text-[#8f8f8f]">Quản lý API key, mức tiêu thụ và nạp credits.</p>
      {err ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-[5px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-3 text-sm text-[#c98a88]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{err}</span>
        </div>
      ) : null}
      <div>
        <label className="label" htmlFor="email">
          Email
        </label>
        <input
          id="email"
          name="email"
          type="email"
          className="input"
          placeholder="ban@congty.vn"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          autoComplete="email"
        />
      </div>
      <div>
        <label className="label" htmlFor="password">
          Mật khẩu
        </label>
        <input
          id="password"
          name="password"
          type="password"
          className="input"
          placeholder="••••••••"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          autoComplete="current-password"
        />
      </div>
      <button id="login-submit-btn" type="submit" className="btn btn-primary w-full" disabled={busy}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
        Đăng nhập
      </button>
      <p className="text-center text-sm text-[#8f8f8f]">
        Chưa có tài khoản?{" "}
        <Link
          className="link"
          href={
            safeDest(params.get("next")) === "/dashboard"
              ? "/register"
              : `/register?next=${encodeURIComponent(safeDest(params.get("next")))}`
          }
        >
          Đăng ký miễn phí
        </Link>
      </p>
    </form>
  );
}

/** Form đăng ký → POST /api/auth/register → hiển thị API key duy nhất một lần. */
export function RegisterForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const out = await postJson("/api/auth/register", { email, name, password });
      if (!out.ok) {
        setErr(out.message);
        return;
      }
      setCreatedKey(out.data?.apiKey ?? null);
    } finally {
      setBusy(false);
    }
  }

  if (createdKey) {
    return (
      <div className="card mx-auto w-full max-w-xl space-y-4 p-6">
        <h1 className="flex items-center gap-2 text-xl font-semibold text-[#8fbb9a]">
          <KeyRound className="h-5 w-5" aria-hidden="true" /> Đăng ký thành công
        </h1>
        <p className="text-sm text-[#aeaeae]">
          Tài khoản của bạn đã được tặng <strong className="text-[#fafafa]">{formatCredits(SIGNUP_BONUS_CREDITS)} credits</strong>{" "}
          dùng thử.
        </p>
        <div className="rounded-[5px] border border-[#cf9c80]/40 bg-[#cf9c80]/10 p-4">
          <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-[#cf9c80]">
            <AlertCircle className="h-4 w-4" aria-hidden="true" /> API key chỉ hiển thị MỘT LẦN — sao chép ngay
          </div>
          <div className="flex items-center gap-2">
            <code className="code-block min-w-0 flex-1 overflow-x-auto whitespace-nowrap">{createdKey}</code>
            <button
              id="register-copy-key-btn"
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={async () => {
                if (await copyText(createdKey)) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }
              }}
            >
              {copied ? "Đã chép" : "Sao chép"}
            </button>
          </div>
          <p className="mt-2 text-xs text-[#cf9c80]/90">
            Lưu key vào nơi an toàn (trình quản lý secrets). APIBot chỉ lưu giá trị băm nên không thể xem lại key này
            sau khi đóng.
          </p>
        </div>
        <button
          id="register-go-dashboard-btn"
          type="button"
          className="btn btn-primary w-full"
          onClick={() => {
            router.push(safeDest(params.get("next")));
            router.refresh();
          }}
        >
          Vào Console
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="card mx-auto w-full max-w-md space-y-4 p-6">
      <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight text-[#fafafa]">
        <UserPlus className="h-5 w-5 text-[#aeaeae]" aria-hidden="true" /> Tạo tài khoản
      </h1>
      <p className="text-sm text-[#8f8f8f]">
        Miễn phí — tặng {formatCredits(SIGNUP_BONUS_CREDITS)} credits, không cần thẻ.
      </p>
      {err ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-[5px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-3 text-sm text-[#c98a88]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{err}</span>
        </div>
      ) : null}
      <div>
        <label className="label" htmlFor="name">
          Họ tên
        </label>
        <input
          id="name"
          name="name"
          className="input"
          placeholder="Nguyễn Văn A"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          autoComplete="name"
        />
      </div>
      <div>
        <label className="label" htmlFor="email">
          Email
        </label>
        <input
          id="email"
          name="email"
          type="email"
          className="input"
          placeholder="ban@congty.vn"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          autoComplete="email"
        />
      </div>
      <div>
        <label className="label" htmlFor="password">
          Mật khẩu
        </label>
        <input
          id="password"
          name="password"
          type="password"
          className="input"
          placeholder="Tối thiểu 8 ký tự"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          autoComplete="new-password"
          minLength={8}
          aria-describedby="password-hint"
        />
        <p id="password-hint" className="mt-1 text-xs text-[#878787]">
          Tối thiểu 8 ký tự.
        </p>
      </div>
      <button id="register-submit-btn" type="submit" className="btn btn-primary w-full" disabled={busy}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        Tạo tài khoản
      </button>
      <p className="text-center text-sm text-[#8f8f8f]">
        Đã có tài khoản?{" "}
        <Link
          className="link"
          href={
            safeDest(params.get("next")) === "/dashboard"
              ? "/login"
              : `/login?next=${encodeURIComponent(safeDest(params.get("next")))}`
          }
        >
          Đăng nhập
        </Link>
      </p>
    </form>
  );
}