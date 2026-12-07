import { connectToDatabase } from "@/lib/mongodb";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { validateDateString } from "@/lib/validate";
import {
  addisYMDToUTCStart,
  addisYMDToUTCNextStart,
} from "@/lib/ethiopianCalendar";
import {
  getInventoryOverviewByScope,
  getConsumptionSummary,
  getWasteSummary,
  getFoodCostSummary,
  getTopConsumedIngredients,
  parseDashboardStockGroupParam,
} from "@/lib/inventoryDashboardService";

export const dynamic = "force-dynamic";

// GET /api/manager/inventory-dashboard?from=YYYY-MM-DD&to=YYYY-MM-DD&stockGroup=
async function getHandler(request) {
  const auth = await requireAuth(request, ["MANAGER"]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "inventory:read")) return fail("Forbidden: requires MANAGER", 403);

  const { searchParams } = new URL(request.url);
  const rawFrom = searchParams.get("from");
  const rawTo = searchParams.get("to");
  const scopeCheck = parseDashboardStockGroupParam(searchParams.get("stockGroup"));
  if (!scopeCheck.ok) return fail(scopeCheck.error, 400);

  let from = null;
  let to = null;

  // Canonical Addis business-day half-open [from 00:00, to next 00:00).
  // `to` is exclusive (next Addis midnight). Never server-local setHours.
  if (rawFrom) {
    const v = validateDateString(rawFrom);
    if (!v) return fail("Invalid from date (use YYYY-MM-DD)", 400);
    from = addisYMDToUTCStart(v);
    if (!from) return fail("Invalid from date (use YYYY-MM-DD)", 400);
  }
  if (rawTo) {
    const v = validateDateString(rawTo);
    if (!v) return fail("Invalid to date (use YYYY-MM-DD)", 400);
    to = addisYMDToUTCNextStart(v);
    if (!to) return fail("Invalid to date (use YYYY-MM-DD)", 400);
  }
  if (from && to && from.getTime() >= to.getTime())
    return fail("from date must be before to date", 400);

  try {
    const conn = await connectToDatabase();
    const scope = scopeCheck.scope;
    const [overviewByScope, consumption, waste, foodCost, topIngredients] = await Promise.all([
      getInventoryOverviewByScope(conn),
      getConsumptionSummary(conn, { from, to, stockGroup: scope }),
      getWasteSummary(conn, { from, to, stockGroup: scope }),
      getFoodCostSummary(conn, { from, to, stockGroup: scope }),
      getTopConsumedIngredients(conn, { from, to, stockGroup: scope }),
    ]);
    const overview = overviewByScope[scope];

    return ok({ overview, overviewByScope, scope, consumption, waste, foodCost, topIngredients }, 200);
  } catch (err) {
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    console.error("[api] inventory-dashboard error:", err);
    return fail("Failed to load inventory dashboard", 500);
  }
}

export const GET = withApi(getHandler);
