#!/usr/bin/env -S npx tsx
/**
 * scripts/create-key.ts — create an API key for a user and print it ONCE.
 *
 * Usage: npx tsx scripts/create-key.ts <email> [keyName]
 *        npx tsx scripts/create-key.ts demo@apibot.local "Key test"
 *
 * The full key is shown only here — the DB stores just its SHA-256 hash plus
 * the `ak_live_<8 hex>` prefix. Exit code 1 + Vietnamese message when the
 * user does not exist.
 */
import { sql } from "drizzle-orm";

import { closeDb, db } from "@/db/client";
import * as t from "@/db/schema";
import { createApiKey } from "@/lib/auth";
import { loadEnv } from "./migrate";

async function main(): Promise<void> {
  loadEnv();

  const [emailArg, ...rest] = process.argv.slice(2);
  const email = (emailArg ?? "").trim().toLowerCase();
  const keyName = rest.join(" ").trim() || "Default";

  if (!email) {
    console.error("Thiếu email. Cách dùng: npx tsx scripts/create-key.ts <email> [tên key]");
    process.exit(1);
  }

  const [user] = await db
    .select({ id: t.users.id, email: t.users.email, name: t.users.name, status: t.users.status })
    .from(t.users)
    .where(sql`lower(${t.users.email}) = ${email}`)
    .limit(1);

  if (!user) {
    console.error(
      `Không tìm thấy người dùng với email "${emailArg}". ` +
        "Hãy chạy `npm run db:seed` trước, hoặc kiểm tra lại địa chỉ email.",
    );
    process.exit(1);
  }

  if (user.status !== "active") {
    console.error(`Tài khoản ${user.email} đang ở trạng thái "${user.status}" — key vẫn tạo được nhưng có thể không dùng được.`);
  }

  const gen = await createApiKey(user.id, keyName);

  console.log("=== API key mới (chỉ hiển thị MỘT LẦN duy nhất) ===");
  console.log(`Email   : ${user.email}`);
  console.log(`Tên key : ${keyName}`);
  console.log(`Prefix  : ${gen.prefix}`);
  console.log("");
  console.log(gen.key);
  console.log("");
  console.log("⚠️  Key đầy đủ KHÔNG được lưu trong DB (chỉ có SHA-256 hash). Mất key thì phải tạo key mới.");
}

main()
  .then(async () => {
    await closeDb();
  })
  .catch(async (err: unknown) => {
    console.error("[create-key] Lỗi:", err instanceof Error ? err.message : err);
    await closeDb().catch(() => {});
    process.exit(1);
  });
