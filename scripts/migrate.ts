#!/usr/bin/env -S npx tsx
/**
 * scripts/migrate.ts — apply pending DB migrations (idempotent).
 *
 * Usage: npx tsx scripts/migrate.ts   (or: npm run db:migrate)
 *
 * - Loads .env (KEY=VALUE) into process.env without overriding real env vars.
 * - If ./drizzle/meta/_journal.json is missing, runs `npx drizzle-kit generate`
 *   first (drizzle.config.ts points at src/db/schema.ts, out ./drizzle).
 * - Applies all pending migrations via drizzle-orm/postgres-js/migrator
 *   (tracked in the drizzle migrations table); re-running is a no-op.
 *
 * Also exports loadEnv(), runMigrations(), isMain() for scripts/seed.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";

import { closeDb, db, pg } from "@/db/client";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = path.join(ROOT, "drizzle");

/** Parse KEY=VALUE lines from .env into process.env (existing values win). */
export function loadEnv(): void {
  try {
    const raw = readFileSync(path.join(ROOT, ".env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const key = m[1]!;
      let val = (m[2] ?? "").trim();
      if (
        val.length >= 2 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
  } catch {
    /* no .env — fall back to defaults / real environment */
  }
}

/** True when this module is the entry point (vs. imported by another script). */
export function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(metaUrl);
  } catch {
    return false;
  }
}

/**
 * Run pending migrations. Returns the list of .sql migration files found.
 * Idempotent: drizzle tracks applied migrations, so re-running is a no-op.
 */
export async function runMigrations(): Promise<string[]> {
  loadEnv();

  const journal = path.join(MIGRATIONS_DIR, "meta", "_journal.json");
  if (!existsSync(journal)) {
    console.log("[migrate] Chưa có migration — chạy `drizzle-kit generate`…");
    execFileSync("npx", ["drizzle-kit", "generate"], { cwd: ROOT, stdio: "inherit" });
  }

  const files = existsSync(MIGRATIONS_DIR)
    ? readdirSync(MIGRATIONS_DIR)
        .filter((f) => f.endsWith(".sql"))
        .sort()
    : [];
  if (files.length === 0) {
    console.log("[migrate] Không có file SQL migration nào trong ./drizzle.");
    return [];
  }

  // postgres.js logs every server NOTICE via console.log when no `onnotice`
  // option is set (client.ts is read-only for us). Filter the notice objects
  // ("relation … already exists, skipping") out of the migrate() window so the
  // script output stays clean.
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    const first = args[0] as { severity_local?: string } | undefined;
    if (first && typeof first === "object" && first.severity_local !== undefined) return;
    origLog(...args);
  };
  try {
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  } finally {
    console.log = origLog;
  }

  const [countRow] = await pg`
    select count(*)::int as n
    from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'`;
  console.log(
    `[migrate] OK — ${files.length} file SQL trong ./drizzle, ${countRow?.n ?? "?"} bảng trong schema public.`,
  );
  return files;
}

if (isMain(import.meta.url)) {
  runMigrations()
    .then(async () => {
      await closeDb();
    })
    .catch(async (err: unknown) => {
      console.error("[migrate] Lỗi:", err instanceof Error ? err.message : err);
      await closeDb().catch(() => {});
      process.exit(1);
    });
}
