/**
 * POST /v1/images/edits — Image editing / variation proxy endpoint.
 */
import { runMediaProxy } from "@/gateway/media-proxy";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return runMediaProxy(req, {
    kind: "image",
    upstreamPath: "/images/edits",
    method: "POST",
    defaultModelId: "grok-imagine-image-2.0",
  });
}
