import { connectToDatabase } from "@/lib/mongodb";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { validateInventoryItemCreate } from "@/lib/inventoryValidation";
import { serializeInventoryItem } from "@/lib/inventoryService";
import { sanitizeString } from "@/lib/validate";
import { normalizeStockGroup } from "@/lib/inventoryCategories";

export const dynamic = "force-dynamic";

// GET /api/inventory/items?category=&stockGroup=&status=&q=&storeMode=&page=&limit=
// List inventory items — MANAGER only, supports category/status/search/storeMode filters and bounded pagination
async function getHandler(request) {
  const auth = await requireAuth(request, ["MANAGER"]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "inventory:read")) return fail("Forbidden: requires MANAGER", 403);

  const { searchParams } = new URL(request.url);
  const rawCategory = searchParams.get("category");
  const rawStockGroup = searchParams.get("stockGroup");
  const rawStatus = searchParams.get("status");
  const rawQuery = searchParams.get("q") ?? searchParams.get("search");
  const rawStoreMode = searchParams.get("storeMode");
  const rawPage = searchParams.get("page");
  const rawLimit = searchParams.get("limit");

  const query = {};
  if (rawCategory) {
    const cat = sanitizeString(rawCategory, { maxLen: 100, allowEmpty: true });
    if (cat) query.category = cat;
  }
  if (rawStockGroup) {
    const group = normalizeStockGroup(rawStockGroup);
    if (!group) return fail(`Invalid stockGroup filter: ${rawStockGroup}`, 400);
    query.stockGroup = group;
  }
  if (rawStatus) {
    const st = String(rawStatus).trim();
    const allowed = ["In Stock", "Low Stock", "Out Of Stock"];
    if (allowed.includes(st)) query.status = st;
    else if (st.length > 0) return fail(`Invalid status filter: ${st}`, 400);
  }
  if (rawQuery != null && String(rawQuery).trim() !== "") {
    const q = sanitizeString(rawQuery, { maxLen: 100, allowEmpty: true });
    if (q) {
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      query.name = { $regex: escaped, $options: "i" };
    }
  }
  if (rawStoreMode != null && String(rawStoreMode).trim() !== "") {
    const mode = String(rawStoreMode).trim().toUpperCase();
    if (mode === "ENABLED") query.stores = { $ne: null };
    else if (mode === "LEGACY") query.stores = null;
    else if (mode !== "ALL") return fail(`Invalid storeMode filter: ${rawStoreMode}`, 400);
  }

  let page = 1;
  if (rawPage != null && String(rawPage).trim() !== "") {
    const parsedPage = Number(rawPage);
    if (!Number.isInteger(parsedPage) || parsedPage < 1) {
      return fail("page must be an integer >= 1", 400);
    }
    page = parsedPage;
  }

  let limit = 200;
  if (rawLimit != null && String(rawLimit).trim() !== "") {
    const parsedLimit = Number(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
      return fail("limit must be an integer between 1 and 200", 400);
    }
    limit = parsedLimit;
  }

  try {
    const conn = await connectToDatabase();
    const InventoryItem = getInventoryItemModel(conn);
    const skip = (page - 1) * limit;
    const [totalCount, docs] = await Promise.all([
      InventoryItem.countDocuments(query),
      InventoryItem.find(query)
        .select("name category stockGroup stockAccess stores unit currentStock reservedStock minimumStock cost supplier status createdAt updatedAt")
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);
    const items = docs.map(serializeInventoryItem);
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    return ok(
      {
        count: items.length,
        totalCount,
        page,
        limit,
        totalPages,
        hasMore: page * limit < totalCount,
        items,
      },
      200
    );
  } catch (err) {
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    console.error("[api] inventory items GET error:", err);
    return fail("Failed to load inventory items", 500);
  }
}

// POST /api/inventory/items
// Create inventory item — MANAGER only, requires name, category, unit
async function postHandler(request) {
  const auth = await requireAuth(request, ["MANAGER"]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "inventory:mutate")) return fail("Forbidden: requires MANAGER", 403);

  const len = request.headers.get("content-length");
  if (len && Number(len) > 50 * 1024) return fail("Payload too large", 413);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail("Invalid request body: expected JSON object", 400);
  }

  const validated = validateInventoryItemCreate(body);
  if (!validated.ok && validated.error) return fail(validated.error, 400, validated.code);
  if (!validated.ok) return fail("Validation failed", 400);

  const conn = await connectToDatabase();
  const session = await conn.startSession();
  try {
    session.startTransaction();
    const InventoryItem = getInventoryItemModel(conn);
    const doc = new InventoryItem(validated.data);
    await doc.save({ session });

    // H7.2 audit trail — via shared service (server-side validation, actor from session, atomic with item)
    try {
      await createInventoryAudit(
        conn,
        {
          itemId: String(doc._id),
          action: "ITEM_CREATED",
          actorId: auth.payload.staffId || null,
          actorRole: auth.payload.role || null,
          quantityDelta: Number(doc.currentStock) || 0,
          beforeStock: null,
          afterStock: Number(doc.currentStock) || 0,
          reason: `Created ${doc.name} (${doc.category})`,
          correlationId: null,
          beforeSnapshot: null,
          afterSnapshot: {
            name: doc.name,
            category: doc.category,
            stockGroup: doc.stockGroup || null,
            stores: doc.stores ? (doc.stores.toObject ? doc.stores.toObject() : doc.stores) : null,
            unit: doc.unit,
            currentStock: Number(doc.currentStock) || 0,
            minimumStock: Number(doc.minimumStock) || 0,
            cost: Number(doc.cost) || 0,
            status: doc.status,
          },
        },
        { session }
      );
    } catch (auditErr) {
      // Do not claim success if audit failed — abort transaction
      try {
        await session.abortTransaction();
      } catch {}
      throw auditErr;
    }

    await session.commitTransaction();
    return ok({ item: serializeInventoryItem(doc) }, 201);
  } catch (err) {
    try {
      await session.abortTransaction();
    } catch {}
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    if (err && err.code === 11000) return fail("Inventory item already exists", 409);
    console.error("[api] inventory items POST error:", err);
    return fail(err?.message || "Failed to create inventory item", 500);
  } finally {
    try {
      await session.endSession();
    } catch {}
  }
}

export const GET = withApi(getHandler);
export const POST = withApi(postHandler);
