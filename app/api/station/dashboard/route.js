import { connectToDatabase } from "@/lib/mongodb";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { requireAuth } from "@/lib/security";
import {
  STATION_WORKSPACE_ROLES,
  resolveStationScope,
} from "@/lib/stationScope";
import { getStationDashboard } from "@/lib/stationDashboardService";

export const dynamic = "force-dynamic";

// GET /api/station/dashboard — station roles only (read-only operational aggregate).
//
// Scope is derived strictly from the authenticated LIVE Staff role:
//   KITCHEN   -> station KITCHEN   -> stockGroup KITCHEN
//   BARISTA   -> station BARISTA   -> stockGroup BARISTA
//   HOT_DRINK -> station HOT_DRINK -> stockGroup JEBENA
//
// Client-supplied station/stockGroup/role/actor parameters are never read.
// Returns complete station-scoped inventory health and MenuItem/Recipe coverage
// aggregates without financial, supplier, or CAS fields.
async function handler(request) {
  const auth = await requireAuth(request, STATION_WORKSPACE_ROLES);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);

  const scope = resolveStationScope(auth.payload?.role);
  if (!scope) return fail("Forbidden", 403);

  try {
    const conn = await connectToDatabase();
    const dashboard = await getStationDashboard(conn, scope);
    return ok(dashboard, 200);
  } catch (err) {
    if (isDbError(err)) {
      return fail("Database connection error. Please retry shortly.", 503);
    }
    console.error("[api] station dashboard GET error:", err);
    return fail("Failed to load station dashboard", 500);
  }
}

export const GET = withApi(handler);
