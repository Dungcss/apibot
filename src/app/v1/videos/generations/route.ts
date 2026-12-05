/**
 * POST /v1/videos/generations — Video generation endpoint (Grok Imagine Video).
 */
import { runMediaProxy } from "@/gateway/media-proxy";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return runMediaProxy(req, {
    kind: "video",
    upstreamPath: "/videos/generations",
    method: "POST",
    defaultModelId: "grok-imagine-video",
  });
}
