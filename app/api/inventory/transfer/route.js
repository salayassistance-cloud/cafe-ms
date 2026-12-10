import mongoose from "mongoose";
import { connectToDatabase } from "@/lib/mongodb";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { sanitizeString } from "@/lib/validate";
import { INVENTORY_STORE_VALUES, normalizeInventoryStore } from "@/lib/inventoryStores";
import { validateInventoryUnit } from "@/lib/inventoryUnitGuard";
import { transferInventory, isTransferServiceError } from "@/lib/inventoryTransferService";

export const dynamic = "force-dynamic";

// POST /api/inventory/transfer { itemId, fromStore, toStore, quantity, unit?, notes?, idempotencyKey? } — MANAGER only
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
  const quantity = body.quantity;
  const notes = body.notes != null ? String(body.notes).trim().slice(0, 500) : "";

  if (!itemId) return fail("itemId is required", 400);
  if (!mongoose.isValidObjectId(itemId)) return fail("Invalid itemId: must be valid ObjectId", 400);
  if (quantity == null || String(quantity).trim() === "") return fail("quantity is required", 400);

  // Strict finite numeric >0 validation
  if (Array.isArray(quantity) || (quantity != null && typeof quantity === "object") || typeof quantity === "boolean") {
    return fail("quantity must be number > 0", 400);
  }
  const qtyNum = Number(quantity);
  if (!Number.isFinite(qtyNum) || qtyNum <= 0) return fail("quantity must be number > 0", 400);

  // Source store validation
  const rawFromStore = body.fromStore != null ? String(body.fromStore).trim() : "";
  if (!rawFromStore) {
    return fail("fromStore is required", 400, "FROM_STORE_REQUIRED");
  }
  const fromStore = normalizeInventoryStore(rawFromStore);
  if (!fromStore) {
    return fail(`Invalid fromStore: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_FROM_STORE");
  }

  // Destination store validation
  const rawToStore = body.toStore != null ? String(body.toStore).trim() : "";
  if (!rawToStore) {
    return fail("toStore is required", 400, "TO_STORE_REQUIRED");
  }
  const toStore = normalizeInventoryStore(rawToStore);
  if (!toStore) {
    return fail(`Invalid toStore: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_TO_STORE");
  }

  // Same store check
  if (fromStore === toStore) {
    return fail("Source and destination stores must be different", 400, "SAME_STORE_TRANSFER_PROHIBITED");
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
    const result = await transferInventory(conn, {
      itemId,
      fromStore,
      toStore,
      quantity: qtyNum,
      unit,
      notes,
      actorId: auth.payload.staffId || null,
      actorRole: auth.payload.role || null,
      idempotencyKey,
    });
    return ok(result, result.replayed ? 200 : 201);
  } catch (err) {
    if (isTransferServiceError(err)) return fail(err.message, err.status, err.code);
    if (err && err.status === 400) return fail(err.message, 400, err.code || "BAD_REQUEST");
    if (err && err.status === 404) return fail(err.message, 404, err.code || "NOT_FOUND");
    if (err && err.status === 409) return fail(err.message, 409, err.code || "CONFLICT");
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    console.error("[api] inventory transfer POST error:", err);
    return fail("Transfer could not be completed. Please retry.", 500, "TRANSFER_FAILED");
  }
}

export const POST = withApi(postHandler);
