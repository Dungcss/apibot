/**
 * POST /v1/audio/transcriptions — Speech-to-text endpoint (Groq Whisper, Grok STT, ElevenLabs Scribe).
 */
import { runMediaProxy } from "@/gateway/media-proxy";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return runMediaProxy(req, {
    kind: "audio",
    upstreamPath: "/audio/transcriptions",
    method: "POST",
    defaultModelId: "groq-whisper-large-v3-turbo",
  });
}
