import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import * as t from "@/db/schema";
import { getSessionUser } from "@/lib/auth";
import { MODEL_IDS, findModel } from "@/lib/models";
import { invalidateModelPricesCache } from "@/lib/model-runtime";
import { creditsToDbString, toNumber } from "@/lib/format";
import { BodyTooLargeError, InvalidJsonError, errorJson, json, readJsonBody, serverErrorJson } from "@/lib/http";

const PriceBody = z.object({
  modelId: z.string({ message: "Thiếu modelId" }).min(1, "Thiếu modelId"),
  inputCreditsPerM: z.number().min(0, "Giá input không được âm").max(1e9, "Giá input quá lớn").optional(),
  outputCreditsPerM: z.number().min(0, "Giá output không được âm").max(1e9, "Giá output quá lớn").optional(),
  enabled: z.boolean().optional(),
});

async function requireAdmin(): Promise<Response | null> {
  const user = await getSessionUser();
  if (!user) return errorJson(401, "Chưa đăng nhập", "authentication_error");
  if (user.role !== "admin") return errorJson(403, "Chỉ dành cho quản trị viên", "permission_error");
  return null;
}

/** GET /api/admin/prices (admin) → { prices: model_prices overrides }. */
export async function GET(): Promise<Response> {
  const denied = await requireAdmin();
  if (denied) return denied;
  try {
    const rows = await db.select().from(t.modelPrices).orderBy(t.modelPrices.modelId);
    return json({
      prices: rows.map((p) => ({
        modelId: p.modelId,
        inputCreditsPerM: toNumber(p.inputCreditsPerM),
        outputCreditsPerM: toNumber(p.outputCreditsPerM),
        enabled: p.enabled,
        updatedAt: p.updatedAt.toISOString(),
      })),
    });
  } catch (err) {
    return serverErrorJson(err);
  }
}

/**
 * PATCH|PUT /api/admin/prices (admin)  { modelId, inputCreditsPerM?, outputCreditsPerM?, enabled? }
 * → upsert the runtime pricing override row (t.model_prices).
 */
async function upsert(req: Request): Promise<Response> {
  const denied = await requireAdmin();
  if (denied) return denied;
  try {
    const raw = await readJsonBody<unknown>(req);
    const parsed = PriceBody.safeParse(raw);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).filter(Boolean).join("; ");
      return errorJson(400, msg || "Dữ liệu không hợp lệ", "invalid_request_error");
    }
    const { modelId, inputCreditsPerM, outputCreditsPerM, enabled } = parsed.data;
    const cat = findModel(modelId);
    if (!cat || !MODEL_IDS.includes(modelId)) {
      return errorJson(400, `Model không có trong danh mục: ${modelId}`, "invalid_request_error");
    }
    if (inputCreditsPerM === undefined && outputCreditsPerM === undefined && enabled === undefined) {
      return errorJson(400, "Cần ít nhất một trường để cập nhật (inputCreditsPerM, outputCreditsPerM, enabled)", "invalid_request_error");
    }

    const [cur] = await db.select().from(t.modelPrices).where(eq(t.modelPrices.modelId, modelId)).limit(1);
    const nextInput = inputCreditsPerM ?? (cur ? toNumber(cur.inputCreditsPerM) : cat.pricing.inputCreditsPerM);
    const nextOutput = outputCreditsPerM ?? (cur ? toNumber(cur.outputCreditsPerM) : cat.pricing.outputCreditsPerM);
    const nextEnabled = enabled ?? cur?.enabled ?? true;
    const inStr = creditsToDbString(nextInput);
    const outStr = creditsToDbString(nextOutput);

    await db
      .insert(t.modelPrices)
      .values({ modelId, inputCreditsPerM: inStr, outputCreditsPerM: outStr, enabled: nextEnabled, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: t.modelPrices.modelId,
        set: { inputCreditsPerM: inStr, outputCreditsPerM: outStr, enabled: nextEnabled, updatedAt: new Date() },
      });

    invalidateModelPricesCache();

    return json({ ok: true, price: { modelId, inputCreditsPerM: nextInput, outputCreditsPerM: nextOutput, enabled: nextEnabled } });
  } catch (err) {
    if (err instanceof InvalidJsonError) return errorJson(400, err.message, "invalid_request_error");
    if (err instanceof BodyTooLargeError) return errorJson(413, err.message, "invalid_request_error");
    return serverErrorJson(err);
  }
}

export const PATCH = upsert;
export const PUT = upsert;