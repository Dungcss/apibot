import { getSessionUser } from "@/lib/auth";
import { getUsageSummary, listRequestLogs } from "@/lib/credits";
import { errorJson, json, serverErrorJson } from "@/lib/http";

/**
 * GET /api/usage → { summary: UsageSummary, logs: RequestLogRow[] }.
 * Backed by the core agent's src/lib/credits.ts contract.
 */
export async function GET(): Promise<Response> {
  const user = await getSessionUser();
  if (!user) return errorJson(401, "Chưa đăng nhập", "authentication_error");
  try {
    const [summary, logs] = await Promise.all([
      getUsageSummary(user.id),
      listRequestLogs(user.id, { limit: 200 }),
    ]);
    return json({ summary, logs });
  } catch (err) {
    return serverErrorJson(err);
  }
}