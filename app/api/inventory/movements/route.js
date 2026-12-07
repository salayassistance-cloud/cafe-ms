import { connectToDatabase } from "@/lib/mongodb";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { serializeMovement } from "@/lib/inventoryService";
import {
  listScopedMovements,
  parseDashboardStockGroupParam,
} from "@/lib/inventoryDashboardService";
import { validateObjectId, sanitizeString, validateDateString } from "@/lib/validate";
import {
  addisYMDToUTCStart,
  addisYMDToUTCNextStart,
} from "@/lib/ethiopianCalendar";
import { INVENTORY_STORE_VALUES, normalizeInventoryStore } from "@/lib/inventoryStores";

export const dynamic = "force-dynamic";

// GET /api/inventory/movements?item=&storeId=&from=&to=&type=&stockGroup=&limit=
// Read only — MANAGER only, supports item/storeId/type/stockGroup filters + date range
async function getHandler(request) {
  const auth = await requireAuth(request, ["MANAGER"]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "inventory:read")) return fail("Forbidden: requires MANAGER", 403);

  const { searchParams } = new URL(request.url);
  const rawItem = searchParams.get("item");
  const rawFrom = searchParams.get("from");
  const rawTo = searchParams.get("to");
  const rawItemId = searchParams.get("itemId"); // alias
  const rawType = searchParams.get("type");
  const rawStoreId = searchParams.get("storeId");
  const scopeCheck = parseDashboardStockGroupParam(searchParams.get("stockGroup"));
  if (!scopeCheck.ok) return fail(scopeCheck.error, 400);

  const query = {};

  const itemId = rawItem || rawItemId;
  if (itemId) {
    const sid = sanitizeString(itemId, { maxLen: 50 });
    if (!sid || !validateObjectId(sid)) return fail("Invalid item filter: must be ObjectId", 400);
    query.item = sid;
  }

  if (rawStoreId != null && String(rawStoreId).trim() !== "") {
    const normStore = normalizeInventoryStore(rawStoreId);
    if (!normStore) {
      return fail(`Invalid storeId filter: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_STORE");
    }
    query.$or = [
      { storeId: normStore },
      { fromStore: normStore },
      { toStore: normStore },
    ];
  }

  if (rawType && rawType !== "ALL") {
    const st = sanitizeString(rawType, { maxLen: 20 }).toUpperCase();
    if (["IN", "OUT", "ADJUSTMENT"].includes(st)) {
      query.type = st;
    }
  }

  // Date range filters on createdAt — canonical Addis business-day half-open
  // [from 00:00 Addis, to next 00:00 Addis). Never server-local setHours.
  let fromDate = null;
  let toExclusive = null;
  if (rawFrom) {
    const ds = sanitizeString(rawFrom, { maxLen: 20 });
    if (!ds || !validateDateString(ds)) return fail("Invalid from date (use YYYY-MM-DD)", 400);
    fromDate = addisYMDToUTCStart(ds);
    if (!fromDate) return fail("Invalid from date (use YYYY-MM-DD)", 400);
  }
  if (rawTo) {
    const ds = sanitizeString(rawTo, { maxLen: 20 });
    if (!ds || !validateDateString(ds)) return fail("Invalid to date (use YYYY-MM-DD)", 400);
    toExclusive = addisYMDToUTCNextStart(ds);
    if (!toExclusive) return fail("Invalid to date (use YYYY-MM-DD)", 400);
  }
  if (fromDate && toExclusive && fromDate.getTime() >= toExclusive.getTime())
    return fail("from date must be before to date", 400);
  if (fromDate || toExclusive) {
    query.createdAt = {};
    if (fromDate) query.createdAt.$gte = fromDate;
    if (toExclusive) query.createdAt.$lt = toExclusive;
  }

  try {
    const conn = await connectToDatabase();
    const docs = await listScopedMovements(conn, {
      query,
      stockGroup: scopeCheck.scope,
      limit: 200,
    });
    const movements = docs.map(serializeMovement);
    return ok({ count: movements.length, movements }, 200);
  } catch (err) {
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    console.error("[api] inventory movements GET error:", err);
    return fail("Failed to load stock movements", 500);
  }
}

export const GET = withApi(getHandler);
