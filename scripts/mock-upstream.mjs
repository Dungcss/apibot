#!/usr/bin/env node
/**
 * mock-upstream.mjs — Mock OpenAI-compatible upstream for the APIBot demo.
 *
 * Zero dependencies (node:http only). Lets the gateway demo run end-to-end
 * (auth → rate limit → meter → SSE/JSON → ledger → request log) while
 * OPENAI_API_KEY is empty. Point the app at it with:
 *
 *   OPENAI_BASE_URL=http://127.0.0.1:8787/v1 OPENAI_API_KEY=sk-demo npm run dev
 *
 * Endpoints:
 *   GET  /v1/models            → OpenAI-style model list
 *   POST /v1/chat/completions  → echo-style completion (stream + non-stream)
 */
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT || 8787);
const HOST = process.env.MOCK_HOST || "127.0.0.1";
const LATENCY_MS = Number(process.env.MOCK_LATENCY_MS || 120);

const MODEL_IDS = [
  "deepseek-v4.1-flash-1017",
  "glm-5.3",
  "qwen3.8-flash",
  "qwen4-35b-a3b-uncensored",
  "qwen4-max",
  "subq-savant-1.4",
];

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? "").length / 3.2));
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && (p.type === "text" || p.type == null) && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  return "";
}

function lastUserText(messages) {
  for (let i = (messages?.length ?? 1) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "user") return textOf(m.content);
  }
  return "";
}

function replyFor(model, promptText) {
  const words = promptText.trim().split(/\s+/).filter(Boolean).length;
  return (
    `Xin chào từ APIBot mock upstream (model "${model}"). ` +
    `Bạn vừa gửi ${words} từ qua pipeline gateway thật: ` +
    `xác thực API key → giới hạn tốc độ (rpm/tpd) → gọi upstream → trừ credits (plan trước, rồi số dư) → ghi usage_ledger + requests. ` +
    `Muốn dùng provider thật: điền OPENAI_BASE_URL=https://api.dulaa.vn/v1 và OPENAI_API_KEY vào .env rồi khởi động lại.`
  );
}

function newId() {
  return `chatcmpl-mock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function completionBody(model, promptText) {
  const text = replyFor(model, promptText);
  const pt = estimateTokens(promptText);
  const ct = estimateTokens(text);
  return {
    id: newId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop", logprobs: null }],
    usage: { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct },
  };
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function openaiError(message, type = "invalid_request_error", code = null) {
  return { error: { message, type, code, param: null } };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "authorization,content-type,x-api-key",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
    const created = Math.floor(Date.now() / 1000);
    sendJson(res, 200, {
      object: "list",
      data: MODEL_IDS.map((id) => ({ id, object: "model", created, owned_by: "mock-upstream" })),
    });
    return;
  }

  if (req.method === "GET" && (path === "/healthz" || path === "/")) {
    sendJson(res, 200, { ok: true, service: "apibot-mock-upstream" });
    return;
  }

  if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      sendJson(res, 400, openaiError("Invalid JSON body"));
      return;
    }
    const model = typeof body.model === "string" && body.model ? body.model : "deepseek-v4.1-flash-1017";
    if (!Array.isArray(body.messages)) {
      sendJson(res, 400, openaiError("messages must be an array"));
      return;
    }
    const promptText = lastUserText(body.messages);
    if (LATENCY_MS > 0) await new Promise((r) => setTimeout(r, LATENCY_MS));

    if (body.stream) {
      const text = replyFor(model, promptText);
      const pt = estimateTokens(promptText);
      const ct = estimateTokens(text);
      const id = newId();
      const created = Math.floor(Date.now() / 1000);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      });
      // Split into small deltas so SSE streaming is visible.
      const pieces = text.match(/.{1,24}/gs) || [text];
      const chunk = (delta, finish = null, usage = undefined) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          system_fingerprint: "fp_mock",
          choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
          usage,
        })}\n\n`;
      try {
        res.write(chunk({ role: "assistant", content: "" }));
        for (const p of pieces) {
          res.write(chunk({ content: p }));
          await new Promise((r) => setImmediate(r));
        }
        res.write(
          chunk(
            {},
            "stop",
            { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct },
          ),
        );
        res.write("data: [DONE]\n\n");
      } catch {
        /* client aborted */
      }
      res.end();
      return;
    }

    sendJson(res, 200, completionBody(model, promptText));
    return;
  }

  sendJson(res, 404, openaiError(`Unknown path ${path}`, "invalid_request_error", "path_not_found"));
});

server.on("error", (err) => {
  console.error(`mock-upstream error: ${err?.message ?? err}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-upstream] listening on http://${HOST}:${PORT}/v1 (latency ${LATENCY_MS}ms)`);
});