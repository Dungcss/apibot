/**
 * Drizzle schema for APIBot (Postgres 16).
 *
 * Money rules (see AGENTS.md):
 *  - all credit columns are `numeric(18,6)`; in code they are handled as
 *    strings and only converted to `number` for display/math on small values.
 *  - `usage_ledger.credits` is signed: positive = credit added, negative = spend.
 *  - plan credits (`users.plan_credits`) are spent first, then top-up credits
 *    (`users.credit_balance`).
 */
import { relations, sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const userRoleEnum = pgEnum("user_role", ["user", "admin"]);
export const userStatusEnum = pgEnum("user_status", ["active", "suspended", "deleted"]);
export const providerEnum = pgEnum("provider", ["openai", "anthropic", "gemini"]);

export const ledgerKindEnum = pgEnum("ledger_kind", [
  "request",
  "plan_grant",
  "topup",
  "grant",
  "adjustment",
  "refund",
]);

/** Where a ledger row's money moved: plan credits, top-up balance, or none/unknown. */
export const ledgerSourceEnum = pgEnum("ledger_source", ["plan", "balance", "none"]);

export const paymentKindEnum = pgEnum("payment_kind", ["topup", "plan"]);
export const paymentMethodEnum = pgEnum("payment_method", ["vnpay", "momo", "payos", "sepay"]);
export const paymentStatusEnum = pgEnum("payment_status", ["pending", "paid", "failed", "expired"]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** numeric(18,6) credit column, convertible in queries via `.mapWith(Number)`. */
const credits = (name: string) => numeric(name, { precision: 18, scale: 6 });

const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    name: text("name").notNull(),
    role: userRoleEnum("role").notNull().default("user"),
    /** plan id from src/lib/plans.ts: free | pro | business | enterprise */
    plan: text("plan").notNull().default("free"),
    /** plan credits left in the current cycle. */
    planCredits: credits("plan_credits").notNull().default("0"),
    /** top-up credits — never expire. */
    creditBalance: credits("credit_balance").notNull().default("0"),
    planCycleStart: timestamp("plan_cycle_start", { withTimezone: true }),
    planRenewsAt: timestamp("plan_renews_at", { withTimezone: true }),
    status: userStatusEnum("status").notNull().default("active"),
    /**
     * Bumped whenever the user's sessions must be invalidated (password change,
     * role change, suspend). JWT payload carries `ver`; a mismatch = revoked.
     */
    sessionVersion: integer("session_version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("users_email_uidx").on(sql`lower(${t.email})`),
    index("users_created_at_idx").on(t.createdAt),
    index("users_plan_renews_at_idx").on(t.planRenewsAt),
  ],
);

// ---------------------------------------------------------------------------
// sessions (optional: JWT is primary, this table enables revocation)
// ---------------------------------------------------------------------------

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** sha256 hex of the session JWT — never store the raw token. */
    tokenHash: text("token_hash"),
    userAgent: text("user_agent"),
    ip: text("ip"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("sessions_user_id_created_at_idx").on(t.userId, t.createdAt),
    index("sessions_expires_at_idx").on(t.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// api_keys
// ---------------------------------------------------------------------------

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** safe to display, e.g. "ak_live_3f9a1b7c" */
    prefix: text("prefix").notNull(),
    /** sha256 hex of the FULL key */
    keyHash: text("key_hash").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("api_keys_key_hash_uidx").on(t.keyHash),
    index("api_keys_user_id_created_at_idx").on(t.userId, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// model_prices (runtime override of the CATALOG)
// ---------------------------------------------------------------------------

export const modelPrices = pgTable("model_prices", {
  modelId: text("model_id").primaryKey(),
  inputCreditsPerM: credits("input_credits_per_m").notNull(),
  outputCreditsPerM: credits("output_credits_per_m").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ---------------------------------------------------------------------------
// usage_ledger (append-only, signed)
// ---------------------------------------------------------------------------

export const usageLedger = pgTable(
  "usage_ledger",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: ledgerKindEnum("kind").notNull(),
    /** signed: negative = spend, positive = credit */
    credits: credits("credits").notNull(),
    source: ledgerSourceEnum("source").notNull().default("none"),
    model: text("model"),
    requestId: uuid("request_id"),
    description: text("description"),
    createdAt: createdAt(),
  },
  (t) => [
    index("usage_ledger_user_id_created_at_idx").on(t.userId, t.createdAt),
    index("usage_ledger_request_id_idx").on(t.requestId),
    index("usage_ledger_kind_created_at_idx").on(t.kind, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// requests (one row per gateway request)
// ---------------------------------------------------------------------------

export const requests = pgTable(
  "requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
    model: text("model").notNull(),
    /** HTTP status reported to the client. */
    status: integer("status").notNull().default(200),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    credits: credits("credits").notNull().default("0"),
    latencyMs: integer("latency_ms").notNull().default(0),
    streamed: boolean("streamed").notNull().default(false),
    upstreamProvider: providerEnum("upstream_provider"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [
    index("requests_user_id_created_at_idx").on(t.userId, t.createdAt),
    index("requests_created_at_idx").on(t.createdAt),
    index("requests_model_created_at_idx").on(t.model, t.createdAt),
    index("requests_api_key_id_created_at_idx").on(t.apiKeyId, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// payments
// ---------------------------------------------------------------------------

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: paymentKindEnum("kind").notNull(),
    method: paymentMethodEnum("method").notNull(),
    amountVnd: integer("amount_vnd").notNull(),
    credits: credits("credits").notNull().default("0"),
    status: paymentStatusEnum("status").notNull().default("pending"),
    /** plan id when kind = "plan" */
    planId: text("plan_id"),
    /** human-readable transfer code, e.g. "ABP-7F3K2Q" */
    code: text("code").notNull(),
    providerRef: text("provider_ref"),
    raw: jsonb("raw").$type<Record<string, unknown> | null>(),
    /** set when the payment was settled (idempotency guard). */
    creditedAt: timestamp("credited_at", { withTimezone: true }),
    createdAt: createdAt(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("payments_code_uidx").on(t.code),
    index("payments_user_id_created_at_idx").on(t.userId, t.createdAt),
    index("payments_status_created_at_idx").on(t.status, t.createdAt),
    index("payments_provider_ref_idx").on(t.providerRef),
  ],
);

// ---------------------------------------------------------------------------
// Relations (optional sugar for db.query.*)
// ---------------------------------------------------------------------------

export const usersRelations = relations(users, ({ many }) => ({
  apiKeys: many(apiKeys),
  requests: many(requests),
  ledger: many(usageLedger),
  payments: many(payments),
  sessions: many(sessions),
}));

export const apiKeysRelations = relations(apiKeys, ({ one, many }) => ({
  user: one(users, { fields: [apiKeys.userId], references: [users.id] }),
  requests: many(requests),
}));

export const requestsRelations = relations(requests, ({ one }) => ({
  user: one(users, { fields: [requests.userId], references: [users.id] }),
  apiKey: one(apiKeys, { fields: [requests.apiKeyId], references: [apiKeys.id] }),
}));

export const usageLedgerRelations = relations(usageLedger, ({ one }) => ({
  user: one(users, { fields: [usageLedger.userId], references: [users.id] }),
}));

export const paymentsRelations = relations(payments, ({ one }) => ({
  user: one(users, { fields: [payments.userId], references: [users.id] }),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

// ---------------------------------------------------------------------------
// Inferred types
// ---------------------------------------------------------------------------

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;

export type ModelPrice = typeof modelPrices.$inferSelect;
export type NewModelPrice = typeof modelPrices.$inferInsert;

export type UsageLedgerRow = typeof usageLedger.$inferSelect;
export type NewUsageLedgerRow = typeof usageLedger.$inferInsert;

export type RequestRow = typeof requests.$inferSelect;
export type NewRequestRow = typeof requests.$inferInsert;

export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;

/** Union types of the enum columns, handy for helpers. */
export type UserRole = User["role"];
export type UserStatus = User["status"];
export type LedgerKind = UsageLedgerRow["kind"];
export type LedgerSource = UsageLedgerRow["source"];
export type PaymentKind = Payment["kind"];
export type PaymentMethod = Payment["method"];
export type PaymentStatus = Payment["status"];
