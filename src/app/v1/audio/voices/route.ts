/**
 * GET /v1/audio/voices — Available TTS voices list (supports ?language=vi).
 */
import { runMediaProxy } from "@/gateway/media-proxy";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return runMediaProxy(req, {
    kind: "audio",
    upstreamPath: "/audio/voices",
    method: "GET",
    defaultModelId: "grok-tts",
    allowedQueryParams: ["language", "page", "page_size"],
  });
}
