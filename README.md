# APIBot — Nền tảng API AI phong cách OpenCode

Web bán API AI cho developer Việt Nam: **subscription gói tháng + tính tiền theo lượng dùng (pay-as-you-go)**, định tuyến tới `https://api.dulaa.vn/v1` cho toàn bộ **56 mô hình** (Claude 5.5, Gemini 4, Grok 4.7, DeepSeek V4.1, GLM-5.4, Qwen4, ảnh, video, TTS/STT).

## Endpoint & Giao thức hỗ trợ

| Nhóm | Chi tiết |
|---|---|
| Text & Reasoning | `POST /v1/chat/completions`, `POST /v1/messages` (Anthropic SDK & Claude Code CLI), `POST /v1/responses` (OpenAI Responses API) — đầy đủ SSE streaming & tool calling. |
| Models | `GET /v1/models` (trả đủ 56 mô hình kèm `kind` và `supported_endpoint_types`). |
| Ảnh & Video | `POST /v1/images/generations`, `POST /v1/images/edits`, `POST /v1/videos/generations`, `GET /v1/videos/{id}`, `GET /v1/videos/{id}/content`. |
| Giọng nói | `POST /v1/audio/speech`, `POST /v1/audio/transcriptions`, `GET /v1/audio/voices`. |
| Auth | Email/mật khẩu (scrypt), session JWT HttpOnly (`jose`), API key `ak_live_...` (SHA-256 + prefix). |
| Billing & Rate limit | Ledger kép (plan trừ trước, nạp không hết hạn), RPM / TPD / concurrency theo gói, thanh toán VNPay / MoMo / PayOS / SePay. |

## Bắt đầu

```bash
cp .env.example .env        # điền DATABASE_URL, AUTH_SECRET, OPENAI_BASE_URL, OPENAI_API_KEY
docker compose up -d db     # Postgres 16 ở localhost:5432
npm install
npm run db:migrate
npm run db:seed             # tạo admin@apibot.local / apibot-admin-2026 & demo@apibot.local / demo-2026
npm run dev                 # http://localhost:3000
```

## Gọi thử API (`APIBOT_API_KEY`)

```bash
export APIBOT_API_KEY="ak_live_xxx"

# OpenAI Chat Completions
curl https://apibot.hoantienmuasam.net/v1/chat/completions \
  -H "Authorization: Bearer $APIBOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4.1-flash-1017","messages":[{"role":"user","content":"Xin chào"}]}'

# Anthropic Messages API
curl https://apibot.hoantienmuasam.net/v1/messages \
  -H "x-api-key: $APIBOT_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-5-5","max_tokens":256,"messages":[{"role":"user","content":"Xin chào"}]}'

# OpenAI Responses API
curl https://apibot.hoantienmuasam.net/v1/responses \
  -H "Authorization: Bearer $APIBOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.8-flash","input":"Xin chào"}'
```
