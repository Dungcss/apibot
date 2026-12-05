/**
 * Image generation (`POST /v1/images/generations`) — validation, upstream body
 * building and cost estimation.
 *
 * Pure functions only (heavily unit tested), so the runner stays orchestration
 * and the route stays auth + JSON parsing.
 *
 * Verified upstream behaviour (api.openai.com, GPT-Image-2.6):
 *  - body is `{model, prompt, n?, size?, quality?}`; `response_format` is now an
 *    unknown parameter and must NOT be sent (the response always carries
 *    `data[].b64_json`, no URLs)
 *  - usage is `{input_tokens, output_tokens, total_tokens}` — text tokens in,
 *    generated image tokens out
 */

/** Sizes the upstream accepts (longest edge ≤ 3840). */
export const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536", "2048x2048", "auto"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

export const IMAGE_QUALITIES = ["auto", "low", "medium", "high"] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

export const MIN_IMAGE_N = 1;
export const MAX_IMAGE_N = 10;
export const DEFAULT_IMAGE_N = 1;

export type ImageGenerationInput = {
  model: string;
  prompt: string;
  n: number;
  size?: ImageSize;
  quality?: ImageQuality;
};

export type ImageIssue = {
  status: number;
  message: string;
  type: string;
  code: string;
};

export type ImageValidation = { ok: true; input: ImageGenerationInput } | { ok: false; issue: ImageIssue };

function bad(message: string, code: string): { ok: false; issue: ImageIssue } {
  return { ok: false, issue: { status: 400, message, type: "invalid_request_error", code } };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function oneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}

/**
 * Validate an image-generation request body. The model must be a non-empty
 * string here; whether it is a *catalog image model* is decided by the runner
 * (404 model_not_found), because that needs the catalog.
 */
export function parseImageRequest(raw: unknown): ImageValidation {
  if (!isRecord(raw)) return bad("Body phải là một JSON object.", "invalid_json");
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!model) return bad("'model' là bắt buộc.", "model_required");
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!prompt) return bad("'prompt' là bắt buộc và không được rỗng.", "prompt_required");

  let n = DEFAULT_IMAGE_N;
  if (raw.n !== undefined && raw.n !== null) {
    if (typeof raw.n !== "number" || !Number.isInteger(raw.n) || raw.n < MIN_IMAGE_N || raw.n > MAX_IMAGE_N) {
      return bad(`'n' phải là số nguyên từ ${MIN_IMAGE_N} đến ${MAX_IMAGE_N}.`, "invalid_n");
    }
    n = raw.n;
  }

  let size: ImageSize | undefined;
  if (raw.size !== undefined && raw.size !== null) {
    if (!oneOf(IMAGE_SIZES, raw.size)) {
      return bad(`'size' phải là một trong: ${IMAGE_SIZES.join(", ")}.`, "invalid_size");
    }
    size = raw.size;
  }

  let quality: ImageQuality | undefined;
  if (raw.quality !== undefined && raw.quality !== null) {
    if (!oneOf(IMAGE_QUALITIES, raw.quality)) {
      return bad(`'quality' phải là một trong: ${IMAGE_QUALITIES.join(", ")}.`, "invalid_quality");
    }
    quality = raw.quality;
  }

  // `response_format` is intentionally ignored: the upstream no longer accepts
  // it, and the response always returns b64_json.
  return { ok: true, input: { model, prompt, n, ...(size ? { size } : {}), ...(quality ? { quality } : {}) } };
}

/** Body sent upstream. Only these fields — anything else is rejected upstream. */
export function buildImageUpstreamBody(input: ImageGenerationInput): Record<string, unknown> {
  const body: Record<string, unknown> = { model: input.model, prompt: input.prompt, n: input.n };
  if (input.size) body.size = input.size;
  if (input.quality) body.quality = input.quality;
  return body;
}
