import { headers } from "next/headers";
import Link from "next/link";
import { ArrowRight, Check, CreditCard, KeyRound, Terminal } from "lucide-react";
import { getSessionUser } from "@/lib/auth";
import { CREDIT_VND, PLAN_LIST } from "@/lib/plans";
import type { CatalogModel } from "@/lib/models";
import { resolvePublicModels } from "@/lib/model-runtime";
import { formatCredits, formatNumber, formatVnd } from "@/lib/format";
import { SiteHeader } from "@/components/SiteHeader";
import { QuickstartTabs } from "@/components/QuickstartTabs";
import { ModelCatalogTable } from "@/components/ModelCatalogTable";

export const metadata = {
  title: "APIBot — Cổng API AI chuẩn OpenAI & Anthropic cho developer Việt Nam",
  description:
    "Một API key cho Claude 5.5, Gemini 4, Grok 4.7, DeepSeek V4.1, GLM-5.4, Qwen4 cùng tạo ảnh, video & giọng nói từ api.dulaa.vn. Tương thích OpenCode & Claude Code.",
};

const HERO_IDS = [
  "claude-sonnet-5-5",
  "gemini-4-carbon",
  "grok-4.7",
  "deepseek-v4.1-flash-1017",
  "grok-imagine-video-1.5",
];

const PILLARS = [
  {
    code: "01",
    title: "Định giá theo từng token & đơn vị",
    body: "Trừ credits chính xác tới 6 chữ số thập phân theo usage thực tế. Credits gói trừ trước, credits nạp không bao giờ hết hạn.",
  },
  {
    code: "02",
    title: "Đủ mọi chuẩn Chat, Messages & Media",
    body: "Hỗ trợ /v1/chat/completions, /v1/messages (Anthropic), /v1/responses, tạo ảnh/video/TTS/STT và cấu hình trực tiếp OpenCode CLI.",
  },
  {
    code: "03",
    title: "Thanh toán nội địa tức thì",
    body: "Nạp tiền hoặc mua gói tháng bằng VNĐ qua VNPay, MoMo, PayOS hoặc chuyển khoản VietQR tự động đối soát qua SePay.",
  },
];

const STEPS = [
  {
    step: "01",
    icon: KeyRound,
    title: "Tạo tài khoản & nhận 50 credits",
    body: "Đăng ký bằng email trong 15 giây, không cần thẻ quốc tế. Tạo API key dạng ak_live_... trong Console.",
  },
  {
    step: "02",
    icon: Terminal,
    title: "Trỏ Base URL về APIBot",
    body: "Dán baseURL vào OpenCode CLI, Claude Code, Cursor hoặc OpenAI/Anthropic SDK. Giữ nguyên code ứng dụng.",
  },
  {
    step: "03",
    icon: CreditCard,
    title: "Theo dõi token & chi phí real-time",
    body: "Xem biểu đồ tiêu thụ, nhật ký từng request (latency, prompt/completion tokens) và nạp thêm bằng VNĐ khi cần.",
  },
];

export default async function LandingPage() {
  const [user, models, h] = await Promise.all([getSessionUser(), resolvePublicModels(), headers()]);
  const host = h.get("host") ?? "localhost:3000";
  const fwdProto = h.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = fwdProto ?? (host.includes("localhost") || host.startsWith("127.") ? "http" : "https");
  const baseUrl = `${proto}://${host}`;

  const modelById = new Map(models.map((m) => [m.id, m]));
  const curated = HERO_IDS.map((id) => modelById.get(id)).filter((m): m is CatalogModel => Boolean(m));
  const showcaseModels = curated.length > 0 ? curated : models.slice(0, 5);

  return (
    <div className="min-h-dvh bg-[#0c0c0c] text-[#fafafa]">
      <SiteHeader user={user} />

      <main id="main-content" className="oc-rail">
        {/* Hero */}
        <section className="oc-rule px-4 py-14 sm:px-8 sm:py-20">
          <div className="grid gap-10 lg:grid-cols-[1.15fr_0.85fr] lg:items-center">
            <div>
              <h1 className="max-w-[16ch] text-[clamp(2.25rem,4.5vw,3.5rem)] font-semibold leading-[1.06] tracking-[-0.022em] text-[#fafafa]">
                Cổng API AI nhanh, minh bạch cho mọi codebase
              </h1>
              <p className="mt-5 max-w-[54ch] text-base leading-relaxed text-[#aeaeae]">
                Một API key duy nhất kết nối tới <strong className="font-medium text-[#fafafa]">Claude 5.5</strong>,{" "}
                <strong className="font-medium text-[#fafafa]">Gemini 4</strong>,{" "}
                <strong className="font-medium text-[#fafafa]">Grok 4.7</strong>,{" "}
                <strong className="font-medium text-[#fafafa]">DeepSeek V4.1</strong> và{" "}
                <strong className="font-medium text-[#fafafa]">{formatNumber(models.length)} mô hình</strong>{" "}
                Chat / Messages / Responses / Ảnh / Video / Audio.
              </p>

              <div className="mt-8 flex flex-wrap items-center gap-3">
                <Link
                  href={user ? "/dashboard" : "/register"}
                  id="hero-cta-primary"
                  className="btn btn-primary btn-lg"
                >
                  {user ? "Mở Console" : "Bắt đầu miễn phí — tặng 50 credits"}
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
                <Link href="/docs" id="hero-cta-docs" className="btn btn-secondary btn-lg">
                  Xem tài liệu API
                </Link>
              </div>
            </div>

            {/* Console-style curated model list showcase */}
            <div className="overflow-hidden rounded-[6px] border border-[#2e2e2e] bg-[#161616]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2e2e2e] bg-[#1a1a1a] px-4 py-2.5">
                <span className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">
                  Gateway · Dulaa Upstream
                </span>
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#8fbb9a]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#8fbb9a]" aria-hidden="true" />
                  {formatNumber(models.length)} mô hình sẵn sàng
                </span>
              </div>
              <div className="divide-y divide-[#2e2e2e]">
                {showcaseModels.map((m) => (
                  <div
                    key={m.id}
                    className="flex items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-[#1a1a1a]"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-[#fafafa]">{m.name}</span>
                        {m.tags.includes("flagship") ? (
                          <span className="badge border border-[#c9b28a]/40 bg-[#c9b28a]/10 text-[#c9b28a]">
                            Flagship
                          </span>
                        ) : null}
                      </div>
                      <div className="truncate font-mono text-xs text-[#878787]">{m.id}</div>
                    </div>
                    <div className="shrink-0 text-right font-mono tabular-nums">
                      {m.unitPricing ? (
                        <>
                          <div className="text-xs font-medium text-[#dbdbdb]">
                            {formatCredits(m.unitPricing.creditsPerUnit)} cr
                          </div>
                          <div className="text-[11px] text-[#878787]">mỗi {m.unitPricing.unitVi}</div>
                        </>
                      ) : (
                        <>
                          <div className="text-xs font-medium text-[#dbdbdb]">
                            {formatCredits(m.pricing.inputCreditsPerM)} / {formatCredits(m.pricing.outputCreditsPerM)} cr
                          </div>
                          <div className="text-[11px] text-[#878787]">in / out 1M</div>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <Link
                href="/#models"
                className="flex items-center justify-between border-t border-[#2e2e2e] bg-[#121212] px-4 py-2.5 font-mono text-xs text-[#aeaeae] transition-colors hover:bg-[#1a1a1a] hover:text-[#fafafa]"
              >
                <span>Xem toàn bộ {formatNumber(models.length)} mô hình (Chat, Ảnh, Video, Audio)</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>

          {/* 4-cell KPI bar */}
          <dl className="mt-14 grid grid-cols-2 divide-y divide-[#2e2e2e] overflow-hidden rounded-[6px] border border-[#2e2e2e] bg-[#161616] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            {[
              ["Mô hình hoạt động", `${formatNumber(models.length)} models`],
              ["Đơn vị quy đổi", `1 credit = ${formatVnd(CREDIT_VND)}`],
              ["Khởi tạo miễn phí", "50 credits"],
              ["Giao thức", "Chat · Messages · Responses"],
            ].map(([label, value]) => (
              <div key={label} className="px-4 py-3.5">
                <dt className="font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">{label}</dt>
                <dd className="mt-1 font-mono text-base font-semibold text-[#fafafa] tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </section>

        {/* Three architectural pillars */}
        <section className="oc-rule grid divide-y divide-[#2e2e2e] md:grid-cols-3 md:divide-x md:divide-y-0">
          {PILLARS.map((p) => (
            <div key={p.code} className="p-6 sm:p-8">
              <div className="font-mono text-xs text-[#878787]">{p.code}</div>
              <h2 className="mt-2 text-lg font-semibold tracking-tight text-[#fafafa]">{p.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-[#aeaeae]">{p.body}</p>
            </div>
          ))}
        </section>

        {/* Quickstart & OpenCode CLI integration */}
        <section id="quickstart" className="oc-rule px-4 py-14 sm:px-8 sm:py-16">
          <div className="grid gap-8 lg:grid-cols-[0.85fr_1.15fr] lg:items-start">
            <div className="space-y-6">
              <div>
                <p className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Tích hợp</p>
                <h2 className="mt-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa] sm:text-3xl">
                  Chạy trong 30 giây trên mọi công cụ
                </h2>
                <p className="mt-2 text-sm leading-relaxed text-[#aeaeae]">
                  Cấu hình một lần trong <code className="inline-code">opencode.json</code> hoặc giữ nguyên SDK OpenAI
                  hiện có bằng cách đổi <code className="inline-code">baseURL</code>.
                </p>
              </div>

              <div className="divide-y divide-[#2e2e2e] overflow-hidden rounded-[6px] border border-[#2e2e2e] bg-[#161616]">
                {STEPS.map((s) => {
                  const Icon = s.icon;
                  return (
                    <div key={s.step} className="flex gap-3.5 p-4">
                      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] border border-[#2e2e2e] bg-[#0c0c0c] font-mono text-xs text-[#dbdbdb]">
                        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                      </div>
                      <div>
                        <h3 className="text-sm font-medium text-[#fafafa]">
                          <span className="mr-2 font-mono text-xs text-[#878787]">{s.step}</span>
                          {s.title}
                        </h3>
                        <p className="mt-1 text-xs leading-relaxed text-[#8f8f8f]">{s.body}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <QuickstartTabs baseUrl={baseUrl} />
          </div>
        </section>

        {/* Model catalog & pricing */}
        <section id="models" className="oc-rule px-4 py-14 sm:px-8 sm:py-16">
          <div className="mb-8 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Danh mục mô hình</p>
              <h2 className="mt-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa] sm:text-3xl">
                Toàn bộ {formatNumber(models.length)} mô hình &amp; bảng giá
              </h2>
            </div>
            <p className="max-w-md text-sm text-[#aeaeae]">
              Đồng bộ trực tiếp từ <code className="inline-code">api.dulaa.vn</code> (Chat, Messages, Responses, Ảnh,
              Video &amp; Âm thanh). 1 credit = {formatVnd(CREDIT_VND)}.
            </p>
          </div>

          <ModelCatalogTable models={models} />
        </section>

        {/* Subscriptions */}
        <section id="pricing" className="oc-rule px-4 py-14 sm:px-8 sm:py-16">
          <div className="mb-8 max-w-2xl">
            <p className="font-mono text-xs uppercase tracking-[0.06em] text-[#8f8f8f]">Gói cước</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-[-0.02em] text-[#fafafa] sm:text-3xl">
              Thuê bao tháng hoặc nạp lẻ Pay-as-you-go
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-[#aeaeae]">
              Nâng cấp gói để mở rộng giới hạn RPM, số luồng đồng thời và nhận credits ưu đãi hằng tháng. Credits nạp
              thêm không bao giờ hết hạn.
            </p>
          </div>

          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            {PLAN_LIST.map((p) => (
              <div
                key={p.id}
                className={`flex flex-col rounded-[6px] border bg-[#161616] p-5 ${
                  p.highlight ? "border-[#fafafa]/50" : "border-[#2e2e2e]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-[#fafafa]">{p.name}</h3>
                  {p.highlight ? (
                    <span className="badge border border-[#c9b28a]/40 bg-[#c9b28a]/10 text-[#c9b28a]">
                      Khuyên dùng
                    </span>
                  ) : null}
                </div>

                <div className="mt-3 flex items-baseline gap-1.5 font-mono tabular-nums">
                  <span className="text-2xl font-semibold text-[#fafafa]">
                    {p.priceVnd === 0 ? "0 ₫" : formatVnd(p.priceVnd)}
                  </span>
                  <span className="text-xs text-[#878787]">{p.priceVnd > 0 ? "/ tháng" : "mãi mãi"}</span>
                </div>

                <ul className="mt-5 flex-1 space-y-2.5 border-t border-[#2e2e2e] pt-4 text-sm text-[#aeaeae]">
                  {p.features.map((f) => (
                    <li key={f} className="flex items-start gap-2">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8fbb9a]" aria-hidden="true" />
                      <span>{f}</span>
                    </li>
                  ))}
                  <li className="flex items-start gap-2">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8fbb9a]" aria-hidden="true" />
                    <span className="tabular-nums">
                      {p.rpm === 0 ? "Không giới hạn RPM" : `${formatNumber(p.rpm)} req/phút`} · {p.concurrency} luồng
                    </span>
                  </li>
                </ul>

                <Link
                  href={user ? "/dashboard/plans" : "/register"}
                  className={`btn mt-6 w-full ${p.highlight ? "btn-primary" : "btn-secondary"}`}
                >
                  {p.priceVnd === 0 ? "Dùng thử miễn phí" : `Chọn gói ${p.name}`}
                </Link>
              </div>
            ))}
          </div>
        </section>

        {/* Bottom CTA */}
        <section className="oc-rule px-4 py-14 sm:px-8 sm:py-16">
          <div className="flex flex-col items-start justify-between gap-6 rounded-[6px] border border-[#2e2e2e] bg-[#161616] p-6 sm:flex-row sm:items-center sm:p-8">
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-[#fafafa] sm:text-2xl">
                Sẵn sàng gọi request đầu tiên?
              </h2>
              <p className="mt-1.5 text-sm text-[#aeaeae]">
                Tạo API key và dùng ngay toàn bộ {formatNumber(models.length)} mô hình trên Chat, Messages, Responses &amp;
                Media.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Link href={user ? "/dashboard" : "/register"} className="btn btn-primary">
                {user ? "Vào Console" : "Tạo tài khoản miễn phí"} <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
              <Link href="/docs" className="btn btn-secondary">
                Đọc tài liệu
              </Link>
            </div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="oc-rail px-4 py-8 text-xs text-[#8f8f8f] sm:px-8">
        <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
          <div className="flex flex-wrap items-center gap-4">
            <span className="font-mono text-[#dbdbdb]">© {new Date().getFullYear()} APIBot</span>
            <span className="inline-flex items-center gap-1.5 font-mono text-[#8fbb9a]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#8fbb9a]" aria-hidden="true" />
              Hệ thống hoạt động bình thường
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-5">
            <Link href="/docs" className="hover:text-[#fafafa]">
              Tài liệu
            </Link>
            <Link href="/#models" className="hover:text-[#fafafa]">
              Mô hình
            </Link>
            <Link href="/#pricing" className="hover:text-[#fafafa]">
              Bảng giá
            </Link>
            <Link href={user ? "/dashboard" : "/login"} className="hover:text-[#fafafa]">
              {user ? "Console" : "Đăng nhập"}
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}