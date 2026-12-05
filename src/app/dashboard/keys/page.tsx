import type { Metadata } from "next";
import { KeyRound } from "lucide-react";
import { listApiKeys, requireUser } from "@/lib/auth";
import type { ApiKeyRow } from "@/lib/types";
import { KeyList } from "@/components/KeyList";

export const metadata: Metadata = { title: "API Keys — APIBot" };

export default async function KeysPage() {
  const user = await requireUser();
  let keys: ApiKeyRow[] = [];
  try {
    keys = await listApiKeys(user.id);
  } catch {
    // DB chưa sẵn sàng — hiển thị bảng trống.
  }

  return (
    <>
      <header className="border-b border-[#2e2e2e] pb-5">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa]">
          <KeyRound className="h-5 w-5 text-[#aeaeae]" /> API Keys
        </h1>
        <p className="mt-1 text-sm text-[#8f8f8f]">
          Key đầy đủ chỉ hiển thị một lần khi tạo. Tối đa 20 key hoạt động mỗi tài khoản — thu hồi key cũ trước khi tạo
          mới.
        </p>
      </header>
      <KeyList initialKeys={keys} />
    </>
  );
}