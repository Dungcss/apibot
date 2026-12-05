import { headers } from "next/headers";
import Link from "next/link";
import type { Metadata } from "next";
import { getSessionUser } from "@/lib/auth";
import { resolvePublicModels } from "@/lib/model-runtime";
import { CREDIT_VND, PLAN_LIST } from "@/lib/plans";
import { formatCredits, formatNumber, formatVnd } from "@/lib/format";
import { SiteHeader } from "@/components/SiteHeader";
import { QuickstartTabs } from "@/components/QuickstartTabs";
import { ModelCatalogTable } from "@/components/ModelCatalogTable";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Tài liệu API — APIBot",
  description:
    "Hướng dẫn tích hợp đầy đủ /v1/chat/completions, /v1/messages (Anthropic), /v1/responses, /v1/images, /v1/videos, /v1/audio và toàn bộ 56 mô hình từ Dulaa API.",
};

const ENDPOINTS: [string, string, string][] = [
  ["GET /v1/models", "Liệt kê toàn bộ mô hình đang mở bán kèm nhóm và endpoint hỗ trợ", "Bearer / x-api-key"],
  ["POST /v1/chat/completions", "Hội thoại OpenAI Chat Completions, tool calling, JSON mode, SSE stream", "Bearer / x-api-key"],
  ["POST /v1/responses", "OpenAI Responses API (input văn bản/mảng, previous_response_id, SSE stream)", "Bearer / x-api-key"],
  ["POST /v1/messages", "Anthropic Messages API (SDK Anthropic & Claude Code CLI, thinking, SSE stream)", "x-api-key / Bearer"],
  ["POST /v1/images/generations", "Tạo ảnh với grok-imagine-image, grok-imagine-image-2.0", "Bearer / x-api-key"],
  ["POST /v1/images/edits", "Chỉnh sửa / biến thể ảnh (hỗ trợ multipart/form-data tối đa 25 MB)", "Bearer / x-api-key"],
  ["POST /v1/videos/generations", "Tạo video AI (grok-imagine-video 480p/720p; 1.5 & 1.5-lite tới 1080p)", "Bearer / x-api-key"],
  ["GET /v1/videos/{id}", "Kiểm tra trạng thái render và tải file video tại /v1/videos/{id}/content", "Bearer / x-api-key"],
  ["POST /v1/audio/speech", "Đọc văn bản thành giọng nói (ElevenLabs, MiniMax, CapCut TTS, Grok TTS)", "Bearer / x-api-key"],
  ["POST /v1/audio/transcriptions", "Chuyển giọng nói thành văn bản / SRT (Groq Whisper, Grok STT, Scribe v2)", "Bearer / x-api-key"],
  ["GET /v1/audio/voices", "Danh sách giọng đọc (0 credits; hỗ trợ ?language=vi, ?page=, ?page_size=)", "Bearer / x-api-key"],
];

const ERRORS: [string, string, string, string][] = [
  [
    "400",
    "invalid_request_error",
    "invalid_messages / invalid_input / unsupported_model_kind / invalid_resolution",
    "Thiếu tham số, JSON sai cú pháp, độ phân giải không hỗ trợ hoặc gọi sai nhóm model",
  ],
  ["401", "authentication_error", "invalid_api_key", "Thiếu API key, key sai định dạng ak_live_..., đã bị thu hồi hoặc tài khoản bị khóa"],
  ["402", "insufficient_quota", "insufficient_quota", "Số dư credits không đủ — nạp thêm tại Ví & Nạp credits"],
  [
    "404",
    "invalid_request_error / not_found_error",
    "model_not_found",
    "Mã model không tồn tại hoặc đang bị tắt trong bảng giá runtime (Anthropic trả not_found_error)",
  ],
  ["413", "invalid_request_error", "body_too_large", "Payload vượt giới hạn tối đa 8 MB (JSON) hoặc 25 MB (multipart media)"],
  [
    "429",
    "rate_limit_error",
    "rate_limit_exceeded / token_budget_exceeded / concurrency_limit",
    "Vượt giới hạn req/phút, token/ngày hoặc luồng đồng thời — đọc Retry-After",
  ],
  ["499", "client_closed_request", "client_closed_request", "Client ngắt kết nối giữa chừng (hệ thống đối soát phần token đã phát)"],
  ["502", "upstream_error", "upstream_unreachable / upstream_stream_error", "Lỗi tạm thời hoặc ngắt luồng từ upstream api.dulaa.vn"],
  ["503", "api_error", "provider_not_configured", "Chưa cấu hình API key upstream phía server"],
  ["504", "api_error", "upstream_timeout", "Upstream không phản hồi kịp trong thời gian chờ cấu hình (mặc định 120s)"],
];

const TOC: [string, string][] = [
  ["#auth", "1. Base URL & Xác thực"],
  ["#quickstart", "2. Tích hợp nhanh"],
  ["#endpoints", "3. Danh sách Endpoint"],
  ["#models-api", "4. GET /v1/models"],
  ["#chat-api", "5. Chat Completions"],
  ["#responses-api", "6. Responses API"],
  ["#messages-api", "7. Anthropic Messages"],
  ["#media-api", "8. Ảnh, Video & Audio"],
  ["#errors", "9. Định dạng lỗi"],
  ["#ratelimits", "10. Giới hạn theo gói"],
  ["#billing", "11. 56 Mô hình & Credits"],
];

export default async function DocsPage() {
  const [user, models, h] = await Promise.all([getSessionUser(), resolvePublicModels(), headers()]);
  const host = h.get("host") ?? "localhost:3000";
  const fwdProto = h.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = fwdProto ?? (host.includes("localhost") || host.startsWith("127.") ? "http" : "https");
  const base = `${proto}://${host}`;

  return (
    <div className="min-h-dvh bg-[#0c0c0c] text-[#fafafa]">
      <SiteHeader user={user} />

      <div className="oc-rail">
        <div className="grid lg:grid-cols-[240px_1fr]">
          {/* Sticky left TOC */}
          <aside className="hidden border-r border-[#2e2e2e] p-6 lg:block">
            <div className="sticky top-24 max-h-[calc(100dvh-6rem)] space-y-2 overflow-y-auto pr-1">
              <p className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#878787]">Mục lục</p>
              <nav aria-label="Mục lục tài liệu" className="flex flex-col gap-1">
                {TOC.map(([href, label]) => (
                  <a
                    key={href}
                    href={href}
                    className="rounded-[4px] px-2 py-1.5 text-xs text-[#aeaeae] transition-colors hover:bg-[#1a1a1a] hover:text-[#fafafa]"
                  >
                    {label}
                  </a>
                ))}
              </nav>
            </div>
          </aside>

          {/* Main documentation column */}
          <main id="main-content" className="min-w-0 divide-y divide-[#2e2e2e]">
            <header className="px-4 py-10 sm:px-8">
              <p className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">API Reference</p>
              <h1 className="mt-2 text-3xl font-semibold tracking-[-0.02em] text-[#fafafa]">Tài liệu tích hợp APIBot</h1>
              <p className="mt-3 max-w-2xl text-sm leading-relaxed text-[#aeaeae]">
                Gateway hợp nhất hỗ trợ đồng thời <strong>OpenAI Chat Completions</strong>,{" "}
                <strong>OpenAI Responses API</strong>, <strong>Anthropic Messages API</strong> cùng tạo{" "}
                <strong>Ảnh / Video / Giọng nói</strong> trên toàn bộ{" "}
                <strong className="text-[#fafafa]">{formatNumber(models.length)} mô hình</strong> từ{" "}
                <code className="inline-code">api.dulaa.vn</code>.
              </p>
              <div className="mt-5 flex flex-wrap gap-2">
                <Link href={user ? "/dashboard/keys" : "/register"} className="btn btn-primary btn-sm">
                  {user ? "Quản lý API Keys" : "Tạo tài khoản nhận 50 credits"}
                </Link>
                <Link href="#billing" className="btn btn-secondary btn-sm">
                  Xem toàn bộ {formatNumber(models.length)} mô hình
                </Link>
              </div>

              {/* Mobile quick-jump navigation */}
              <nav aria-label="Điều hướng nhanh tài liệu" className="mt-6 flex flex-wrap gap-1.5 lg:hidden">
                {TOC.map(([href, label]) => (
                  <a
                    key={href}
                    href={href}
                    className="rounded-[4px] border border-[#2e2e2e] bg-[#161616] px-2.5 py-1 font-mono text-[11px] text-[#aeaeae] hover:border-[#4b4b4b] hover:text-[#fafafa]"
                  >
                    {label}
                  </a>
                ))}
              </nav>
            </header>

            <section id="auth" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">1. Base URL &amp; Xác thực</h2>
              <p className="text-sm leading-relaxed text-[#aeaeae]">
                Tạo API key dạng <code className="inline-code">ak_live_...</code> tại{" "}
                <Link href="/dashboard/keys" className="link">
                  Console → API Keys
                </Link>
                . Tuỳ theo SDK sử dụng, chọn đúng Base URL bên dưới (mọi ví dụ dùng biến môi trường thống nhất{" "}
                <code className="inline-code">APIBOT_API_KEY</code>):
              </p>

              <div role="region" aria-label="Bảng Base URL theo SDK" tabIndex={0} className="card overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <caption className="sr-only">Base URL và header xác thực theo từng SDK</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="th">SDK / Công cụ</th>
                      <th scope="col" className="th">Base URL cần điền</th>
                      <th scope="col" className="th">Header xác thực</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="td font-medium text-[#fafafa]">OpenAI SDK / OpenCode CLI / cURL</td>
                      <td className="td">
                        <code className="inline-code">{base}/v1</code>
                      </td>
                      <td className="td">
                        <code className="inline-code">Authorization: Bearer $APIBOT_API_KEY</code>
                      </td>
                    </tr>
                    <tr>
                      <td className="td font-medium text-[#fafafa]">Anthropic SDK / Claude Code CLI</td>
                      <td className="td">
                        <code className="inline-code">{base}</code>{" "}
                        <span className="text-xs text-[#8f8f8f]">(không thêm /v1, SDK tự nối /v1/messages)</span>
                      </td>
                      <td className="td">
                        <code className="inline-code">x-api-key: $APIBOT_API_KEY</code>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <pre className="code-block">{`export APIBOT_BASE_URL="${base}/v1"
export ANTHROPIC_BASE_URL="${base}"
export APIBOT_API_KEY="ak_live_..."`}</pre>
            </section>

            <section id="quickstart" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">2. Tích hợp nhanh (OpenCode, Claude Code &amp; SDK)</h2>
              <p className="text-sm leading-relaxed text-[#aeaeae]">
                Chọn tab tương ứng với môi trường của bạn để sao chép cấu hình hoặc đoạn mã chạy ngay:
              </p>
              <QuickstartTabs baseUrl={base} />
            </section>

            <section id="endpoints" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">3. Danh sách Endpoint được hỗ trợ</h2>
              <div role="region" aria-label="Danh sách endpoint" tabIndex={0} className="card overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <caption className="sr-only">Danh sách endpoint API và phương thức xác thực</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="th">Endpoint</th>
                      <th scope="col" className="th">Chức năng</th>
                      <th scope="col" className="th">Xác thực</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ENDPOINTS.map(([ep, desc, auth]) => (
                      <tr key={ep}>
                        <td className="td whitespace-nowrap">
                          <code className="inline-code">{ep}</code>
                        </td>
                        <td className="td text-[#aeaeae]">{desc}</td>
                        <td className="td whitespace-nowrap font-mono text-xs text-[#8f8f8f]">{auth}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section id="models-api" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">4. GET /v1/models</h2>
              <p className="text-sm text-[#aeaeae]">
                Trả về toàn bộ {formatNumber(models.length)} model đang bật kèm <code className="inline-code">kind</code>{" "}
                (<code className="inline-code">chat | image | video | audio</code>) và danh sách{" "}
                <code className="inline-code">supported_endpoint_types</code>. Tự động ẩn model admin tắt trong bảng giá runtime.
              </p>
              <pre className="code-block">{`curl ${base}/v1/models \\
  -H "Authorization: Bearer $APIBOT_API_KEY"`}</pre>
              <pre className="code-block">{`{
  "object": "list",
  "data": [
    {
      "id": "claude-sonnet-5-5",
      "object": "model",
      "created": 1796400000,
      "owned_by": "anthropic",
      "kind": "chat",
      "supported_endpoint_types": ["/v1/chat/completions", "/v1/messages", "/v1/responses"]
    },
    {
      "id": "deepseek-v4.1-flash-1017",
      "object": "model",
      "created": 1796400000,
      "owned_by": "deepseek",
      "kind": "chat",
      "supported_endpoint_types": ["/v1/chat/completions", "/v1/messages", "/v1/responses"]
    },
    {
      "id": "grok-imagine-image-2.0",
      "object": "model",
      "created": 1796400000,
      "owned_by": "xai",
      "kind": "image",
      "supported_endpoint_types": ["/v1/images/generations", "/v1/images/edits"]
    }
  ]
}`}</pre>
            </section>

            <section id="chat-api" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">5. POST /v1/chat/completions</h2>
              <p className="text-sm leading-relaxed text-[#aeaeae]">
                Hỗ trợ đầy đủ <code className="inline-code">model</code>, <code className="inline-code">messages[]</code>,{" "}
                <code className="inline-code">temperature</code>, <code className="inline-code">top_p</code>,{" "}
                <code className="inline-code">max_tokens</code>, <code className="inline-code">stream</code>,{" "}
                <code className="inline-code">tools</code> và <code className="inline-code">response_format</code> cho toàn bộ{" "}
                {formatNumber(models.filter((m) => m.kind === "chat").length)} mô hình hội thoại.
              </p>

              <h3 className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Không stream</h3>
              <pre className="code-block">{`curl ${base}/v1/chat/completions \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "deepseek-v4.1-flash-1017",
    "messages": [
      { "role": "system", "content": "Bạn là trợ lý kỹ thuật tiếng Việt." },
      { "role": "user", "content": "Giải thích credit billing trong 2 câu." }
    ],
    "temperature": 0.7
  }'`}</pre>

              <h3 className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Streaming (SSE)</h3>
              <pre className="code-block">{`curl -N ${base}/v1/chat/completions \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "qwen3.8-flash",
    "messages": [{ "role": "user", "content": "Viết haiku về terminal tối giản" }],
    "stream": true
  }'`}</pre>
            </section>

            <section id="responses-api" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">6. POST /v1/responses</h2>
              <p className="text-sm leading-relaxed text-[#aeaeae]">
                Hỗ trợ chuẩn OpenAI Responses API mới (<code className="inline-code">input</code> dạng chuỗi hoặc mảng tin nhắn,{" "}
                <code className="inline-code">instructions</code>, <code className="inline-code">previous_response_id</code>,{" "}
                <code className="inline-code">max_output_tokens</code>, <code className="inline-code">reasoning</code> và{" "}
                <code className="inline-code">stream: true</code>).
              </p>
              <pre className="code-block">{`curl ${base}/v1/responses \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "gemini-4-carbon",
    "instructions": "Trả lời ngắn gọn bằng tiếng Việt.",
    "input": "Nêu 3 lợi ích của OpenAI Responses API."
  }'`}</pre>
              <pre className="code-block">{`# Node.js / Python OpenAI SDK (client.responses.create)
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${base}/v1",
  apiKey: process.env.APIBOT_API_KEY,
});

const resp = await client.responses.create({
  model: "grok-4.7",
  input: "Đánh giá độ an toàn của JWT cookie HttpOnly.",
});
console.log(resp.output_text);`}</pre>
            </section>

            <section id="messages-api" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">7. POST /v1/messages (Anthropic Messages API)</h2>
              <p className="text-sm leading-relaxed text-[#aeaeae]">
                Tương thích nguyên bản SDK <code className="inline-code">@anthropic-ai/sdk</code>,{" "}
                <code className="inline-code">anthropic</code> Python và <strong>Claude Code CLI</strong>. Hỗ trợ{" "}
                <code className="inline-code">system</code>, <code className="inline-code">tools</code>, khối{" "}
                <code className="inline-code">thinking</code>, cache token và SSE events (<code className="inline-code">message_start</code>,{" "}
                <code className="inline-code">content_block_delta</code>, <code className="inline-code">message_delta</code>).
              </p>
              <pre className="code-block">{`curl ${base}/v1/messages \\
  -H "x-api-key: $APIBOT_API_KEY" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "claude-sonnet-5-5",
    "max_tokens": 512,
    "messages": [
      { "role": "user", "content": "Viết unit test cho hàm debounce TypeScript." }
    ]
  }'`}</pre>
            </section>

            <section id="media-api" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">8. Tạo Ảnh, Video &amp; Xử lý Giọng nói</h2>
              <p className="text-sm leading-relaxed text-[#aeaeae]">
                Tất cả các mô hình media đều dùng chung một API key <code className="inline-code">APIBOT_API_KEY</code> và trừ credits theo đúng đơn vị của model:
              </p>

              <h3 className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Tạo &amp; sửa ảnh (/v1/images)</h3>
              <p className="text-xs leading-relaxed text-[#aeaeae]">
                Tham số hỗ trợ cho <code className="inline-code">/v1/images/generations</code>:{" "}
                <code className="inline-code">n</code> từ <code className="inline-code">1–10</code>,{" "}
                <code className="inline-code">size</code> (<code className="inline-code">1024x1024 | 1536x1024 | 1024x1536 | 2048x2048 | auto</code>),{" "}
                <code className="inline-code">quality</code> (<code className="inline-code">auto | low | medium | high</code>).{" "}
                <code className="inline-code">/v1/images/edits</code> nhận multipart/form-data tối đa 25 MB.
              </p>
              <pre className="code-block">{`# Tạo ảnh (JSON)
curl ${base}/v1/images/generations \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "grok-imagine-image-2.0",
    "prompt": "Không gian làm việc developer tối giản, màn hình terminal tối",
    "n": 1,
    "size": "1024x1024",
    "quality": "auto"
  }'

# Chỉnh sửa ảnh (multipart/form-data)
curl ${base}/v1/images/edits \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -F model=grok-imagine-image-2.0 \\
  -F image=@input.png \\
  -F prompt="Thêm ánh sáng studio dịu nhẹ" \\
  -F n=1`}</pre>

              <h3 className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Tạo &amp; tải video (/v1/videos)</h3>
              <p className="text-xs leading-relaxed text-[#aeaeae]">
                Thời lượng <code className="inline-code">duration</code> (hoặc <code className="inline-code">seconds</code>) từ{" "}
                <code className="inline-code">1–30</code> giây (mặc định <code className="inline-code">5</code>s). Độ phân giải &amp; giá theo giây:{" "}
                <code className="inline-code">grok-imagine-video</code> chỉ hỗ trợ{" "}
                <code className="inline-code">480p</code> (0,255 cr/s) và <code className="inline-code">720p</code> (0,357 cr/s) — không hỗ trợ 1080p;{" "}
                <code className="inline-code">grok-imagine-video-1.5</code> hỗ trợ <code className="inline-code">480p</code> (0,408 cr/s),{" "}
                <code className="inline-code">720p</code> (0,714 cr/s), <code className="inline-code">1080p</code> (1,275 cr/s);{" "}
                <code className="inline-code">grok-imagine-video-1.5-lite</code> hỗ trợ <code className="inline-code">480p</code> (0,102 cr/s),{" "}
                <code className="inline-code">720p</code> (0,153 cr/s), <code className="inline-code">1080p</code> (0,714 cr/s).
              </p>
              <pre className="code-block">{`# 1. Khởi tạo job tạo video (duration 1–30s, resolution tùy model)
curl ${base}/v1/videos/generations \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "grok-imagine-video-1.5",
    "prompt": "Camera bay qua khu rừng sương mù lúc bình minh",
    "duration": 5,
    "resolution": "720p"
  }'

# 2. Kiểm tra trạng thái & tải file MP4 (thay {id} bằng id job trả về)
curl ${base}/v1/videos/{id} -H "Authorization: Bearer $APIBOT_API_KEY"
curl ${base}/v1/videos/{id}/content -H "Authorization: Bearer $APIBOT_API_KEY" -o out.mp4`}</pre>

              <h3 className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Giọng nói TTS / STT (/v1/audio)</h3>
              <p className="text-xs leading-relaxed text-[#aeaeae]">
                <code className="inline-code">GET /v1/audio/voices</code> (0 credits) trả về danh sách giọng, nhận query{" "}
                <code className="inline-code">language</code>, <code className="inline-code">page</code>,{" "}
                <code className="inline-code">page_size</code>. TTS <code className="inline-code">grok-tts</code> tính{" "}
                <code className="inline-code">0,0765 cr / 1.000 ký tự</code>; STT{" "}
                <code className="inline-code">groq-whisper-large-v3</code> / <code className="inline-code">turbo</code> tính{" "}
                <code className="inline-code">0,51 cr / 1.000 ký tự</code> trả về,{" "}
                <code className="inline-code">elevenlabs-scribe-v2</code> tính <code className="inline-code">0,0459 cr / phút</code> và{" "}
                <code className="inline-code">grok-stt</code> tính <code className="inline-code">0,51 cr / giờ</code>.
              </p>
              <pre className="code-block">{`# Lấy danh sách giọng đọc hỗ trợ tiếng Việt (0 credits)
curl "${base}/v1/audio/voices?language=vi" \\
  -H "Authorization: Bearer $APIBOT_API_KEY"

# Đọc văn bản thành file MP3 (TTS)
curl ${base}/v1/audio/speech \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "grok-tts",
    "input": "Xin chào, đây là giọng đọc tiếng Việt qua APIBot.",
    "voice": "alloy"
  }' --output speech.mp3

# Chuyển âm thanh sang văn bản / phụ đề SRT (STT)
curl ${base}/v1/audio/transcriptions \\
  -H "Authorization: Bearer $APIBOT_API_KEY" \\
  -F file=@audio.mp3 \\
  -F model=groq-whisper-large-v3-turbo`}</pre>
            </section>

            <section id="errors" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">9. Định dạng lỗi &amp; Mã HTTP</h2>
              <div className="grid gap-4 md:grid-cols-2">
                <pre className="code-block">{`// Chuẩn OpenAI (/v1/chat/completions, /v1/responses, media)
{
  "error": {
    "message": "Số dư không đủ cho request này...",
    "type": "insufficient_quota",
    "code": "insufficient_quota"
  }
}`}</pre>
                <pre className="code-block">{`// Chuẩn Anthropic (/v1/messages)
{
  "type": "error",
  "error": {
    "type": "not_found_error",
    "code": "model_not_found",
    "message": "Model \"...\" not found..."
  }
}`}</pre>
              </div>
              <div role="region" aria-label="Bảng mã lỗi HTTP" tabIndex={0} className="card overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <caption className="sr-only">Mã trạng thái HTTP, type và error code do APIBot trả về</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="th">HTTP</th>
                      <th scope="col" className="th">type</th>
                      <th scope="col" className="th">code</th>
                      <th scope="col" className="th">Ý nghĩa / cách xử lý</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ERRORS.map(([status, type, code, note]) => (
                      <tr key={status}>
                        <td className="td whitespace-nowrap">
                          <code className="inline-code">{status}</code>
                        </td>
                        <td className="td">
                          <code className="inline-code">{type}</code>
                        </td>
                        <td className="td">
                          <code className="inline-code">{code}</code>
                        </td>
                        <td className="td text-[#aeaeae]">{note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section id="ratelimits" className="space-y-4 px-4 py-8 sm:px-8">
              <h2 className="text-xl font-semibold text-[#fafafa]">10. Giới hạn theo gói &amp; Header Rate Limit</h2>
              <p className="text-sm text-[#aeaeae]">
                Các response gateway đính kèm header cửa sổ request/phút{" "}
                <code className="inline-code">x-ratelimit-limit-requests</code>,{" "}
                <code className="inline-code">x-ratelimit-remaining-requests</code> và{" "}
                <code className="inline-code">x-ratelimit-reset-requests</code> (cùng{" "}
                <code className="inline-code">retry-after</code> khi HTTP 429). Giới hạn tokens/ngày (TPD) và luồng đồng thời được áp dụng theo gói bên dưới. Giá trị{" "}
                <strong className="text-[#fafafa]">∞ = không giới hạn</strong>.
              </p>
              <div role="region" aria-label="Bảng giới hạn theo gói" tabIndex={0} className="card overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <caption className="sr-only">So sánh hạn mức RPM, tokens/ngày và số luồng theo từng gói</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="th">Gói</th>
                      <th scope="col" className="th">Giá</th>
                      <th scope="col" className="th">Credits/chu kỳ</th>
                      <th scope="col" className="th">Req/phút</th>
                      <th scope="col" className="th">Tokens/ngày</th>
                      <th scope="col" className="th">Luồng</th>
                    </tr>
                  </thead>
                  <tbody>
                    {PLAN_LIST.map((p) => (
                      <tr key={p.id}>
                        <td className="td font-medium text-[#fafafa]">{p.name}</td>
                        <td className="td whitespace-nowrap">{p.priceVnd === 0 ? "Miễn phí" : formatVnd(p.priceVnd)}</td>
                        <td className="td whitespace-nowrap">{formatCredits(p.includedCredits)}</td>
                        <td className="td">{p.rpm === 0 ? "∞" : formatNumber(p.rpm)}</td>
                        <td className="td">{p.tpd === 0 ? "∞" : formatNumber(p.tpd)}</td>
                        <td className="td">{formatNumber(p.concurrency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section id="billing" className="space-y-5 px-4 py-8 sm:px-8">
              <div>
                <h2 className="text-xl font-semibold text-[#fafafa]">
                  11. Toàn bộ {formatNumber(models.length)} Mô hình &amp; Cách tính Credits
                </h2>
                <p className="mt-2 text-sm text-[#aeaeae]">
                  <strong>1 credit = {formatVnd(CREDIT_VND)}</strong>. Công thức model token:{" "}
                  <code className="inline-code">(promptTokens / 1e6 × giáInput) + (completionTokens / 1e6 × giáOutput)</code>{" "}
                  làm tròn 6 chữ số thập phân; model media tính theo đơn vị (ảnh, giây, 1.000 ký tự, phút, giờ, giọng). Hệ thống trừ{" "}
                  <strong className="text-[#fafafa]">credits gói trước, rồi tới credits nạp</strong> (credits nạp không hết hạn).
                </p>
              </div>
              <ModelCatalogTable models={models} />
            </section>
          </main>
        </div>
      </div>
    </div>
  );
}