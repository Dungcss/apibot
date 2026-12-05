# Agent shared context — APIBot

All agents work on the SAME project at `/workspace/apibot`. Dependencies are already installed.
**Never edit `package.json`, `tsconfig.json`, `next.config.ts`, `postcss.config.mjs`, `vitest.config.ts`, `drizzle.config.ts`, `.env*`.** If you think a dependency is missing, work around it with Node built-ins and mention it in your final report.

## Confirmed stack (versions installed)
Next.js **15.5** App Router (async `cookies()`/`headers()`/`params`), React 19, drizzle-orm 0.44.7 + drizzle-kit 0.31.11, postgres 3.4, jose 6, zod 3.25, tailwindcss 4.3 (CSS-first, `@import "tailwindcss"`), recharts 2.15, lucide-react 0.525, vitest 3.
Path alias `@/*` → `src/*`. TypeScript strict.

## Locked revenue model (from `src/lib/plans.ts` — do not change)
- 1 credit = 1.000 VND (`CREDIT_VND`).
- Plans: free / pro / business / enterprise with `priceVnd`, `includedCredits`, `rpm`, `tpd`, `concurrency`, `priority`.
- Signup bonus `SIGNUP_BONUS_CREDITS` = 50 credits.
- Top-up: `TOPUP_MIN_VND`..`TOPUP_MAX_VND`; top-up credits never expire, plan credits expire at end of cycle.
- Spend order: **plan credits first, then top-up credits**.

## Locked catalog (`src/lib/models.ts`)
`CATALOG` of `CatalogModel` with public `id`, `provider` (`openai` | `anthropic` | `gemini`), `upstreamId`, `pricing.{input,output}CreditsPerM` (credits per 1M tokens, customer price) and `{input,output}UsdPerM` (our cost). Helpers: `findModel`, `MODEL_IDS`, `computeCredits(model, promptTokens, completionTokens)`, `marginPercent`.
Prices may be overridden at runtime by rows in the `model_prices` table (admin panel).

## Shared types (`src/lib/types.ts`) — read it, use it, extend only additively
`AuthUser`, `ApiKeyRow`, `UsagePoint`, `UsageSummary`, `RequestLogRow`, `PaymentMethod`, `PaymentKind`, `PaymentRow`, `CheckoutResult`, `ChatMessage`, `ChatCompletionRequest`, `OpenAIUsage`, `OpenAIChunk`.

## Locked DB schema (`src/db/schema.ts` — owned by core agent, others READ it)
- `users` (uuid pk, email unique, password_hash, name, role `user|admin`, plan, `plan_credits` numeric(18,6), `credit_balance` numeric(18,6), plan_cycle_start, plan_renews_at, status, timestamps)
- `sessions` optional (JWT is primary; table for revocation)
- `api_keys` (id, user_id, name, prefix, key_hash unique, last_used_at, revoked_at, created_at)
- `models` runtime pricing override: `model_prices` (model_id pk, input_credits_per_m, output_credits_per_m, enabled)
- `usage_ledger` (id, user_id, kind `request|plan_grant|topup|grant|adjustment|refund`, credits numeric signed (negative = spend), source `plan|balance`, model, request_id, description, created_at)
- `requests` (id, user_id, api_key_id, model, status int, prompt_tokens, completion_tokens, credits numeric, latency_ms, streamed bool, upstream_provider, error text, created_at)
- `payments` (id, user_id, kind `topup|plan`, method, amount_vnd int, credits numeric, status `pending|paid|failed|expired`, plan_id, code unique, provider_ref, raw jsonb, created_at, paid_at)

Everyone reads `src/db/schema.ts` before writing queries. Import the db client only via `import { db } from "@/db/client"` and schema via `import * as t from "@/db/schema"`.

## Division of labour (do NOT write outside your scope)
| Agent | Owns |
|---|---|
| core | `src/db/**`, `src/lib/{auth.ts,password.ts,credits.ts,crypto.ts,env.ts,http.ts,format.ts}`, `scripts/**`, `tests/billing.test.ts` |
| gateway | `src/gateway/**`, `src/app/v1/**`, `src/lib/ratelimit.ts`, `tests/gateway.test.ts` |
| payments | `src/payments/**`, `src/app/api/payments/**`, `src/app/pay/**`, `tests/payments.test.ts` |
| ui | everything else under `src/app/**` (pages + layouts), `src/components/**`, `src/app/globals.css`, `src/lib/ui*.ts` |

If you need a server action or API route that is not in your scope, call an existing export from the owner's scope, or create the file ONLY in your own `src/app/api/<your-area>/` folder and document it.

## Rules
- **Money is never a JS float in DB.** Store credits as `numeric(18,6)`; in code use `number` for display and `string` for DB values. Use drizzle `sql` helpers for atomic updates (`UPDATE ... SET credit_balance = credit_balance - ${x} WHERE ... AND credit_balance >= ${x} RETURNING`).
- All provider keys stay server-side; never import `src/lib/env.ts` or db into a client component ("use client").
- Vietnamese UI copy. No English placeholders.
- Guard payment webhooks with signature verification; idempotent (payment id + status transition must be atomic).
- Run `npx tsc --noEmit` when done; your own files must be clean (errors in another agent's in-progress files are expected — say so).
- Write a test for every pure function that moves money, parses a webhook, or maps a provider payload.
- Report back: files created, public exports (name + signature), env vars used, anything the integrator must wire.
