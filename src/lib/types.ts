/** Shared types for gateway ↔ payment ↔ UI. No imports from server-only code. */

export type AuthUser = {
  id: string; // uuid
  email: string;
  name: string;
  role: "user" | "admin";
  plan: string;
  planRenewsAt: string | null;
};

export type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string; // e.g. "ak_live_3f9a" — safe to display
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

export type UsagePoint = { date: string; credits: number; requests: number; tokens: number };

export type UsageSummary = {
  creditBalance: number; // top-up credits (VND / 1000)
  includedCredits: number; // plan credits left this cycle
  monthlySpendCredits: number;
  totalRequests: number;
  totalTokens: number;
  series: UsagePoint[];
  byModel: { model: string; credits: number; requests: number }[];
};

export type RequestLogRow = {
  id: string;
  createdAt: string;
  model: string;
  status: number;
  promptTokens: number;
  completionTokens: number;
  credits: number;
  latencyMs: number;
  streamed: boolean;
};

export type PaymentMethod = "vnpay" | "momo" | "payos" | "sepay";
export type PaymentKind = "topup" | "plan";

export type PaymentRow = {
  id: string;
  kind: PaymentKind;
  method: PaymentMethod;
  amountVnd: number;
  credits: number;
  status: "pending" | "paid" | "failed" | "expired";
  planId: string | null;
  code: string; // human-readable transfer code, e.g. "ABP-7F3K2Q"
  createdAt: string;
  paidAt: string | null;
};

export type CheckoutResult =
  | { kind: "redirect"; url: string }
  | { kind: "qr"; qrCodeUrl: string; transfer: { bank: string; account: string; holder: string; amountVnd: number; content: string } }
  | { kind: "error"; message: string };

// ---------- OpenAI-compatible chat types (subset we support) ----------
export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown[];
};

export type ChatCompletionRequest = {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  stop?: string | string[];
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: { type: string };
  [k: string]: unknown;
};

export type OpenAIChunk = {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: { role?: string; content?: string; tool_calls?: unknown[] };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

export type OpenAIUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };
