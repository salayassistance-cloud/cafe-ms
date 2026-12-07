import { connectToDatabase } from "@/lib/mongodb";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { validateObjectId, sanitizeString } from "@/lib/validate";
import { enableItemStores, isStoreEnablementError } from "@/lib/inventoryStoreEnablementService";

export const dynamic = "force-dynamic";

// POST /api/inventory/items/[id]/enable-stores
// Converts a legacy inventory item (stores: null) into a store-enabled item (OD-02) — MANAGER only
async function postHandler(request, { params }) {
  const auth = await requireAuth(request, ["MANAGER"]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "inventory:mutate")) return fail("Forbidden: requires MANAGER role with inventory:mutate permission", 403);

  const { id } = await params;
  const sanitizedId = sanitizeString(id, { maxLen: 50 });
  if (!sanitizedId || !validateObjectId(sanitizedId)) return fail("Invalid inventory item id", 400);

  try {
    const headerKey = request.headers.get("idempotency-key") || request.headers.get("Idempotency-Key");
    const rawIdempotencyKey = headerKey != null && String(headerKey).trim() !== "" ? String(headerKey).trim() : "";
    const idempotencyKey = rawIdempotencyKey ? sanitizeString(rawIdempotencyKey, { maxLen: 64 }) : null;

    const conn = await connectToDatabase();
    const result = await enableItemStores(conn, {
      itemId: sanitizedId,
      actorId: auth.payload.staffId || null,
      actorRole: auth.payload.role || null,
      idempotencyKey,
    });
    return ok({
      item: result.item,
      replayed: !!result.replayed,
      message: result.message || (result.replayed ? "Multi-store tracking is already enabled (idempotent recovery)" : "Multi-store tracking enabled successfully"),
    }, 200);
  } catch (err) {
    if (isStoreEnablementError(err)) {
      return fail(err.message, err.status, err.code, err.details);
    }
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    console.error("[api] inventory items enable-stores POST error:", err);
    return fail(err?.message || "Failed to enable store tracking on inventory item", 500);
  }
}

export const POST = withApi(postHandler);
