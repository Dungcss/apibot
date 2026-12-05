#!/usr/bin/env -S npx tsx
/**
 * scripts/seed.ts — idempotent seed: admin + demo user.
 *
 * Usage: npx tsx scripts/seed.ts   (or: npm run db:seed)
 *
 * - Runs pending migrations first (see scripts/migrate.ts).
 * - Upserts by email (unique index on lower(email)):
 *     admin@apibot.local — role admin, password SEED_ADMIN_PASSWORD
 *                          (default "apibot-admin-2026")
 *     demo@apibot.local  — role user, plan free, password SEED_DEMO_PASSWORD
 *                          (default "demo-2026")
 * - The demo user receives 100 credits exactly once (marker row in
 *   usage_ledger); re-seeding never double-grants and never resets spends.
 * - Re-seeding refreshes name/password/role/plan of existing users.
 * - Prints the credentials at the end.
 */
import { eq, sql } from "drizzle-orm";

import { closeDb, db } from "@/db/client";
import * as t from "@/db/schema";
import { creditsToDbString } from "@/lib/format";
import { hashPassword } from "@/lib/password";
import { isMain, loadEnv, runMigrations } from "./migrate";

/** Marker description for the demo user's one-time 100-credit grant. */
const DEMO_GRANT_MARKER = "Seed: thưởng 100 credits cho tài khoản demo";

type SeedUser = {
  email: string;
  name: string;
  role: "user" | "admin";
  plan: string;
  password: string;
};

/** Insert-or-update by lower(email). Returns the stored row. */
async function upsertUser(u: SeedUser): Promise<t.User> {
  const passwordHash = await hashPassword(u.password);

  const [inserted] = await db
    .insert(t.users)
    .values({
      email: u.email,
      name: u.name,
      passwordHash,
      role: u.role,
      plan: u.plan,
      planCredits: "0",
      creditBalance: "0",
      status: "active",
    })
    .onConflictDoNothing()
    .returning();
  if (inserted) return inserted;

  // Already exists → refresh mutable fields (idempotent re-seed).
  const [updated] = await db
    .update(t.users)
    .set({
      name: u.name,
      passwordHash,
      role: u.role,
      plan: u.plan,
      updatedAt: new Date(),
    })
    .where(sql`lower(${t.users.email}) = ${u.email}`)
    .returning();
  if (!updated) throw new Error(`Không thể tạo/cập nhật user ${u.email}`);
  return updated;
}

/** Grant the demo user's 100 credits exactly once. */
async function grantDemoCredits(userId: string, amount = 100): Promise<void> {
  const [row] = await db
    .select({ n: sql<string>`count(*)::text` })
    .from(t.usageLedger)
    .where(
      sql`${t.usageLedger.userId} = ${userId}
          and ${t.usageLedger.kind} = 'grant'
          and ${t.usageLedger.description} = ${DEMO_GRANT_MARKER}`,
    )
    .limit(1);
  if (Number(row?.n ?? 0) > 0) return; // already granted

  await db.transaction(async (tx) => {
    await tx
      .update(t.users)
      .set({
        creditBalance: sql`${t.users.creditBalance} + ${creditsToDbString(amount)}::numeric`,
        updatedAt: new Date(),
      })
      .where(eq(t.users.id, userId));
    await tx.insert(t.usageLedger).values({
      userId,
      kind: "grant",
      credits: creditsToDbString(amount),
      source: "balance",
      description: DEMO_GRANT_MARKER,
    });
  });
}

async function main(): Promise<void> {
  loadEnv();
  await runMigrations();

  const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? "apibot-admin-2026";
  const demoPassword = process.env.SEED_DEMO_PASSWORD ?? "demo-2026";

  const admin = await upsertUser({
    email: "admin@apibot.local",
    name: "Admin",
    role: "admin",
    plan: "free",
    password: adminPassword,
  });
  const demo = await upsertUser({
    email: "demo@apibot.local",
    name: "Demo",
    role: "user",
    plan: "free",
    password: demoPassword,
  });
  await grantDemoCredits(demo.id);

  console.log("=== Seed hoàn tất ===");
  console.log(`Admin : ${admin.email} / ${adminPassword}`);
  console.log(`Demo  : ${demo.email} / ${demoPassword} (100 credits)`);
  console.log("Tạo API key: npx tsx scripts/create-key.ts <email> [tên key]");
}

if (isMain(import.meta.url)) {
  main()
    .then(async () => {
      await closeDb();
    })
    .catch(async (err: unknown) => {
      console.error("[seed] Lỗi:", err instanceof Error ? err.message : err);
      await closeDb().catch(() => {});
      process.exit(1);
    });
}
