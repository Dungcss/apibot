import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";

const inter = Inter({ subsets: ["latin", "vietnamese"], variable: "--font-inter", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin", "vietnamese"], variable: "--font-jetbrains", display: "swap" });

export const viewport: Viewport = {
  colorScheme: "dark",
  themeColor: "#0c0c0c",
};

export const metadata: Metadata = {
  title: "APIBot — Cổng API AI chuẩn OpenAI & Anthropic cho developer Việt Nam",
  description:
    "Một API key duy nhất truy cập 56 mô hình Chat, Responses, Anthropic Messages, Ảnh, Video & Audio từ api.dulaa.vn. Tương thích OpenCode CLI & Claude Code, tính phí VNĐ.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="vi" className={`dark ${inter.variable} ${mono.variable}`}>
      <body className="min-h-dvh bg-[#0c0c0c] text-[#fafafa] antialiased">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-[5px] focus:bg-[#fafafa] focus:px-3 focus:py-2 focus:font-mono focus:text-xs focus:font-semibold focus:text-[#0c0c0c]"
        >
          Bỏ qua điều hướng
        </a>
        {children}
      </body>
    </html>
  );
}
