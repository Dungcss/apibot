/**
 * POST /v1/audio/speech — Text-to-speech endpoint (ElevenLabs, MiniMax, CapCut, Grok TTS).
 */
import { runMediaProxy } from "@/gateway/media-proxy";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return runMediaProxy(req, {
    kind: "audio",
    upstreamPath: "/audio/speech",
    method: "POST",
    defaultModelId: "grok-tts",
  });
}
