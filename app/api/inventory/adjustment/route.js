import mongoose from "mongoose";
import { connectToDatabase } from "@/lib/mongodb";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { sanitizeString } from "@/lib/validate";
import { INVENTORY_STORE_VALUES, normalizeInventoryStore } from "@/lib/inventoryStores";
import { validateInventoryUnit } from "@/lib/inventoryUnitGuard";
import { adjustInventory, isAdjustmentServiceError } from "@/lib/inventoryAdjustmentService";

export const dynamic = "force-dynamic";

// POST /api/inventory/adjustment { itemId, delta, storeId?, unit?, reason?, notes?, idempotencyKey? } — MANAGER only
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

  const itemId = String(body.itemId || "").trim();
  const delta = body.delta != null ? body.delta : body.quantity;
  const reason = body.reason != null ? String(body.reason).trim().slice(0, 500) : (body.notes != null ? String(body.notes).trim().slice(0, 500) : "");

  if (!itemId) return fail("itemId is required", 400);
  if (!mongoose.isValidObjectId(itemId)) return fail("Invalid itemId: must be valid ObjectId", 400);
  if (delta == null || String(delta).trim() === "") return fail("delta is required", 400);

  // Strict finite numeric non-zero validation
  if (Array.isArray(delta) || (delta != null && typeof delta === "object") || typeof delta === "boolean") {
    return fail("delta must be a non-zero finite number", 400);
  }
  const deltaNum = Number(delta);
  if (!Number.isFinite(deltaNum) || Math.abs(deltaNum) < 1e-5) return fail("delta must be a non-zero finite number", 400);

  if (!reason || reason.length < 5) {
    return fail("A substantive reason (at least 5 characters) is mandatory for adjustments", 400, "REASON_REQUIRED");
  }

  // StoreId validation (optional for legacy items, mandatory for stores-enabled items in service)
  let storeId = null;
  const rawStoreId = body.storeId != null ? String(body.storeId).trim() : "";
  if (rawStoreId) {
    storeId = normalizeInventoryStore(rawStoreId);
    if (!storeId) {
      return fail(`Invalid storeId: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_STORE");
    }
  }

  // Idempotency-Key validation
  const headerKey = request.headers.get("idempotency-key") || request.headers.get("Idempotency-Key");
  const rawIdempotencyKey = headerKey != null && String(headerKey).trim() !== "" ? String(headerKey).trim() : (body.idempotencyKey != null ? String(body.idempotencyKey).trim() : "");
  if (!rawIdempotencyKey) return fail("Idempotency-Key is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
  const idempotencyKey = sanitizeString(rawIdempotencyKey, { maxLen: 64 });
  if (!idempotencyKey || idempotencyKey.length < 8) return fail("Idempotency-Key must be at least 8 chars", 400, "INVALID_IDEMPOTENCY_KEY");

  // Optional unit validation
  let unit = null;
  if (body.unit != null && String(body.unit).trim() !== "") {
    const unitCheck = validateInventoryUnit(body.unit, "unit");
    if (!unitCheck.ok) return fail(unitCheck.error, 400, unitCheck.code);
    unit = unitCheck.value;
  }

  try {
    const conn = await connectToDatabase();
    const result = await adjustInventory(conn, {
      itemId,
      delta: deltaNum,
      storeId,
      unit,
      reason,
      notes: reason,
      actorId: auth.payload.staffId || null,
      actorRole: auth.payload.role || null,
      idempotencyKey,
    });
    return ok(result, result.replayed ? 200 : 201);
  } catch (err) {
    if (isAdjustmentServiceError(err)) return fail(err.message, err.status, err.code);
    if (err && err.status === 400) return fail(err.message, 400, err.code || "BAD_REQUEST");
    if (err && err.status === 404) return fail(err.message, 404, err.code || "NOT_FOUND");
    if (err && err.status === 409) return fail(err.message, 409, err.code || "CONFLICT");
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    console.error("[api] inventory adjustment POST error:", err);
    return fail(err?.message || "Failed to adjust inventory", 500);
  }
}

export const POST = withApi(postHandler);
