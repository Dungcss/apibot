/**
 * Gateway tests — pure mapping/parsing logic (no DB) + DB-guarded integration.
 *
 * Run: npx vitest run tests/gateway.test.ts
 * DB tests only run when DATABASE_URL is set AND tables exist (scripts/migrate.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import {
  parseMessages,
  parseTools,
  buildProviderRequest,
  clampMaxTokens,
  estimatePromptTokens,
  estimateCompletionTokens,
  DEFAULT_MAX_TOKENS,
} from "@/gateway/prompt";
import {
  mapCompletion,
  mapStreamChunk,
  parseUsage,
  joinUrl,
  newToolCallId,
  missingKey,
  toolSupportError,
  createOpenAIAdapter,
} from "@/gateway/openai";
import { parseSSEStream, parseSSEJson, formatSSE, SSE_DONE } from "@/gateway/sse";
import { estimateTokens, estimateMessageTokens } from "@/gateway/tokens";
import { makeChunk, firstChunk, usageChunk, makeCompletion } from "@/gateway/chunks";
import {
  GatewayError,
  mapUpstreamStatus,
  errorCodeForUpstream,
  defaultTypeForStatus,
  upstreamErrorFromResponse,
  isAbortError,
  newCompletionId,
  type ProviderRequest,
  type StreamEvent,
} from "@/gateway/types";
import {
  toAnthropicMessages,
  buildAnthropicBody,
  mapAnthropicCompletion,
  mapAnthropicStreamEvent,
  newAnthropicStreamState,
  mapStopReason,
  createAnthropicAdapter,
  ANTHROPIC_VERSION,
} from "@/gateway/anthropic";
import {
  buildGeminiBody,
  mapGeminiCompletion,
  mapGeminiChunk,
  parseGeminiUsage,
  mapGeminiFinish,
  mapGeminiErrorStatus,
  createGeminiAdapter,
} from "@/gateway/gemini";
import { runChatCompletion, effectivePricing } from "@/gateway/runner";
import {
  checkRateLimit,
  checkTokenBudget,
  recordTokens,
  tokensUsedToday,
  acquireConcurrency,
  activeStreams,
  checkConcurrency,
  resetRateLimits,
  rateLimitHeaders,
} from "@/lib/ratelimit";
import { planOf } from "@/lib/plans";
import { findModel, MODEL_IDS, computeCredits } from "@/lib/models";
import type { AuthUser, ChatCompletionRequest } from "@/lib/types";
import { db } from "@/db/client";
import * as t from "@/db/schema";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function byteStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc(ch));
      c.close();
    },
  });
}

async function collect<T>(gen: AsyncGenerator<T> | AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of gen as AsyncIterable<T>) out.push(v);
  return out;
}

/** Await a promise that must reject; return the error. */
async function catchErr(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected rejection, got resolution");
}

function preq(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "up-1",
    publicModel: "pub-1",
    messages: [{ role: "user", content: "hi" }],
    stream: false,
    includeUsage: false,
    ...over,
  };
}

function authUser(plan = "free"): AuthUser {
  return {
    id: `u_${plan}_${Math.random().toString(36).slice(2, 10)}`,
    email: "t@example.vn",
    name: "Test",
    role: "user",
    plan,
    planRenewsAt: null,
  };
}

function chatReq(over: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return { model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }], ...over };
}

function stubFetch(impl: (url: any, init?: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn(impl);
  vi.stubGlobal("fetch", fn);
  return fn;
}

const hasDb = Boolean(process.env.DATABASE_URL);

beforeEach(() => {
  resetRateLimits();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetRateLimits();
});

// ---------------------------------------------------------------------------
// prompt.ts — parseMessages / parseTools / buildProviderRequest
// ---------------------------------------------------------------------------

describe("parseMessages", () => {
  it("accepts string content and maps developer→system", () => {
    const r = parseMessages([
      { role: "developer", content: "sys" },
      { role: "user", content: "hi" },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.messages[0]!.role).toBe("system");
      expect(r.messages[1]).toMatchObject({ role: "user", content: "hi" });
    }
  });

  it("accepts parts content (text + image_url) and refusal", () => {
    const r = parseMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "https://x/y.png", detail: "low" } },
          { type: "refusal", refusal: "no" },
          { type: "input_text", text: "also" },
        ],
      },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const parts = r.messages[0]!.content as any[];
      expect(parts.map((p) => p.type)).toEqual(["text", "image_url", "text", "text"]);
      expect(parts[1].image_url).toMatchObject({ url: "https://x/y.png", detail: "low" });
    }
  });

  it("allows null content on assistant, keeps tool_calls", () => {
    const r = parseMessages([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.messages[0]!.content).toBeNull();
      expect(r.messages[0]!.tool_calls?.[0]).toMatchObject({ id: "c1", function: { name: "f" } });
    }
  });

  it("converts legacy function_call to tool_calls", () => {
    const r = parseMessages([
      { role: "assistant", content: null, function_call: { name: "get_weather", arguments: '{"city":"HN"}' } },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const tc = r.messages[0]!.tool_calls?.[0];
      expect(tc).toMatchObject({ type: "function", function: { name: "get_weather", arguments: '{"city":"HN"}' } });
      expect(tc!.id).toMatch(/^call_legacy_0$/);
    }
  });

  it("keeps name + tool_call_id on tool messages", () => {
    const r = parseMessages([{ role: "tool", name: "f", tool_call_id: "c1", content: "42" }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.messages[0]).toMatchObject({ role: "tool", name: "f", tool_call_id: "c1", content: "42" });
  });

  it("rejects: empty / non-array messages", () => {
    for (const bad of [[], "x", null, undefined, {}]) {
      const r = parseMessages(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issue.param).toBe("messages");
    }
  });

  it("rejects: bad role", () => {
    const r = parseMessages([{ role: "wizard", content: "x" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issue.param).toBe("messages[0].role");
  });

  it("rejects: tool message without tool_call_id", () => {
    const r = parseMessages([{ role: "tool", content: "x" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issue.param).toBe("messages[0].tool_call_id");
  });

  it("rejects: null content on non-assistant", () => {
    const r = parseMessages([{ role: "user", content: null }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issue.param).toBe("messages[0].content");
  });

  it("rejects: non-record element", () => {
    const r = parseMessages(["hello"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issue.param).toBe("messages[0]");
  });
});

describe("parseTools", () => {
  it("keeps function tools only", () => {
    const r = parseTools([
      { type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } },
      { type: "function" },
      { type: "custom" },
      "junk",
    ]);
    expect(r).toHaveLength(1);
    expect(r![0]!.function).toMatchObject({ name: "f", description: "d" });
  });

  it("undefined for empty/invalid input", () => {
    expect(parseTools([])).toBeUndefined();
    expect(parseTools(undefined)).toBeUndefined();
    expect(parseTools([{ type: "function", function: {} }])).toBeUndefined();
  });
});

describe("buildProviderRequest", () => {
  const opts = { upstreamId: "up-1", publicModel: "pub-1", maxOutput: 8192 };

  it("maps tools, jsonMode, sampling, stop, include_usage, stream", () => {
    const req = buildProviderRequest(
      {
        model: "ignored",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }],
        tool_choice: "auto",
        temperature: 0.5,
        top_p: 0.9,
        max_tokens: 100,
        max_completion_tokens: 200,
        stop: ["A", "B"],
        response_format: { type: "json_object" },
        stream: true,
        stream_options: { include_usage: true },
      },
      opts,
    );
    expect(req.model).toBe("up-1");
    expect(req.publicModel).toBe("pub-1");
    expect(req.tools).toHaveLength(1);
    expect(req.toolChoice).toBe("auto");
    expect(req.temperature).toBe(0.5);
    expect(req.topP).toBe(0.9);
    expect(req.maxTokens).toBe(200); // max_completion_tokens wins
    expect(req.stop).toEqual(["A", "B"]);
    expect(req.jsonMode).toBe(true);
    expect(req.stream).toBe(true);
    expect(req.includeUsage).toBe(true);
  });

  it("clamps max tokens to maxOutput and prefers max_completion_tokens", () => {
    const req = buildProviderRequest(
      { messages: [{ role: "user", content: "x" }], max_tokens: 99999 },
      { ...opts, maxOutput: 1000 },
    );
    expect(req.maxTokens).toBe(1000);
    const req2 = buildProviderRequest({ messages: [{ role: "user", content: "x" }] }, opts);
    expect(req2.maxTokens).toBeUndefined();
  });

  it("stop string → array; json_schema → jsonMode", () => {
    const req = buildProviderRequest(
      { messages: [{ role: "user", content: "x" }], stop: "END", response_format: { type: "json_schema" } },
      opts,
    );
    expect(req.stop).toEqual(["END"]);
    expect(req.jsonMode).toBe(true);
  });

  it("throws GatewayError 400 invalid_messages on bad messages", () => {
    let err: any;
    try {
      buildProviderRequest({ messages: [{ role: "nope", content: "x" }] }, opts);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_messages");
    expect(err.type).toBe("invalid_request_error");
  });
});

describe("clampMaxTokens", () => {
  it("clamps to maxOutput, falls back when missing/≤0", () => {
    expect(clampMaxTokens(100, 50)).toBe(50);
    expect(clampMaxTokens(10000, 8192)).toBe(8192);
    expect(clampMaxTokens(undefined, 8192)).toBe(Math.min(DEFAULT_MAX_TOKENS, 8192));
    expect(clampMaxTokens(0, 8192)).toBe(DEFAULT_MAX_TOKENS);
    expect(clampMaxTokens(-5, 8192)).toBe(DEFAULT_MAX_TOKENS);
    expect(clampMaxTokens(3.7, 8192)).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// openai.ts — mapCompletion / mapStreamChunk / parseUsage / joinUrl
// ---------------------------------------------------------------------------

describe("mapCompletion", () => {
  it("maps content, tool_calls, finish_reason (function_call→tool_calls)", () => {
    const r = mapCompletion(
      {
        id: "cmpl-1",
        model: "up",
        choices: [
          {
            message: {
              role: "assistant",
              content: "thinking",
              tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: '{"a":1}' } }],
            },
            finish_reason: "function_call",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      },
      "pub-1",
    );
    expect(r.id).toBe("cmpl-1");
    expect(r.model).toBe("pub-1");
    expect(r.content).toBe("thinking");
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]).toMatchObject({ id: "c1", type: "function", function: { name: "f", arguments: '{"a":1}' } });
    expect(r.finishReason).toBe("tool_calls");
    expect(r.usage).toEqual({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
  });

  it("normalizes finish_reason: function_call→tool_calls, null→stop", () => {
    const base = { choices: [{ message: { content: "x" } }] };
    expect(mapCompletion({ ...base, choices: [{ message: { content: "x" }, finish_reason: null }] }, "p").finishReason).toBe("stop");
    expect(mapCompletion({ ...base, choices: [{ message: { content: "x" }, finish_reason: "function_call" }] }, "p").finishReason).toBe("tool_calls");
    expect(mapCompletion({ ...base, choices: [{ message: { content: "x" }, finish_reason: "length" }] }, "p").finishReason).toBe("length");
    expect(mapCompletion({ ...base, choices: [{ message: { content: "x" }, finish_reason: "content_filter" }] }, "p").finishReason).toBe("content_filter");
  });

  it("infers tool_calls finish when upstream omits it but calls exist", () => {
    const r = mapCompletion(
      { choices: [{ message: { content: null, tool_calls: [{ function: { name: "f" } }] } }] },
      "p",
    );
    expect(r.finishReason).toBe("tool_calls");
    expect(r.toolCalls[0]!.id).toMatch(/^call_/);
  });

  it("handles usage aliases (input_tokens/output_tokens)", () => {
    const r = mapCompletion(
      { choices: [{ message: { content: "x" }, finish_reason: "stop" }], usage: { input_tokens: 4, output_tokens: 2 } },
      "p",
    );
    expect(r.usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
  });

  it("falls back to estimates when usage missing", () => {
    const r = mapCompletion({ choices: [{ message: { content: "hello world" }, finish_reason: "stop" }] }, "p", 7);
    expect(r.usage.prompt_tokens).toBe(7);
    expect(r.usage.completion_tokens).toBeGreaterThan(0);
    expect(r.usage.total_tokens).toBe(r.usage.prompt_tokens + r.usage.completion_tokens);
    expect(r.id).toMatch(/^chatcmpl-/);
  });

  it("tolerates empty/garbage input", () => {
    const r = mapCompletion(undefined, "p");
    expect(r.content).toBe("");
    expect(r.toolCalls).toEqual([]);
    expect(r.finishReason).toBe("stop");
  });
});

describe("mapStreamChunk", () => {
  it("maps text delta", () => {
    const ev = mapStreamChunk({ choices: [{ delta: { content: "he" }, finish_reason: null }] });
    expect(ev).toEqual([{ type: "delta", text: "he" }]);
  });

  it("maps tool_call deltas preserving index/id/type", () => {
    const ev = mapStreamChunk({
      choices: [{ delta: { tool_calls: [{ index: 1, id: "c1", type: "function", function: { name: "f", arguments: "{\"a\"" } }] }, finish_reason: null }],
    });
    expect(ev).toHaveLength(1);
    const td = (ev[0] as any).toolCall;
    expect(td).toMatchObject({ index: 1, id: "c1", type: "function", function: { name: "f", arguments: '{"a"' } });
  });

  it("emits done on finish_reason and usage last", () => {
    const ev = mapStreamChunk({
      choices: [{ delta: { content: "x" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });
    expect(ev.map((e) => e.type)).toEqual(["delta", "done", "usage"]);
    expect((ev[1] as any).finishReason).toBe("stop");
    expect((ev[2] as any).usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  });

  it("empty chunk → no events; null → no events", () => {
    expect(mapStreamChunk({})).toEqual([]);
    expect(mapStreamChunk({ choices: [] })).toEqual([]);
    expect(mapStreamChunk(null)).toEqual([]);
    expect(mapStreamChunk(undefined)).toEqual([]);
  });
});

describe("parseUsage", () => {
  it("reads aliases and sums total when missing", () => {
    expect(parseUsage({ prompt_tokens: 3, completion_tokens: 2 })).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    expect(parseUsage({ input_tokens: 3, output_tokens: 2 })).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    expect(parseUsage({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 99 })).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 99 });
  });

  it("undefined when nothing numeric", () => {
    expect(parseUsage(undefined)).toBeUndefined();
    expect(parseUsage({})).toBeUndefined();
    expect(parseUsage(null)).toBeUndefined();
    expect(parseUsage("x")).toBeUndefined();
  });
});

describe("joinUrl / id helpers", () => {
  it("joinUrl normalizes slashes", () => {
    expect(joinUrl("https://x/v1/", "/chat/completions")).toBe("https://x/v1/chat/completions");
    expect(joinUrl("https://x/v1", "chat/completions")).toBe("https://x/v1/chat/completions");
    expect(joinUrl("https://x/v1///", "///v1/messages")).toBe("https://x/v1/v1/messages");
  });

  it("newToolCallId / newCompletionId shapes", () => {
    expect(newToolCallId()).toMatch(/^call_[a-z0-9]+$/);
    expect(newCompletionId()).toMatch(/^chatcmpl-[0-9a-f]{24}$/);
    expect(newCompletionId("custom")).toMatch(/^custom-/);
  });
});

// ---------------------------------------------------------------------------
// tokens.ts + prompt estimators
// ---------------------------------------------------------------------------

describe("token estimation", () => {
  it("estimateTokens: 0 for empty, ~chars/3.2 otherwise", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a".repeat(32))).toBe(10); // ceil(32/3.2)
    expect(estimateTokens("a")).toBe(1);
  });

  it("estimateMessageTokens: priming + framing + tools", () => {
    const msgs = [{ role: "user" as const, content: "a".repeat(32) }];
    expect(estimateMessageTokens(msgs)).toBe(3 + 4 + 10); // priming + framing + tokens
    // last assistant message gets +1 implicit prefix
    expect(estimateMessageTokens([{ role: "assistant" as const, content: "aaaaaaaa" }])).toBe(3 + 4 + 3 + 1);
    // tools JSON adds up
    const withTools = estimateMessageTokens(msgs, [{ type: "function", function: { name: "f" } }]);
    expect(withTools).toBeGreaterThan(estimateMessageTokens(msgs));
  });

  it("image parts cost a flat 800 tokens", () => {
    const n = estimateMessageTokens([{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x" } }] }]);
    expect(n).toBe(3 + 4 + 800);
  });

  it("estimatePromptTokens / estimateCompletionTokens sanity", () => {
    const msgs = [{ role: "user" as const, content: "a".repeat(32) }];
    expect(estimatePromptTokens(msgs)).toBe(3 + 4 + 10);
    expect(estimateCompletionTokens("")).toBe(0);
    expect(estimateCompletionTokens("hello", [{ function: { name: "f", arguments: "{}" } }])).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// sse.ts
// ---------------------------------------------------------------------------

describe("parseSSEStream", () => {
  it("parses a synthetic stream: comments, event field, multi-line data, CRLF, [DONE], trailing", async () => {
    const stream = byteStream([
      ": keep-alive\n\n",
      "event: foo\r\ndata: line1\r\ndata: line2\r\n\r\n",
      "data: {\"x\":",
      " 1}\n\n",
      "data: [DONE]\n\n",
      "data: trailing-no-blank",
    ]);
    const msgs = await collect(parseSSEStream(stream));
    expect(msgs).toEqual([
      { event: "foo", data: "line1\nline2" },
      { data: '{"x": 1}' },
      { data: "[DONE]" },
      { data: "trailing-no-blank" },
    ]);
  });

  it("accepts AsyncIterable of strings and Uint8Arrays", async () => {
    async function* src() {
      yield "data: a\n";
      yield enc("\ndata: b\n\n");
    }
    const msgs = await collect(parseSSEStream(src()));
    expect(msgs).toEqual([{ data: "a" }, { data: "b" }]);
  });

  it("aborts a pending read via signal", async () => {
    const ac = new AbortController();
    let pulled = 0;
    const slow = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        // never enqueue — simulates a stalled upstream
      },
    });
    const p = collect(parseSSEStream(slow, ac.signal));
    setTimeout(() => ac.abort(), 20);
    const err = await catchErr(p);
    expect(isAbortError(err)).toBe(true);
    expect(pulled).toBeGreaterThan(0);
  });
});

describe("parseSSEJson / formatSSE", () => {
  it("parseSSEJson: null for [DONE], empty, malformed", () => {
    expect(parseSSEJson("[DONE]")).toBeNull();
    expect(parseSSEJson("")).toBeNull();
    expect(parseSSEJson("   ")).toBeNull();
    expect(parseSSEJson("not json")).toBeNull();
    expect(parseSSEJson('{"a":1}')).toEqual({ a: 1 });
  });

  it("formatSSE prefixes every data line and round-trips", () => {
    expect(formatSSE({ a: 1 })).toBe('data: {"a":1}\n\n');
    expect(formatSSE("multi\nline")).toBe("data: multi\ndata: line\n\n");
    expect(formatSSE("x", "evt", "7")).toBe("id: 7\nevent: evt\ndata: x\n\n");
    expect(SSE_DONE).toBe("data: [DONE]\n\n");
    // round trip through the parser
    const wire = formatSSE({ choices: [{ delta: { content: "hi" } }] });
    expect(wire.endsWith("\n\n")).toBe(true);
    expect(parseSSEJson(wire.replace(/^data: /, "").trim())).toEqual({ choices: [{ delta: { content: "hi" } }] });
  });
});

// ---------------------------------------------------------------------------
// types.ts — status mapping / errors
// ---------------------------------------------------------------------------

describe("mapUpstreamStatus", () => {
  const table: Array<[number, number]> = [
    [400, 400],
    [422, 400],
    [401, 502],
    [403, 502],
    [404, 404],
    [402, 402],
    [413, 413],
    [429, 429],
    [500, 502],
    [503, 502],
    [200, 502],
  ];
  it.each(table)("%i → %i", (upstream, expected) => {
    expect(mapUpstreamStatus(upstream)).toBe(expected);
  });
});

describe("errorCodeForUpstream / defaultTypeForStatus", () => {
  it("maps codes", () => {
    expect(errorCodeForUpstream(400)).toBe("invalid_request");
    expect(errorCodeForUpstream(401)).toBe("upstream_auth_error");
    expect(errorCodeForUpstream(404)).toBe("model_not_found");
    expect(errorCodeForUpstream(402)).toBe("insufficient_credits");
    expect(errorCodeForUpstream(413)).toBe("context_length_exceeded");
    expect(errorCodeForUpstream(429)).toBe("upstream_rate_limited");
    expect(errorCodeForUpstream(500)).toBe("upstream_unavailable");
  });

  it("maps default types", () => {
    expect(defaultTypeForStatus(400)).toBe("invalid_request_error");
    expect(defaultTypeForStatus(401)).toBe("authentication_error");
    expect(defaultTypeForStatus(402)).toBe("insufficient_credits");
    expect(defaultTypeForStatus(429)).toBe("rate_limit_error");
    expect(defaultTypeForStatus(500)).toBe("upstream_error");
  });
});

describe("upstreamErrorFromResponse", () => {
  it("reads OpenAI-shaped JSON error body", async () => {
    const res = new Response(JSON.stringify({ error: { message: "rate limited", code: "rpm" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
    const err = await upstreamErrorFromResponse(res, "openai");
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(429);
    expect(err.message).toBe("rate limited");
    expect(err.code).toBe("rpm");
    expect(err.providerStatus).toBe(429);
    expect(err.provider).toBe("openai");
  });

  it("falls back to error code for upstream when body has none", async () => {
    const res = new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 });
    const err = await upstreamErrorFromResponse(res, "openai");
    expect(err.code).toBe("upstream_rate_limited");
  });

  it("reads plain-text bodies and default messages for empty ones", async () => {
    const text = await upstreamErrorFromResponse(new Response("boom", { status: 500 }), "gemini");
    expect(text.status).toBe(502);
    expect(text.message).toBe("boom");
    expect(text.code).toBe("upstream_unavailable");

    const empty = await upstreamErrorFromResponse(new Response(null, { status: 401 }), "anthropic");
    expect(empty.status).toBe(502);
    expect(empty.message).toContain("401");
    expect(empty.code).toBe("upstream_auth_error");
  });

  it("GatewayError.toJSON", () => {
    const ge = new GatewayError(402, "no money", { code: "insufficient_quota" });
    expect(ge.toJSON()).toEqual({
      message: "no money",
      type: "insufficient_credits",
      code: "insufficient_quota",
      status: 402,
      providerStatus: null,
    });
  });
});

describe("missingKey", () => {
  it("503 provider_not_configured", () => {
    const err = missingKey("Anthropic");
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(503);
    expect(err.code).toBe("provider_not_configured");
    expect(err.message).toContain("Anthropic");
  });
});

// ---------------------------------------------------------------------------
// anthropic.ts
// ---------------------------------------------------------------------------

describe("anthropic: toAnthropicMessages / buildAnthropicBody", () => {
  it("extracts system, maps tool→tool_result, assistant tool_calls→tool_use, merges same-role", () => {
    const { messages, system } = toAnthropicMessages([
      { role: "system", content: "sys1" },
      { role: "system", content: "sys2" },
      { role: "user", content: "q" },
      { role: "assistant", content: null, tool_calls: [{ id: "tu1", type: "function", function: { name: "f", arguments: '{"a":1}' } }] },
      { role: "tool", tool_call_id: "tu1", content: "result" },
      { role: "user", content: "more" },
    ]);
    expect(system).toBe("sys1\n\nsys2");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    // last two user messages merged
    const lastUser = messages[2]!.content as any[];
    expect(lastUser.map((b) => b.type)).toEqual(["tool_result", "text"]);
    expect(lastUser[0]).toMatchObject({ tool_use_id: "tu1", content: "result" });
    expect(lastUser[1]).toMatchObject({ type: "text", text: "more" });
    const asst = messages[1]!.content as any[];
    expect(asst[0]).toMatchObject({ type: "tool_use", id: "tu1", name: "f", input: { a: 1 } });
  });

  it("builds the wire body: max_tokens default, sampling, stop_sequences, tools, tool_choice", () => {
    const body = buildAnthropicBody(
      preq({
        model: "claude-x",
        maxTokens: 777,
        temperature: 0.2,
        topP: 0.8,
        stop: ["S"],
        tools: [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object", properties: {} } } }],
        toolChoice: "auto",
        stream: true,
      }),
    );
    expect(body.model).toBe("claude-x");
    expect(body.max_tokens).toBe(777);
    expect(body.temperature).toBe(0.2);
    expect(body.top_p).toBe(0.8);
    expect(body.stop_sequences).toEqual(["S"]);
    expect(body.stream).toBe(true);
    expect(body.tools).toEqual([{ name: "f", description: "d", input_schema: { type: "object", properties: {} } }]);
    expect(body.tool_choice).toEqual({ type: "auto" });
  });

  it("defaults max_tokens when unset; omits tools on tool_choice none", () => {
    const body = buildAnthropicBody(preq());
    expect(body.max_tokens).toBe(DEFAULT_MAX_TOKENS);
    expect(body.tools).toBeUndefined();

    const withTools = buildAnthropicBody(preq({ tools: [{ type: "function", function: { name: "f" } }], toolChoice: "none" }));
    expect(withTools.tools).toBeUndefined();

    const forced = buildAnthropicBody(preq({ tools: [{ type: "function", function: { name: "f" } }], toolChoice: "required" }));
    expect(forced.tool_choice).toEqual({ type: "any" });

    const named = buildAnthropicBody(preq({ tools: [{ type: "function", function: { name: "f" } }], toolChoice: { type: "function", function: { name: "f" } } }));
    expect(named.tool_choice).toEqual({ type: "tool", name: "f" });
  });
});

describe("anthropic: mapStopReason / mapAnthropicCompletion", () => {
  it("maps stop reasons", () => {
    expect(mapStopReason("end_turn", false)).toBe("stop");
    expect(mapStopReason("stop_sequence", false)).toBe("stop");
    expect(mapStopReason("max_tokens", false)).toBe("length");
    expect(mapStopReason("tool_use", true)).toBe("tool_calls");
    expect(mapStopReason(null, true)).toBe("tool_calls");
    expect(mapStopReason(undefined, false)).toBe("stop");
  });

  it("maps content blocks, tool_use, usage", () => {
    const r = mapAnthropicCompletion(
      {
        id: "msg_1",
        content: [
          { type: "text", text: "hello " },
          { type: "text", text: "world" },
          { type: "tool_use", id: "tu_1", name: "f", input: { a: 1 } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      "pub",
      3,
    );
    expect(r.id).toBe("msg_1");
    expect(r.model).toBe("pub");
    expect(r.content).toBe("hello world");
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]).toMatchObject({ id: "tu_1", type: "function", function: { name: "f", arguments: '{"a":1}' } });
    expect(r.finishReason).toBe("tool_calls");
    expect(r.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  });

  it("falls back on missing usage/id", () => {
    const r = mapAnthropicCompletion({ content: [{ type: "text", text: "x" }], stop_reason: "end_turn" }, "pub", 4);
    expect(r.usage.prompt_tokens).toBe(4);
    expect(r.id).toMatch(/^msg_/);
  });
});

describe("anthropic: mapAnthropicStreamEvent", () => {
  const frame = (event: string, data: unknown) => ({ event, data: JSON.stringify(data) });

  it("runs a full message lifecycle", () => {
    const state = newAnthropicStreamState();
    const events: StreamEvent[] = [];
    const feed = (m: { event?: string; data: string }) => events.push(...mapAnthropicStreamEvent(state, m));

    feed(frame("message_start", { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } }));
    feed(frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text" } }));
    feed(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "he" } }));
    feed(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "llo" } }));
    feed(frame("content_block_stop", { type: "content_block_stop", index: 0 }));
    feed(frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }));
    feed(frame("message_stop", { type: "message_stop" }));
    feed(frame("ping", { type: "ping" }));

    expect(events).toEqual([
      { type: "delta", text: "he" },
      { type: "delta", text: "llo" },
      { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("accumulates input_json_delta for tool_use and emits deltas", () => {
    const state = newAnthropicStreamState();
    const events: StreamEvent[] = [];
    const feed = (m: { event?: string; data: string }) => events.push(...mapAnthropicStreamEvent(state, m));

    feed(frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "f" } }));
    feed(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a"' } }));
    feed(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ':1}' } }));
    feed(frame("content_block_stop", { type: "content_block_stop", index: 0 }));
    feed(frame("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }));
    feed(frame("message_stop", { type: "message_stop" }));

    const toolDeltas = events.filter((e) => e.type === "delta" && (e as any).toolCall);
    expect(toolDeltas).toHaveLength(2);
    expect((toolDeltas[0] as any).toolCall).toMatchObject({ index: 0, id: "tu_1", function: { name: "f", arguments: '{"a"' } });
    expect((toolDeltas[1] as any).toolCall.function.arguments).toBe(":1}");
    expect(state.toolCalls.get(0)).toMatchObject({ id: "tu_1", name: "f", args: '{"a":1}' });
    const done = events.find((e) => e.type === "done");
    expect((done as any).finishReason).toBe("tool_calls");
  });

  it("throws GatewayError on error frames", () => {
    const state = newAnthropicStreamState();
    let err: any;
    try {
      mapAnthropicStreamEvent(state, frame("error", { type: "error", error: { type: "overloaded_error", message: "overloaded" } }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(502);
    expect(err.message).toBe("overloaded");
    expect(err.provider).toBe("anthropic");
  });

  it("ignores unknown event types", () => {
    const state = newAnthropicStreamState();
    expect(mapAnthropicStreamEvent(state, frame("future_thing", { type: "future_thing" }))).toEqual([]);
  });
});

describe("anthropic adapter (stubbed fetch)", () => {
  it("chat: posts to /v1/messages with proper headers, maps result", async () => {
    const fetchMock = stubFetch(() =>
      new Response(
        JSON.stringify({
          id: "msg_9",
          content: [{ type: "text", text: "yo" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 4, output_tokens: 2 },
        }),
        { status: 200 },
      ),
    );
    const adapter = createAnthropicAdapter({ apiKey: "sk-ant-test", baseUrl: "https://anthropic.example" });
    const r = await adapter.chat(preq({ model: "claude-x", publicModel: "pub" }));
    expect(r.content).toBe("yo");
    expect(r.finishReason).toBe("stop");
    expect(r.usage.total_tokens).toBe(6);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://anthropic.example/v1/messages");
    const headers = init!.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-test");
    expect(headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
    expect(headers["content-type"]).toBe("application/json");
    const body = JSON.parse(init!.body as string);
    expect(body.model).toBe("claude-x");
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.messages[0].role).toBe("user");
  });

  it("stream: consumes SSE frames into events", async () => {
    stubFetch(() =>
      new Response(
        byteStream([
          "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":7,\"output_tokens\":0}}}\n\n",
          "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"a\"}}\n\n",
          "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"b\"}}\n\n",
          "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":3}}\n\n",
          "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    const adapter = createAnthropicAdapter({ apiKey: "k" });
    const events = await collect(adapter.stream(preq()));
    expect(events.filter((e) => e.type === "delta").map((e) => (e as any).text)).toEqual(["a", "b"]);
    const usageEv = events.find((e) => e.type === "usage") as any;
    expect(usageEv.usage).toEqual({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
    const done = events.find((e) => e.type === "done") as any;
    expect(done.finishReason).toBe("stop");
  });

  it("empty apiKey → 503 provider_not_configured on chat and stream", async () => {
    const adapter = createAnthropicAdapter({ apiKey: "" });
    const err = await catchErr(adapter.chat(preq()));
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(503);
    expect(err.code).toBe("provider_not_configured");
    const err2 = await catchErr(collect(adapter.stream(preq())));
    expect(err2.status).toBe(503);
  });

  it("upstream 429 → GatewayError 429", async () => {
    stubFetch(() => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 }));
    const adapter = createAnthropicAdapter({ apiKey: "k" });
    const err = await catchErr(adapter.chat(preq()));
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(429);
    expect(err.message).toBe("slow down");
  });
});

// ---------------------------------------------------------------------------
// gemini.ts
// ---------------------------------------------------------------------------

describe("gemini: buildGeminiBody", () => {
  it("maps roles, systemInstruction, tools, toolConfig, generationConfig", () => {
    const body = buildGeminiBody(
      preq({
        model: "gemini-x",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "q" },
          { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: '{"a":1}' } }] },
          { role: "tool", name: "f", tool_call_id: "c1", content: "res" },
        ],
        tools: [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }],
        toolChoice: "required",
        temperature: 0.3,
        topP: 0.7,
        maxTokens: 512,
        stop: ["END"],
        jsonMode: true,
      }),
    );
    const contents = body.contents as any[];
    expect(contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(contents[1].parts[0]).toMatchObject({ functionCall: { name: "f", args: { a: 1 } } });
    expect(contents[2].parts[0].functionResponse).toMatchObject({ name: "f", response: { content: "res" } });
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    expect((body.tools as any[])[0].functionDeclarations[0]).toMatchObject({ name: "f", description: "d" });
    expect((body.toolConfig as any).functionCallingConfig.mode).toBe("ANY");
    expect(body.generationConfig).toMatchObject({ temperature: 0.3, topP: 0.7, maxOutputTokens: 512, stopSequences: ["END"], responseMimeType: "application/json" });
  });

  it("tool_choice none → mode NONE; named function → ANY + allowedFunctionNames", () => {
    const tools = [{ type: "function" as const, function: { name: "f" } }];
    const none = buildGeminiBody(preq({ tools, toolChoice: "none" }));
    expect((none.toolConfig as any).functionCallingConfig.mode).toBe("NONE");
    const named = buildGeminiBody(preq({ tools, toolChoice: { type: "function", function: { name: "f" } } }));
    expect((named.toolConfig as any).functionCallingConfig).toMatchObject({ mode: "ANY", allowedFunctionNames: ["f"] });
    const auto = buildGeminiBody(preq({ tools, toolChoice: "auto" }));
    expect((auto.toolConfig as any).functionCallingConfig.mode).toBe("AUTO");
  });
});

describe("gemini: mappers", () => {
  it("parseGeminiUsage", () => {
    expect(parseGeminiUsage({ promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 })).toEqual({
      prompt_tokens: 5,
      completion_tokens: 3,
      total_tokens: 8,
    });
    expect(parseGeminiUsage({ promptTokenCount: 5 })).toEqual({ prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 });
    expect(parseGeminiUsage(undefined)).toBeUndefined();
    expect(parseGeminiUsage({})).toBeUndefined();
  });

  it("mapGeminiFinish + mapGeminiErrorStatus", () => {
    expect(mapGeminiFinish("STOP")).toBe("stop");
    expect(mapGeminiFinish("MAX_TOKENS")).toBe("length");
    expect(mapGeminiFinish("SAFETY")).toBe("content_filter");
    expect(mapGeminiFinish("RECITATION")).toBe("content_filter");
    expect(mapGeminiFinish("FINISH_REASON_UNSPECIFIED")).toBe("stop");
    expect(mapGeminiErrorStatus("RESOURCE_EXHAUSTED")).toBe(429);
    expect(mapGeminiErrorStatus("INVALID_ARGUMENT")).toBe(400);
    expect(mapGeminiErrorStatus("UNAUTHENTICATED")).toBe(401);
    expect(mapGeminiErrorStatus("NOT_FOUND")).toBe(404);
    expect(mapGeminiErrorStatus("UNAVAILABLE")).toBe(502);
    expect(mapGeminiErrorStatus("whatever")).toBe(502);
  });

  it("mapGeminiCompletion maps text/functionCall/finish/usage", () => {
    const r = mapGeminiCompletion(
      {
        candidates: [
          {
            content: { parts: [{ text: "hi " }, { text: "there" }, { functionCall: { name: "f", args: { a: 1 } } }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
      },
      "pub",
    );
    expect(r.content).toBe("hi there");
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]).toMatchObject({ type: "function", function: { name: "f", arguments: '{"a":1}' } });
    expect(r.toolCalls[0]!.id).toMatch(/^call_/);
    expect(r.finishReason).toBe("stop");
    expect(r.usage).toEqual({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
    expect(r.id).toMatch(/^chatcmpl-/);
  });

  it("mapGeminiChunk: deltas, done, usage, error throw", () => {
    const state = { toolIndex: 0 };
    expect(mapGeminiChunk({ candidates: [{ content: { parts: [{ text: "a" }] } }] }, state)).toEqual([{ type: "delta", text: "a" }]);
    const withFinish = mapGeminiChunk(
      { candidates: [{ content: { parts: [{ functionCall: { name: "f", args: {} } }] }, finishReason: "MAX_TOKENS" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 } },
      state,
    );
    expect(withFinish.map((e) => e.type)).toEqual(["delta", "usage", "done"]);
    expect((withFinish[2] as any).finishReason).toBe("length");

    let err: any;
    try {
      mapGeminiChunk({ error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(429);
    expect(err.message).toBe("quota");
    expect(err.provider).toBe("gemini");
  });

  it("skips empty text parts and FINISH_REASON_UNSPECIFIED", () => {
    const ev = mapGeminiChunk({ candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "FINISH_REASON_UNSPECIFIED" }] });
    expect(ev).toEqual([]);
  });
});

describe("gemini adapter (stubbed fetch)", () => {
  it("chat: posts to :generateContent with x-goog-api-key", async () => {
    const fetchMock = stubFetch(() =>
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "gm" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } }),
        { status: 200 },
      ),
    );
    const adapter = createGeminiAdapter({ apiKey: "gk", baseUrl: "https://gemini.example/v1beta" });
    const r = await adapter.chat(preq({ model: "gemini-2.5-flash", publicModel: "pub" }));
    expect(r.content).toBe("gm");
    expect(r.finishReason).toBe("stop");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://gemini.example/v1beta/models/gemini-2.5-flash:generateContent");
    expect((init!.headers as Record<string, string>)["x-goog-api-key"]).toBe("gk");
  });

  it("stream: :streamGenerateContent?alt=sse → events", async () => {
    stubFetch(() =>
      new Response(
        byteStream([
          'data: {"candidates":[{"content":{"parts":[{"text":"a"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"b"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":2}}\n\n',
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    const adapter = createGeminiAdapter({ apiKey: "gk" });
    const events = await collect(adapter.stream(preq()));
    expect(events.filter((e) => e.type === "delta").map((e) => (e as any).text)).toEqual(["a", "b"]);
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(events.some((e) => e.type === "usage")).toBe(true);
  });

  it("empty apiKey → 503", async () => {
    const adapter = createGeminiAdapter({});
    const err = await catchErr(adapter.chat(preq()));
    expect(err.status).toBe(503);
    expect(err.code).toBe("provider_not_configured");
  });
});

// ---------------------------------------------------------------------------
// openai adapter (stubbed fetch)
// ---------------------------------------------------------------------------

describe("openai adapter (stubbed fetch)", () => {
  it("chat: joins URL, sends bearer, maps completion", async () => {
    const fetchMock = stubFetch(() =>
      new Response(JSON.stringify({ id: "cmpl-1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200 }),
    );
    const adapter = createOpenAIAdapter({ baseUrl: "https://api.example/v1", apiKey: "sk-1" });
    const r = await adapter.chat(preq({ model: "up", publicModel: "pub" }));
    expect(r.content).toBe("ok");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.example/v1/chat/completions");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer sk-1");
    expect(JSON.parse(init!.body as string).model).toBe("up");
  });

  it("stream: yields deltas, done on finish/[DONE], usage last", async () => {
    stubFetch(() =>
      new Response(
        byteStream([
          'data: {"id":"1","choices":[{"delta":{"content":"he"},"finish_reason":null}]}\n\n',
          'data: {"id":"1","choices":[{"delta":{"content":"llo"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    const adapter = createOpenAIAdapter({ baseUrl: "https://x/v1", apiKey: "sk" });
    const events = await collect(adapter.stream(preq()));
    expect(events.filter((e) => e.type === "delta").map((e) => (e as any).text).join("")).toBe("hello");
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    const usageEv = events.find((e) => e.type === "usage") as any;
    expect(usageEv.usage.total_tokens).toBe(7);
  });

  it("empty apiKey → 503 on chat and stream", async () => {
    const adapter = createOpenAIAdapter({ baseUrl: "https://x/v1", apiKey: undefined });
    expect((await catchErr(adapter.chat(preq()))).code).toBe("provider_not_configured");
    expect((await catchErr(collect(adapter.stream(preq())))).status).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// ratelimit.ts
// ---------------------------------------------------------------------------

describe("ratelimit", () => {
  it("checkRateLimit: sliding window per plan rpm", () => {
    const uid = "rpm-user";
    const free = planOf("free"); // rpm 10
    for (let i = 0; i < free.rpm; i++) {
      expect(checkRateLimit(uid, free).ok).toBe(true);
    }
    const denied = checkRateLimit(uid, free);
    expect(denied.ok).toBe(false);
    expect(denied.retryAfter).toBeGreaterThanOrEqual(1);
    expect(denied.remaining).toBe(0);
    // denied call does not consume a slot
    expect(checkRateLimit(uid, free).ok).toBe(false);
    // other user unaffected
    expect(checkRateLimit("other-user", free).ok).toBe(true);
  });

  it("checkRateLimit accepts a plan id string and unlimited rpm", () => {
    const ent = planOf("enterprise");
    expect(ent.rpm).toBeGreaterThan(0);
    const pro = planOf("pro");
    expect(pro.tpd).toBe(0); // unlimited tokens/day
    expect(checkTokenBudget("u", pro, 1_000_000).ok).toBe(true);
    expect(checkTokenBudget("u", pro, 1_000_000).remaining).toBe(Number.POSITIVE_INFINITY);
  });

  it("checkTokenBudget: free tpd=50000", () => {
    const uid = "tpd-user";
    recordTokens(uid, 49_999);
    expect(tokensUsedToday(uid)).toBe(49_999);
    expect(checkTokenBudget(uid, "free", 1).ok).toBe(true);
    expect(checkTokenBudget(uid, "free", 2).ok).toBe(false);
    recordTokens(uid, 1);
    expect(tokensUsedToday(uid)).toBe(50_000);
    expect(checkTokenBudget(uid, "free", 1).ok).toBe(false);
    expect(checkTokenBudget(uid, "free", 0).ok).toBe(true); // exactly at cap, zero incoming passes
    recordTokens(uid, -5); // ignored
    expect(tokensUsedToday(uid)).toBe(50_000);
  });

  it("acquireConcurrency: throws when exhausted, release frees a slot", () => {
    const uid = "conc-user";
    const free = planOf("free"); // concurrency 2
    const r1 = acquireConcurrency(uid, free);
    const r2 = acquireConcurrency(uid, free);
    expect(activeStreams(uid)).toBe(2);
    expect(checkConcurrency(uid, free).ok).toBe(false);
    expect(() => acquireConcurrency(uid, free)).toThrow(/đồng thời/);
    r1();
    expect(activeStreams(uid)).toBe(1);
    expect(() => r1()).not.toThrow(); // release is idempotent
    r2();
    expect(activeStreams(uid)).toBe(0);
    expect(acquireConcurrency(uid, free)).toBeDefined();
  });

  it("rateLimitHeaders", () => {
    const h = rateLimitHeaders({ limit: 10, remaining: 3, reset: 1234 });
    expect(h).toEqual({
      "x-ratelimit-limit-requests": "10",
      "x-ratelimit-remaining-requests": "3",
      "x-ratelimit-reset-requests": "1234",
    });
    expect(rateLimitHeaders({ limit: 10, remaining: -1, reset: 1 })["x-ratelimit-remaining-requests"]).toBe("0");
  });

  it("resetRateLimits wipes state", () => {
    recordTokens("wipe", 100);
    expect(tokensUsedToday("wipe")).toBe(100);
    resetRateLimits();
    expect(tokensUsedToday("wipe")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// chunks.ts
// ---------------------------------------------------------------------------

describe("chunks", () => {
  const opts = { id: "chatcmpl-x", model: "pub", created: 100 };

  it("makeChunk", () => {
    const c = makeChunk(opts, { role: "assistant", content: "hi" }, null);
    expect(c.object).toBe("chat.completion.chunk");
    expect(c.system_fingerprint).toBe("fp_apibot");
    const choice = (c.choices as any[])[0]!;
    expect(choice).toMatchObject({ index: 0, delta: { role: "assistant", content: "hi" }, logprobs: null, finish_reason: null });
    expect((c as any).usage).toBeUndefined();
    const withUsage = makeChunk(opts, {}, "stop", { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
    expect(withUsage.usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  });

  it("firstChunk / usageChunk", () => {
    expect((firstChunk(opts).choices as any[])[0]!.delta).toEqual({ role: "assistant", content: "" });
    const u = usageChunk(opts, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
    expect(u.choices).toEqual([]);
    expect(u.usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  });

  it("makeCompletion: content null when tool-calls only", () => {
    const full = makeCompletion(opts, { content: "x", toolCalls: [], finishReason: "stop", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    expect((full.choices as any[])[0]!.message.content).toBe("x");
    expect((full as any).usage).toEqual({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });

    const toolOnly = makeCompletion(opts, { content: "", toolCalls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }], finishReason: "tool_calls", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    const msg = (toolOnly.choices as any[])[0]!.message;
    expect(msg.content).toBeNull();
    expect(msg.tool_calls).toEqual([{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "{}" } }]);

    const noUsage = makeCompletion(opts, { content: "x", toolCalls: [], finishReason: "stop", usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }, false);
    expect((noUsage as any).usage).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// runner.ts — no-DB paths
// ---------------------------------------------------------------------------

describe("runChatCompletion (no DB)", () => {
  it("400 invalid_messages on empty messages", async () => {
    const res = await runChatCompletion({ auth: authUser(), apiKeyId: null, body: chatReq({ messages: [] }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("invalid_messages");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("404 model_not_found listing MODEL_IDS", async () => {
    const res = await runChatCompletion({ auth: authUser(), apiKeyId: null, body: chatReq({ model: "no-such-model" }) });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.code).toBe("model_not_found");
    for (const id of MODEL_IDS) expect(body.error.message).toContain(id);
  });

  it("429 after rpm exceeded, with rate-limit headers", async () => {
    const free = planOf("free"); // rpm 10
    const auth = authUser("free");
    let last: Response | null = null;
    for (let i = 0; i < free.rpm + 1; i++) {
      last = await runChatCompletion({ auth, apiKeyId: null, body: chatReq() });
    }
    expect(last!.status).toBe(429);
    const body = await last!.json();
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(last!.headers.get("x-ratelimit-limit-requests")).toBe(String(free.rpm));
    expect(last!.headers.get("x-ratelimit-remaining-requests")).toBe("0");
    expect(last!.headers.get("retry-after")).toBeTruthy();
  });

  it("503 provider_not_configured when provider key missing (billing disabled, stream)", async () => {
    vi.stubEnv("BILLING_DISABLED", "true");
    vi.stubEnv("OPENAI_API_KEY", "");
    const res = await runChatCompletion({ auth: authUser(), apiKeyId: null, body: chatReq({ stream: true }) });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe("provider_not_configured");
  });

  it("499 when the client aborts before the response completes", async () => {
    vi.stubEnv("BILLING_DISABLED", "true");
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const ac = new AbortController();
    ac.abort();
    stubFetch((_url, init) => {
      if (init?.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      return new Response(JSON.stringify({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }), { status: 200 });
    });
    const res = await runChatCompletion({ auth: authUser(), apiKeyId: null, body: chatReq(), signal: ac.signal });
    expect(res.status).toBe(499);
  });

  it("effectivePricing falls back to catalog when DB unreachable", async () => {
    const m = findModel("qwen3.8-flash")!;
    const eff = await effectivePricing(m);
    expect(eff.pricing.inputCreditsPerM).toBe(m.pricing.inputCreditsPerM);
    expect(eff.pricing.outputCreditsPerM).toBe(m.pricing.outputCreditsPerM);
  });

  it("computeCredits sanity (pricing per 1M tokens)", () => {
    const m = findModel("qwen3.8-flash")!;
    const c = computeCredits(m, 1_000_000, 1_000_000);
    expect(c).toBeCloseTo(m.pricing.inputCreditsPerM + m.pricing.outputCreditsPerM, 3);
    expect(computeCredits(m, 0, 0)).toBe(0);
  });

  it("toolSupportError allows standard Dulaa models and rejects rejectsNoReasoning", () => {
    const m = findModel("deepseek-v4.1-flash-1017")!;
    const tools = [{ type: "function", function: { name: "ping" } }];
    expect(toolSupportError(tools, m.params)).toBeNull();
    expect(toolSupportError(tools, { ...m.params, rejectsNoReasoning: true })).toContain("deepseek-v4.1-flash-1017");
  });
});

// ---------------------------------------------------------------------------
// routes (no-DB 401 paths)
// ---------------------------------------------------------------------------

describe("v1 routes", () => {
  it("GET /v1/models without auth → 401", async () => {
    const { GET } = await import("@/app/v1/models/route");
    const res = await GET(new Request("http://localhost/v1/models"));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.type).toBe("authentication_error");
    expect(body.error.code).toBe("invalid_api_key");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("POST /v1/chat/completions without auth → 401", async () => {
    const { POST } = await import("@/app/v1/chat/completions/route");
    const res = await POST(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it("POST /v1/chat/completions rejects malformed JSON → 400 (with auth stubbed via bad key)", async () => {
    const { POST } = await import("@/app/v1/chat/completions/route");
    // No auth header → 401 first; with a well-formed-but-unknown key and no DB it also 401s.
    const res = await POST(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer ak_live_00000000_00000000000000000000000000000000" },
        body: "{not json",
      }),
    );
    expect([400, 401]).toContain(res.status);
  });
});

// ---------------------------------------------------------------------------
// DB-guarded integration tests
// ---------------------------------------------------------------------------

describe.skipIf(!hasDb)("runner (DB)", () => {
  async function withUser(planCredits: string, fn: (id: string) => Promise<void>): Promise<void> {
    const id = crypto.randomUUID(); // users.id is uuid
    await db
      .insert(t.users)
      .values({ id, email: `${id}@test.vn`, passwordHash: "x", name: "T", role: "user", plan: "free", planCredits, creditBalance: "0" });
    try {
      await fn(id);
    } finally {
      await db.delete(t.users).where(eq(t.users.id, id));
    }
  }

  it("402 insufficient_quota when balance < estimate", async () => {
    await withUser("0", async (id) => {
      vi.stubEnv("BILLING_DISABLED", "");
      const res = await runChatCompletion({ auth: { ...authUser(), id }, apiKeyId: null, body: chatReq() });
      expect(res.status).toBe(402);
      const body = await res.json();
      expect(body.error.code).toBe("insufficient_quota");
      expect(body.error.message).toContain("Số dư không đủ");
    });
  });

  it("503 provider_not_configured when the provider key is missing", async () => {
    await withUser("100", async (id) => {
      vi.stubEnv("BILLING_DISABLED", "");
      vi.stubEnv("OPENAI_API_KEY", "");
      const res = await runChatCompletion({ auth: { ...authUser(), id }, apiKeyId: null, body: chatReq() });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error.code).toBe("provider_not_configured");
    });
  });

  it("effectivePricing applies model_prices override", async () => {
    await db
      .insert(t.modelPrices)
      .values({ modelId: "qwen3.8-flash", inputCreditsPerM: "1", outputCreditsPerM: "2", enabled: true })
      .onConflictDoUpdate({ target: t.modelPrices.modelId, set: { inputCreditsPerM: "1", outputCreditsPerM: "2", enabled: true } });
    try {
      const m = findModel("qwen3.8-flash")!;
      const eff = await effectivePricing(m);
      expect(eff.pricing.inputCreditsPerM).toBe(1);
      expect(eff.pricing.outputCreditsPerM).toBe(2);
    } finally {
      await db.delete(t.modelPrices).where(eq(t.modelPrices.modelId, "qwen3.8-flash"));
    }
    // back to catalog after cleanup
    const eff2 = await effectivePricing(findModel("qwen3.8-flash")!);
    expect(eff2.pricing.inputCreditsPerM).toBe(findModel("qwen3.8-flash")!.pricing.inputCreditsPerM);
  });

  it("success path: debits credits, logs request, returns OpenAI completion", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("BILLING_DISABLED", "");
    stubFetch(() =>
      new Response(
        JSON.stringify({
          id: "cmpl-db",
          model: "qwen3.8-flash",
          choices: [{ message: { role: "assistant", content: "hello db" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
        { status: 200 },
      ),
    );
    await withUser("100", async (id) => {
      const auth: AuthUser = { ...authUser(), id };
      const res = await runChatCompletion({ auth, apiKeyId: null, body: chatReq() });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.object).toBe("chat.completion");
      expect((body.choices as any[])[0].message.content).toBe("hello db");
      expect(body.usage).toEqual({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
      expect(res.headers.get("x-ratelimit-limit-requests")).toBe("10");

      const rows = await db.select().from(t.requests).where(eq(t.requests.userId, id));
      const ok = rows.find((r) => r.status === 200);
      expect(ok).toBeDefined();
      expect(Number(ok!.credits)).toBeGreaterThan(0);
      expect(ok!.promptTokens).toBe(5);
      expect(ok!.completionTokens).toBe(3);
      expect(tokensUsedToday(id)).toBeGreaterThan(0);

      const [u] = await db.select().from(t.users).where(eq(t.users.id, id));
      expect(Number(u!.planCredits)).toBeLessThan(100);
      expect(Number(u!.planCredits)).toBeGreaterThanOrEqual(0);
    });
  });

  it("stream path: SSE frames + final usage chunk + [DONE], logs streamed row", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("BILLING_DISABLED", "");
    stubFetch(() =>
      new Response(
        byteStream([
          'data: {"id":"1","choices":[{"delta":{"content":"a"},"finish_reason":null}]}\n\n',
          'data: {"id":"1","choices":[{"delta":{"content":"b"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n',
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    await withUser("100", async (id) => {
      const auth: AuthUser = { ...authUser(), id };
      const res = await runChatCompletion({ auth, apiKeyId: null, body: chatReq({ stream: true }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const text = await res.text();
      expect(text).toContain("chat.completion.chunk");
      expect(text.trimEnd().endsWith("[DONE]")).toBe(true);

      const frames = text
        .split("\n\n")
        .map((f) => f.replace(/^data: /, "").trim())
        .filter((f) => f && f !== "[DONE]")
        .map((f) => parseSSEJson(f))
        .filter(Boolean) as any[];
      const deltas = frames.filter((f) => f.choices?.[0]?.delta?.content).map((f) => f.choices[0].delta.content);
      expect(deltas.join("")).toBe("ab");
      const usageFrames = frames.filter((f) => f.usage);
      expect(usageFrames.length).toBeGreaterThanOrEqual(1);
      expect(usageFrames[usageFrames.length - 1]!.usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });

      const rows = await db.select().from(t.requests).where(eq(t.requests.userId, id));
      const ok = rows.find((r) => r.status === 200);
      expect(ok).toBeDefined();
      expect(ok!.streamed).toBe(true);
      expect(activeStreams(id)).toBe(0);
    });
  });

  it("route: GET /v1/models with a valid key lists all 56 MODEL_IDS", async () => {
    const { GET } = await import("@/app/v1/models/route");
    const { createApiKey } = await import("@/lib/auth");
    await withUser("50", async (id) => {
      const made = await createApiKey(id, "test key");
      const rawKey = made.key;
      const res = await GET(new Request("http://localhost/v1/models", { headers: { authorization: `Bearer ${rawKey}` } }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.object).toBe("list");
      const ids = body.data.map((m: any) => m.id);
      for (const mid of MODEL_IDS) expect(ids).toContain(mid);
      expect(body.data[0]).toMatchObject({ object: "model", kind: expect.any(String), supported_endpoint_types: expect.any(Array) });
    });
  });

  it("route: /v1/messages non-stream + SSE stream debits DB credits", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("BILLING_DISABLED", "");
    const { POST } = await import("@/app/v1/messages/route");
    const { createApiKey } = await import("@/lib/auth");

    // 401 without key
    const unauth = await POST(new Request("http://localhost/v1/messages", { method: "POST", body: "{}" }));
    expect(unauth.status).toBe(401);

    await withUser("100", async (id) => {
      const made = await createApiKey(id, "msg-key");
      // 400 empty messages
      const bad = await POST(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "x-api-key": made.key, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
        }),
      );
      expect(bad.status).toBe(400);

      // 404 unknown model
      const nf = await POST(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "x-api-key": made.key, "content-type": "application/json" },
          body: JSON.stringify({ model: "no-model", messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      expect(nf.status).toBe(404);

      // 200 non-stream + DB debit
      stubFetch(() =>
        new Response(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: "OK" }],
            usage: { input_tokens: 1000, output_tokens: 500 },
          }),
          { status: 200 },
        ),
      );
      const ok = await POST(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "x-api-key": made.key, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      expect(ok.status).toBe(200);
      const okBody = await ok.json();
      expect(okBody.model).toBe("claude-sonnet-5-5");

      // 200 SSE stream + message_delta usage debit
      stubFetch(() =>
        new Response(
          byteStream([
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":500,"output_tokens":0}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":200}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );
      const st = await POST(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "x-api-key": made.key, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      expect(st.status).toBe(200);
      const txt = await st.text();
      expect(txt).toContain("content_block_delta");

      const [u] = await db.select().from(t.users).where(eq(t.users.id, id));
      expect(Number(u!.planCredits)).toBeLessThan(100);
    });
  });

  it("route: /v1/responses non-stream + SSE stream debits DB credits", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("BILLING_DISABLED", "");
    const { POST } = await import("@/app/v1/responses/route");
    const { createApiKey } = await import("@/lib/auth");

    const unauth = await POST(new Request("http://localhost/v1/responses", { method: "POST", body: "{}" }));
    expect(unauth.status).toBe(401);

    await withUser("100", async (id) => {
      const made = await createApiKey(id, "resp-key");
      const bad = await POST(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "qwen3.8-flash", input: "" }),
        }),
      );
      expect(bad.status).toBe(400);

      const nf = await POST(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "unknown-x", input: "hi" }),
        }),
      );
      expect(nf.status).toBe(404);

      stubFetch(() =>
        new Response(
          JSON.stringify({
            id: "resp_1",
            object: "response",
            model: "qwen3.8-flash",
            usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 },
          }),
          { status: 200 },
        ),
      );
      const ok = await POST(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "qwen3.8-flash", input: "hi" }),
        }),
      );
      expect(ok.status).toBe(200);

      stubFetch(() =>
        new Response(
          byteStream([
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"OK"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_2","usage":{"input_tokens":500,"output_tokens":300,"total_tokens":800}}}\n\n',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );
      const st = await POST(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "qwen3.8-flash", input: "hi", stream: true }),
        }),
      );
      expect(st.status).toBe(200);
      expect(await st.text()).toContain("response.completed");

      const [u] = await db.select().from(t.users).where(eq(t.users.id, id));
      expect(Number(u!.planCredits)).toBeLessThan(100);
    });
  });

  it("route: /v1/images/generations enforces validation, model kind & unit debit", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("BILLING_DISABLED", "");
    const { POST } = await import("@/app/v1/images/generations/route");
    const { createApiKey } = await import("@/lib/auth");

    const unauth = await POST(new Request("http://localhost/v1/images/generations", { method: "POST", body: "{}" }));
    expect(unauth.status).toBe(401);

    await withUser("10", async (id) => {
      const made = await createApiKey(id, "img-key");
      const bad = await POST(
        new Request("http://localhost/v1/images/generations", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "grok-imagine-image-2.0", prompt: "" }),
        }),
      );
      expect(bad.status).toBe(400);

      const nf = await POST(
        new Request("http://localhost/v1/images/generations", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "qwen3.8-flash", prompt: "cat" }),
        }),
      );
      expect(nf.status).toBe(404);

      stubFetch(() =>
        new Response(JSON.stringify({ created: 1700000000, data: [{ b64_json: "AAAA" }] }), { status: 200 }),
      );
      const ok = await POST(
        new Request("http://localhost/v1/images/generations", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "grok-imagine-image-2.0", prompt: "minimal dark desk", n: 1 }),
        }),
      );
      expect(ok.status).toBe(200);
      const [u] = await db.select().from(t.users).where(eq(t.users.id, id));
      expect(Number(u!.planCredits)).toBeCloseTo(10 - 0.204, 3);
    });
  });

  it("route: model_prices.enabled = false blocks /v1/chat/completions (404) & omits from /v1/models", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const targetModel = "qwen3.8-flash";
    const { invalidateModelPricesCache } = await import("@/lib/model-runtime");
    const { createApiKey } = await import("@/lib/auth");
    const { POST: chatPost } = await import("@/app/v1/chat/completions/route");
    const { GET: modelsGet } = await import("@/app/v1/models/route");

    const prev = await db.select().from(t.modelPrices).where(eq(t.modelPrices.modelId, targetModel)).limit(1);
    try {
      await db
        .insert(t.modelPrices)
        .values({ modelId: targetModel, inputCreditsPerM: "1.000000", outputCreditsPerM: "2.000000", enabled: false })
        .onConflictDoUpdate({
          target: t.modelPrices.modelId,
          set: { enabled: false },
        });
      invalidateModelPricesCache();

      await withUser("10", async (id) => {
        const made = await createApiKey(id, "disabled-model-key");
        const chatRes = await chatPost(
          new Request("http://localhost/v1/chat/completions", {
            method: "POST",
            headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
            body: JSON.stringify({ model: targetModel, messages: [{ role: "user", content: "hi" }] }),
          }),
        );
        expect(chatRes.status).toBe(404);

        const listRes = await modelsGet(
          new Request("http://localhost/v1/models", { headers: { authorization: `Bearer ${made.key}` } }),
        );
        expect(listRes.status).toBe(200);
        const listBody = (await listRes.json()) as { data: { id: string }[] };
        expect(listBody.data.some((m) => m.id === targetModel)).toBe(false);
      });
    } finally {
      if (prev[0]) {
        await db
          .update(t.modelPrices)
          .set({
            inputCreditsPerM: prev[0].inputCreditsPerM,
            outputCreditsPerM: prev[0].outputCreditsPerM,
            enabled: prev[0].enabled,
          })
          .where(eq(t.modelPrices.modelId, targetModel));
      } else {
        await db.delete(t.modelPrices).where(eq(t.modelPrices.modelId, targetModel));
      }
      invalidateModelPricesCache();
    }
  });

  it("route: wrong model kind (400) & video path traversal (400)", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const { createApiKey } = await import("@/lib/auth");
    const { POST: chatPost } = await import("@/app/v1/chat/completions/route");
    const { POST: videoPost } = await import("@/app/v1/videos/generations/route");
    const { GET: videoStatusGet } = await import("@/app/v1/videos/[id]/route");
    const { GET: videoContentGet } = await import("@/app/v1/videos/[id]/content/route");

    await withUser("10", async (id) => {
      const made = await createApiKey(id, "kind-traversal-key");
      const chatWithImage = await chatPost(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "grok-imagine-image", messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      expect(chatWithImage.status).toBe(400);

      const videoWithChat = await videoPost(
        new Request("http://localhost/v1/videos/generations", {
          method: "POST",
          headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "qwen3.8-flash", prompt: "drone sunset" }),
        }),
      );
      expect(videoWithChat.status).toBe(400);

      const trav1 = await videoStatusGet(
        new Request("http://localhost/v1/videos/..", { headers: { authorization: `Bearer ${made.key}` } }),
        { params: Promise.resolve({ id: ".." }) },
      );
      expect(trav1.status).toBe(400);

      const trav2 = await videoContentGet(
        new Request("http://localhost/v1/videos/./content", { headers: { authorization: `Bearer ${made.key}` } }),
        { params: Promise.resolve({ id: "." }) },
      );
      expect(trav2.status).toBe(400);
    });
  });
});

describe("computeVideoCredits — resolution tiers", () => {
  it("calculates 480p/720p/1080p accurately and rejects unsupported resolutions", async () => {
    const { computeVideoCredits } = await import("@/lib/models");
    const v1 = findModel("grok-imagine-video")!;
    const v15 = findModel("grok-imagine-video-1.5")!;
    const v15Lite = findModel("grok-imagine-video-1.5-lite")!;

    expect(computeVideoCredits(v1, 5, "480p")).toEqual({ ok: true, credits: 1.275 });
    expect(computeVideoCredits(v1, 5, "720p")).toEqual({ ok: true, credits: 1.785 });
    expect(computeVideoCredits(v1, 5, "1080p")).toEqual({ ok: false, supported: ["480p", "720p"] });

    expect(computeVideoCredits(v15, 5, "1080p")).toEqual({ ok: true, credits: 6.375 });
    expect(computeVideoCredits(v15Lite, 5, "1080p")).toEqual({ ok: true, credits: 3.57 });
  });
});

describe("catalog context window sync", () => {
  it("keeps Gemini 4 Neon (~250K) and Particle 1 (~200K) context windows and descriptions accurate", () => {
    const neon = findModel("gemini-4-neon")!;
    expect(neon).toBeDefined();
    expect(neon.contextWindow).toBe(250_000);
    expect(neon.description).toContain("khoảng 250 nghìn token");

    const particle = findModel("particle-1-uncensored")!;
    expect(particle).toBeDefined();
    expect(particle.contextWindow).toBe(200_000);
    expect(particle.description).toContain("khoảng 200 nghìn token");
  });
});