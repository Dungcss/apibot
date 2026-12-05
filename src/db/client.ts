/**
 * Database client — `postgres` (postgres.js) driver + drizzle.
 *
 * - Lazy: creating the client does not open a connection; the first query does.
 * - Singleton across Next.js dev HMR through `globalThis`.
 * - Never throws at import time when DATABASE_URL is missing (falls back to the
 *   local development URL from docker-compose.yml).
 *
 * Only import from server code — never from a "use client" component.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { env } from "@/lib/env";
import * as schema from "./schema";

type Sql = ReturnType<typeof postgres>;
type Db = ReturnType<typeof createDb>;

function createDb(url: string) {
  const sql = postgres(url, {
    max: 10,
    idle_timeout: 30,
    connect_timeout: 10,
    // Postgres returns numeric as string by default — we rely on that for
    // money precision, and schema columns opt into `.mapWith(Number)` where
    // a number is safe.
    prepare: false,
  });
  const database = drizzle(sql, { schema });
  return Object.assign(database, { $client: sql });
}

const globalForDb = globalThis as unknown as {
  __apibotSql?: Sql;
  __apibotDb?: Db;
  __apibotDbUrl?: string;
};

function getOrCreate(): Db {
  const url = env.DATABASE_URL;
  // Reuse the pool across HMR / repeated imports unless the target changed
  // (tests and scripts switch TEST_DATABASE_URL at runtime).
  if (globalForDb.__apibotDb && globalForDb.__apibotDbUrl === url) {
    return globalForDb.__apibotDb;
  }
  const instance = createDb(url);
  globalForDb.__apibotSql = instance.$client;
  globalForDb.__apibotDb = instance;
  globalForDb.__apibotDbUrl = url;
  return instance;
}

/** Drizzle instance with `schema` bound (enables `db.query.users...`). */
export const db = getOrCreate();

/** Raw postgres.js client (for LISTEN/NOTIFY, transactions, bulk COPY, health checks). */
export const pg: Sql = db.$client;

/** True when the configured URL exists (always true — a fallback is used). */
export function databaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

/** Cheap readiness probe: `SELECT 1`. */
export async function pingDatabase(): Promise<boolean> {
  try {
    await pg`select 1`;
    return true;
  } catch {
    return false;
  }
}

/** Close the pool (scripts/tests). */
export async function closeDb(): Promise<void> {
  const sql = globalForDb.__apibotSql;
  delete globalForDb.__apibotSql;
  delete globalForDb.__apibotDb;
  delete globalForDb.__apibotDbUrl;
  if (sql) await sql.end({ timeout: 5 });
}

export type Database = Db;
