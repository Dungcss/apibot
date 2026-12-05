"use client";

import { useRef, useState } from "react";
import { Check, Copy, Terminal } from "lucide-react";
import { copyText } from "@/lib/ui";

type TabId = "opencode" | "chat" | "responses" | "messages" | "sdk";

type TabSpec = {
  id: TabId;
  label: string;
  filename: string;
  code: (baseUrl: string) => string;
};

const TABS: TabSpec[] = [
  {
    id: "opencode",
    label: "OpenCode CLI",
    filename: "~/.config/opencode/opencode.json",
    code: (baseUrl) => `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "apibot": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "APIBot",
      "options": {
        "baseURL": "${baseUrl}/v1",
        "apiKey": "{env:APIBOT_API_KEY}"
      },
      "models": {
        "claude-sonnet-5-5": { "name": "Claude Sonnet 5.5" },
        "claude-fable-5-2": { "name": "Claude Fable 5.2" },
        "gemini-4-carbon": { "name": "Gemini 4 Carbon" },
        "grok-4.7": { "name": "Grok 4.7" },
        "glm-5.4": { "name": "GLM-5.4" },
        "deepseek-v4.1-flash-1017": { "name": "DeepSeek V4.1 Flash" },
        "qwen4-max": { "name": "Qwen4 Max" },
        "qwen3.8-flash": { "name": "Qwen 3.8 Flash" }
      }
    }
  },
  "model": "apibot/claude-sonnet-5-5"
}`,
  },
  {
    id: "chat",
    label: "Chat Completions",
    filename: "POST /v1/chat/completions",
    code: (baseUrl) => `curl ${baseUrl}/v1/chat/completions \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "deepseek-v4.1-flash-1017",
    "messages": [
      { "role": "user", "content": "Viết hàm kiểm tra số nguyên tố bằng TypeScript" }
    ],
    "stream": true
  }'`,
  },
  {
    id: "responses",
    label: "Responses API",
    filename: "POST /v1/responses",
    code: (baseUrl) => `curl ${baseUrl}/v1/responses \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "qwen3.8-flash",
    "input": "Giải thích kiến trúc API gateway trong 3 gạch đầu dòng.",
    "stream": true
  }'`,
  },
  {
    id: "messages",
    label: "Anthropic Messages",
    filename: "POST /v1/messages · Claude Code",
    code: (baseUrl) => `# 1. Dùng với Claude Code CLI (KHÔNG thêm /v1):
export ANTHROPIC_BASE_URL="${baseUrl}"
export ANTHROPIC_API_KEY="$APIBOT_API_KEY"

# 2. Hoặc gọi bằng Python Anthropic SDK:
# pip install anthropic
import os
from anthropic import Anthropic

client = Anthropic(
    base_url="${baseUrl}",
    api_key=os.environ["APIBOT_API_KEY"],
)

msg = client.messages.create(
    model="claude-sonnet-5-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Xin chào từ APIBot"}],
)
print(msg.content[0].text)`,
  },
  {
    id: "sdk",
    label: "Python / Node SDK",
    filename: "main.py · index.ts",
    code: (baseUrl) => `# Python (pip install openai)
import os
from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}/v1",
    api_key=os.environ["APIBOT_API_KEY"],
)

res = client.chat.completions.create(
    model="glm-5.4",
    messages=[{"role": "user", "content": "Phân tích độ phức tạp thuật toán quicksort."}],
)
print(res.choices[0].message.content)

# --- Node.js / TypeScript (npm i openai) ---
# const client = new OpenAI({
#   baseURL: "${baseUrl}/v1",
#   apiKey: process.env.APIBOT_API_KEY,
# });`,
  },
];

export function QuickstartTabs({ baseUrl }: { baseUrl: string }) {
  const [active, setActive] = useState<TabId>("opencode");
  const [copied, setCopied] = useState(false);
  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    opencode: null,
    chat: null,
    responses: null,
    messages: null,
    sdk: null,
  });

  const current = TABS.find((t) => t.id === active) ?? TABS[0]!;
  const snippet = current.code(baseUrl);

  async function handleCopy() {
    if (await copyText(snippet)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (index + 1) % TABS.length;
    else if (e.key === "ArrowLeft") nextIdx = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = TABS.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const targetTab = TABS[nextIdx]!;
    setActive(targetTab.id);
    setCopied(false);
    tabRefs.current[targetTab.id]?.focus();
  }

  return (
    <div className="overflow-hidden rounded-[6px] border border-[#2e2e2e] bg-[#161616]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2e2e2e] bg-[#1a1a1a] px-3 py-2">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Ví dụ tích hợp nhanh">
          {TABS.map((t, index) => {
            const selected = t.id === active;
            return (
              <button
                key={t.id}
                ref={(el) => {
                  tabRefs.current[t.id] = el;
                }}
                id={`quickstart-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="quickstart-tabpanel"
                tabIndex={selected ? 0 : -1}
                onKeyDown={(e) => handleKeyDown(e, index)}
                onClick={() => {
                  setActive(t.id);
                  setCopied(false);
                }}
                className={`rounded-[4px] px-2.5 py-1 font-mono text-xs transition-colors ${
                  selected
                    ? "bg-[#fafafa] font-medium text-[#0c0c0c]"
                    : "text-[#8f8f8f] hover:bg-[#242424] hover:text-[#fafafa]"
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden items-center gap-1.5 font-mono text-[11px] text-[#878787] sm:inline-flex">
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            {current.filename}
          </span>
          <button
            id="quickstart-copy-btn"
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#2e2e2e] bg-[#161616] px-2.5 py-1 font-mono text-xs text-[#dbdbdb] transition-colors hover:border-[#4b4b4b] hover:bg-[#242424]"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-[#8fbb9a]" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            {copied ? "Đã chép" : "Sao chép"}
          </button>
        </div>
      </div>

      <pre
        id="quickstart-tabpanel"
        role="tabpanel"
        aria-labelledby={`quickstart-tab-${active}`}
        tabIndex={0}
        className="overflow-x-auto bg-[#0c0c0c] p-4 font-mono text-xs leading-relaxed text-[#dbdbdb]"
      >
        <code>{snippet}</code>
      </pre>
    </div>
  );
}
