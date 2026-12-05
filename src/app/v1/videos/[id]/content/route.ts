/**
 * GET /v1/videos/[id]/content — Download rendered video content.
 */
import { runMediaProxy } from "@/gateway/media-proxy";
import { errorJson } from "@/lib/http";

export const dynamic = "force-dynamic";

const VIDEO_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  if (!id || id === "." || id === ".." || !VIDEO_ID_RE.test(id)) {
    return errorJson(400, "ID video không hợp lệ", "invalid_request_error");
  }
  return runMediaProxy(req, {
    kind: "video",
    upstreamPath: `/videos/${encodeURIComponent(id)}/content`,
    method: "GET",
    defaultModelId: "grok-imagine-video",
  });
}
