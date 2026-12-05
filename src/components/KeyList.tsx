"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Copy, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";
import type { ApiKeyRow } from "@/lib/types";
import { copyText } from "@/lib/ui";
import { formatDateTime, timeAgo } from "@/lib/format";

type Generated = { id: string; name: string; prefix: string; key: string };

/**
 * Bảng API keys: tạo (key đầy đủ chỉ hiện MỘT LẦN), thu hồi.
 * GET/POST/DELETE /api/keys.
 */
export function KeyList({ initialKeys }: { initialKeys: ApiKeyRow[] }) {
  const [keys, setKeys] = useState<ApiKeyRow[]>(initialKeys);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [generated, setGenerated] = useState<Generated | null>(null);
  const [copied, setCopied] = useState(false);
  const copyBtnRef = useRef<HTMLButtonElement | null>(null);

  const reload = useCallback(async () => {
    try {
      const res = await fetch("/api/keys", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.keys)) setKeys(data.keys);
      }
    } catch {
      // Giữ danh sách cũ.
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    if (!generated) return;
    copyBtnRef.current?.focus();
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setGenerated(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [generated]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() || undefined }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setErr(data?.error?.message ?? `Lỗi ${res.status}: tạo key thất bại`);
        return;
      }
      setGenerated({ id: data.id, name: data.name ?? "Default", prefix: data.prefix, key: data.key });
      setName("");
      setCopied(false);
      await reload();
    } catch {
      setErr("Không thể kết nối máy chủ. Thử lại sau.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(key: ApiKeyRow) {
    if (!window.confirm("Thu hồi API key này? Ứng dụng đang dùng key sẽ ngừng gọi được API.")) return;
    setErr(null);
    try {
      const res = await fetch(`/api/keys?id=${encodeURIComponent(key.id)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setErr(data?.error?.message ?? `Lỗi ${res.status}: thu hồi thất bại`);
        return;
      }
      setKeys((prev) =>
        prev.map((k) => (k.id === key.id ? { ...k, revokedAt: new Date().toISOString() } : k)),
      );
    } catch {
      setErr("Không thể kết nối máy chủ. Thử lại sau.");
    }
  }

  return (
    <div className="space-y-4">
      {err ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-[5px] border border-[#c98a88]/40 bg-[#c98a88]/10 p-3 text-sm text-[#c98a88]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{err}</span>
        </div>
      ) : null}

      <form onSubmit={create} className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-end">
        <div className="flex-1">
          <label className="label" htmlFor="key-name">
            Tên API key mới (tùy chọn)
          </label>
          <input
            id="key-name"
            name="keyName"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="VD: opencode-local"
            maxLength={60}
          />
        </div>
        <button id="create-api-key-btn" type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />}
          Tạo API key
        </button>
      </form>

      <div role="region" aria-label="Danh sách API keys" tabIndex={0} className="card overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Danh sách API key của tài khoản</caption>
          <thead>
            <tr>
              <th scope="col" className="th">Prefix</th>
              <th scope="col" className="th">Tên</th>
              <th scope="col" className="th">Ngày tạo</th>
              <th scope="col" className="th">Dùng lần cuối</th>
              <th scope="col" className="th">Trạng thái</th>
              <th scope="col" className="th text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {keys.length === 0 ? (
              <tr>
                <td className="td py-8 text-center text-[#8f8f8f]" colSpan={6}>
                  Chưa có API key nào. Tạo key đầu tiên để gọi thử <code className="inline-code">/v1/chat/completions</code>.
                </td>
              </tr>
            ) : (
              keys.map((k) => (
                <tr key={k.id} className={k.revokedAt ? "opacity-55" : undefined}>
                  <td className="td">
                    <code className="inline-code">{k.prefix}</code>
                  </td>
                  <td className="td font-medium text-[#fafafa]">{k.name}</td>
                  <td className="td whitespace-nowrap text-[#aeaeae]">{formatDateTime(k.createdAt)}</td>
                  <td className="td whitespace-nowrap text-[#8f8f8f]">
                    {k.lastUsedAt ? timeAgo(k.lastUsedAt) : "Chưa dùng"}
                  </td>
                  <td className="td">
                    {k.revokedAt ? (
                      <span className="badge border border-[#c98a88]/40 bg-[#c98a88]/10 text-[#c98a88]">
                        Đã thu hồi
                      </span>
                    ) : (
                      <span className="badge border border-[#8fbb9a]/40 bg-[#8fbb9a]/10 text-[#8fbb9a]">
                        Hoạt động
                      </span>
                    )}
                  </td>
                  <td className="td text-right">
                    {!k.revokedAt ? (
                      <button type="button" className="btn btn-danger btn-sm" onClick={() => revoke(k)}>
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> Thu hồi
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {generated ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-api-key-title"
        >
          <div className="card w-full max-w-lg space-y-4 p-6">
            <h2 id="new-api-key-title" className="flex items-center gap-2 text-lg font-semibold text-[#fafafa]">
              <KeyRound className="h-5 w-5 text-[#c9b28a]" aria-hidden="true" /> API key mới
            </h2>
            <div className="rounded-[5px] border border-[#cf9c80]/40 bg-[#cf9c80]/10 p-4">
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-[#cf9c80]">
                <AlertCircle className="h-4 w-4" aria-hidden="true" /> Chỉ hiển thị MỘT LẦN — sao chép ngay
              </div>
              <div className="flex items-center gap-2">
                <code className="code-block min-w-0 flex-1 overflow-x-auto whitespace-nowrap">{generated.key}</code>
                <button
                  ref={copyBtnRef}
                  id="modal-copy-key-btn"
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    if (await copyText(generated.key)) {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    }
                  }}
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" /> {copied ? "Đã chép" : "Sao chép"}
                </button>
              </div>
              <p className="mt-2 text-xs text-[#cf9c80]/90">
                APIBot chỉ lưu giá trị băm — cửa sổ này đóng là không xem lại được. Lưu key vào trình quản lý secrets.
              </p>
            </div>
            <div className="flex justify-end">
              <button id="modal-close-key-btn" type="button" className="btn btn-primary" onClick={() => setGenerated(null)}>
                Xong, tôi đã lưu key
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}