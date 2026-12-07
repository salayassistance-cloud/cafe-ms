import { connectToDatabase } from "@/lib/mongodb";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { requireAuth } from "@/lib/security";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import {
  STATION_WORKSPACE_ROLES,
  resolveStationScope,
} from "@/lib/stationScope";
import { serializeStationInventoryItem } from "@/lib/stationProjection";
import {
  parseStationPageLimit,
  decodeStationCursor,
  buildIdCursorFilter,
  buildStationPage,
} from "@/lib/stationPagination";

export const dynamic = "force-dynamic";

// GET /api/station/inventory?limit=&cursor= — station roles only.
//
// Scope is derived from the authenticated LIVE Staff role, never from the
// request. A station user cannot request another station, ALL, UNASSIGNED or
// EXTRA by changing the URL:
//   KITCHEN   -> stockGroup KITCHEN
//   BARISTA   -> stockGroup BARISTA
//   HOT_DRINK -> stockGroup JEBENA
//
// The projection is operational-only (no cost/supplier/financial fields) and
// pagination is `_id`-descending with an opaque cursor. No mutation is routed
// here; inventory writes remain Manager-only (OD-3).
const STATION_INVENTORY_SELECT =
  "name category stockGroup unit currentStock reservedStock minimumStock status stores";

async function handler(request) {
  const auth = await requireAuth(request, STATION_WORKSPACE_ROLES);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);

  const scope = resolveStationScope(auth.payload?.role);
  if (!scope) return fail("Forbidden", 403);

  const { searchParams } = new URL(request.url);

  const limitResult = parseStationPageLimit(searchParams.get("limit"));
  if (!limitResult.ok) return fail(limitResult.error, 400, limitResult.code);

  const cursorResult = decodeStationCursor(searchParams.get("cursor"));
  if (!cursorResult.ok) return fail(cursorResult.error, 400, cursorResult.code);

  // Client-supplied station/stockGroup/role/actor query parameters are
  // intentionally never read. EXTRA and UNASSIGNED can never match this query.
  const query = { stockGroup: scope.stockGroup };
  if (cursorResult.id) Object.assign(query, buildIdCursorFilter(cursorResult.id));

  try {
    const conn = await connectToDatabase();
    const InventoryItem = getInventoryItemModel(conn);

    const docs = await InventoryItem.find(query)
      .select(STATION_INVENTORY_SELECT)
      .sort({ _id: -1 })
      .limit(limitResult.limit + 1)
      .lean();

    const page = buildStationPage(docs, limitResult.limit);

    // Defense in depth: the query already enforces the group, and this guard
    // guarantees a null/EXTRA/unknown document can never be projected.
    const items = page.items
      .filter((doc) => doc && doc.stockGroup === scope.stockGroup)
      .map(serializeStationInventoryItem)
      .filter(Boolean);

    return ok(
      {
        items,
        count: items.length,
        pageInfo: {
          limit: limitResult.limit,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        },
      },
      200
    );
  } catch (err) {
    if (isDbError(err)) {
      return fail("Database connection error. Please retry shortly.", 503);
    }
    console.error("[api] station inventory GET error:", err);
    return fail("Failed to load station inventory", 500);
  }
}

export const GET = withApi(handler);
