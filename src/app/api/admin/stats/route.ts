import { getSessionUser } from "@/lib/auth";
import { errorJson, json, serverErrorJson } from "@/lib/http";
import { getAdminStats } from "@/lib/ui-admin";

/**
 * GET /api/admin/stats (admin only) →
 * { revenue:{totalVnd,byMethod}, costUsd, costVnd, marginPercent,
 *   requests:{total24h,tokens24h,credits24h}, recent: RequestLogRow[], modelPrices }.
 */
export async function GET(): Promise<Response> {
  const user = await getSessionUser();
  if (!user) return errorJson(401, "Chưa đăng nhập", "authentication_error");
  if (user.role !== "admin") return errorJson(403, "Chỉ dành cho quản trị viên", "permission_error");
  try {
    return json(await getAdminStats());
  } catch (err) {
    return serverErrorJson(err);
  }
}