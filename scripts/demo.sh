#!/usr/bin/env bash
# ============================================================================
# APIBot — demo end-to-end bằng curl.
#
# Chạy:  BASE=http://127.0.0.1:3000 bash scripts/demo.sh
# (hoặc BASE=<trycloudflare-url> để demo qua tunnel)
#
# Kịch bản:
#   1. Đăng ký user mới  → nhận API key (hiển thị 1 lần)
#   2. GET /v1/models    → danh sách model (OpenAI shape)
#   3. POST /v1/chat/completions (non-stream)
#   4. POST /v1/chat/completions (stream SSE)
#   5. Nạp credits (mock checkout) → số dư tăng
#   6. GET /api/usage    → summary + nhật ký request
#   7. (tuỳ chọn) admin stats nếu đã seed
# ============================================================================
set -u
BASE="${BASE:-http://127.0.0.1:3000}"
JAR="$(mktemp)"
EMAIL="demo-$(date +%s)@apibot.local"
PASS="demo-pass-2026"
NAME="Demo $(date '+%H:%M')"

hr()   { printf '%s\n' "----------------------------------------------------------------"; }
step() { hr; printf '== %s\n' "$1"; hr; }
jget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s);let v=o;for(const k of process.argv[1].split(".").filter(Boolean))v=v==null?v:v[k];console.log(v==null?"":typeof v==="object"?JSON.stringify(v):v)}catch(e){console.log("")}})' "$1"; }

step "0) Health check — $BASE"
curl -sS -m 10 -o /dev/null -w 'HTTP %{http_code} in %{time_total}s\n' "$BASE/" || { echo "Server chưa chạy? (npm run dev)"; exit 1; }

step "1) Đăng ký $EMAIL → API key"
REG="$(curl -sS -m 30 -c "$JAR" -X POST "$BASE/api/auth/register" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"name\":\"$NAME\",\"password\":\"$PASS\"}")"
echo "$REG" | head -c 800; echo
KEY="$(printf '%s' "$REG" | jget apiKey)"
[ -n "$KEY" ] || { echo "!! Không nhận được API key — dừng."; exit 1; }
printf 'KEY = %s\n' "$KEY"

step "2) GET /v1/models (Bearer key)"
curl -sS -m 30 "$BASE/v1/models" -H "authorization: Bearer $KEY" | head -c 800; echo

step "3) POST /v1/chat/completions — non-stream"
curl -sS -m 60 -X POST "$BASE/v1/chat/completions" \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"deepseek-v4.1-flash-1017","messages":[{"role":"user","content":"Xin chào, giới thiệu bản thân đi"}]}' \
  | head -c 1200; echo

step "4) POST /v1/chat/completions — stream SSE (curl -N)"
curl -sSN -m 60 -X POST "$BASE/v1/chat/completions" \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"qwen3.8-flash","messages":[{"role":"user","content":"Đếm từ 1 đến 5"}],"stream":true}' \
  | head -25

step "5) Sai key → phải 401"
curl -sS -m 30 -o /dev/null -w 'HTTP %{http_code}\n' "$BASE/v1/models" -H "authorization: Bearer ak_live_deadbeef_00000000000000000000000000000000"

step "5b) Nạp 200.000₫ (≈200 credits) qua mock checkout"
TOP="$(curl -sS -m 30 -b "$JAR" -c "$JAR" -X POST "$BASE/api/payments/topup" \
  -H 'content-type: application/json' -d '{"method":"sepay","amountVnd":200000}')"
echo "$TOP" | head -c 600; echo
PID="$(printf '%s' "$TOP" | jget row.id)"
[ -n "$PID" ] || PID="$(printf '%s' "$TOP" | jget id)"
if [ -n "$PID" ]; then
  echo "-- settle mock --"
  curl -sS -m 30 -b "$JAR" -c "$JAR" -X POST "$BASE/api/payments/mock" \
    -H 'content-type: application/json' -d "{\"id\":\"$PID\"}" | head -c 400; echo
fi

step "6) GET /api/usage — số dư + nhật ký"
curl -sS -m 30 -b "$JAR" -c "$JAR" "$BASE/api/usage" | head -c 1200; echo

step "7) Trang dashboard / billing (HTML)"
curl -sS -m 30 -b "$JAR" -o /dev/null -w 'dashboard:  HTTP %{http_code}\n' "$BASE/dashboard"
curl -sS -m 30 -b "$JAR" -o /dev/null -w 'billing:    HTTP %{http_code}\n' "$BASE/dashboard/billing"
curl -sS -m 30 -o /dev/null -w 'login:      HTTP %{http_code}\n' "$BASE/login"
curl -sS -m 30 -o /dev/null -w 'register:   HTTP %{http_code}\n' "$BASE/register"
curl -sS -m 30 -o /dev/null -w 'docs:       HTTP %{http_code}\n' "$BASE/docs"

step "8) (tuỳ chọn) admin stats — admin@apibot.local / apibot-admin-2026"
AJAR="$(mktemp)"
LOGIN="$(curl -sS -m 30 -c "$AJAR" -X POST "$BASE/api/auth/login" \
  -H 'content-type: application/json' -d '{"email":"admin@apibot.local","password":"apibot-admin-2026"}')"
echo "$LOGIN" | head -c 300; echo
if printf '%s' "$LOGIN" | jget user.id | grep -q .; then
  curl -sS -m 30 -b "$AJAR" "$BASE/api/admin/stats" | head -c 800; echo
fi

hr
echo "DEMO XONG — user: $EMAIL / $PASS ; API key: $KEY"
hr
rm -f "$JAR" "$AJAR"