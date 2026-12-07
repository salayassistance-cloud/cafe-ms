import mongoose from "mongoose";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import { adjustStock, InventoryBalanceError } from "@/lib/inventoryBalanceWriter";
import { INVENTORY_STORE_VALUES, normalizeInventoryStore } from "@/lib/inventoryStores";
import { validateInventoryUnit } from "@/lib/inventoryUnitGuard";

export class AdjustmentServiceError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.name = "AdjustmentServiceError";
    this.status = status;
    this.code = code;
    this._isAdjustmentServiceError = true;
  }
}

export function isAdjustmentServiceError(err) {
  return !!err && (err instanceof AdjustmentServiceError || err._isAdjustmentServiceError === true);
}

export function isIdempotencyDuplicateKeyError(err) {
  if (!err || err.code !== 11000) return false;
  const kp = err.keyPattern;
  if (kp && typeof kp === "object" && Object.prototype.hasOwnProperty.call(kp, "idempotencyKey")) return true;
  const kv = err.keyValue;
  if (kv && typeof kv === "object" && Object.prototype.hasOwnProperty.call(kv, "idempotencyKey")) return true;
  const msg = String(err.message || err.errmsg || "");
  if (/index:\s*idempotencyKey/i.test(msg)) return true;
  if (/duplicate key.*idempotencyKey/i.test(msg)) return true;
  if (/E11000.*idempotencyKey/i.test(msg)) return true;
  return false;
}

export function isSameAdjustmentPayload(existing, payload) {
  const { itemId, delta, storeId, unit } = payload;
  const sameItem = String(existing.item) === String(itemId);
  const sameQty = Math.abs(Number(existing.quantity) - Number(delta)) < 1e-5;
  let sameStore = true;
  if (storeId !== undefined && storeId !== null) {
    const existingStore = existing.storeId ? String(existing.storeId).trim().toUpperCase() : null;
    const expectedStore = String(storeId).trim().toUpperCase();
    sameStore = existingStore === expectedStore;
  } else {
    sameStore = existing.storeId == null;
  }
  let sameUnit = true;
  if (unit && existing.unit) {
    sameUnit = String(existing.unit).trim().toLowerCase() === String(unit).trim().toLowerCase();
  }
  return sameItem && sameQty && sameStore && sameUnit;
}

export async function adjustInventory(conn, payload) {
  const { itemId, delta, storeId, unit, reason, notes, actorId, actorRole, idempotencyKey } = payload || {};

  const sid = String(itemId || "").trim();
  if (!sid || !mongoose.isValidObjectId(sid)) {
    throw new AdjustmentServiceError("Invalid itemId: must be valid ObjectId", 400, "INVALID_ITEM_ID");
  }

  // Strict finite non-zero numeric validation for delta
  if (Array.isArray(delta) || (delta != null && typeof delta === "object") || typeof delta === "boolean") {
    throw new AdjustmentServiceError("delta must be a non-zero finite number", 400, "INVALID_DELTA");
  }
  const deltaNum = Number(delta);
  if (!Number.isFinite(deltaNum) || Math.abs(deltaNum) < 1e-5) {
    throw new AdjustmentServiceError("delta must be a non-zero finite number", 400, "INVALID_DELTA");
  }

  const effectiveReason = String(reason || notes || "").trim();
  if (!effectiveReason || effectiveReason.length < 5) {
    throw new AdjustmentServiceError("A substantive reason (at least 5 characters) is mandatory for adjustments", 400, "REASON_REQUIRED");
  }

  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new AdjustmentServiceError("Idempotency-Key is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
  }
  const trimmedKey = idempotencyKey.trim();

  let actorOid = null;
  if (actorId && mongoose.isValidObjectId(String(actorId))) {
    actorOid = new mongoose.Types.ObjectId(String(actorId));
  }
  const normalizedRole = actorRole ? String(actorRole).trim().toUpperCase() : null;
  const allowedRoles = ["WAITER", "KITCHEN", "BARISTA", "MANAGER"];
  const auditRole = allowedRoles.includes(normalizedRole) ? normalizedRole : null;

  // Fast pre-transaction replay check
  const StockMovementForCheck = getStockMovementModel(conn);
  const existingForIdempotency = await StockMovementForCheck.findOne({
    idempotencyKey: trimmedKey,
  }).lean();

  if (existingForIdempotency) {
    if (existingForIdempotency.type !== "ADJUSTMENT" && existingForIdempotency.reason !== "Correction") {
      throw new AdjustmentServiceError("Idempotency-Key already used for a different operation type", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH");
    }
    const same = isSameAdjustmentPayload(existingForIdempotency, {
      itemId: sid,
      delta: deltaNum,
      storeId,
      unit,
    });
    if (!same) {
      throw new AdjustmentServiceError("Idempotency-Key already used with different payload", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH");
    }

    return {
      itemId: String(existingForIdempotency.item),
      delta: Number(existingForIdempotency.quantity),
      storeId: existingForIdempotency.storeId || null,
      movementId: String(existingForIdempotency._id),
      replayed: true,
    };
  }

  // Bounded retry loop for transient transaction conflicts
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await conn.startSession();
    try {
      session.startTransaction();

      const InventoryItem = getInventoryItemModel(conn);
      const item = await InventoryItem.findById(sid).session(session).select("_id name status unit currentStock reservedStock stores").lean();
      if (!item) {
        try { await session.abortTransaction(); } catch {}
        throw new AdjustmentServiceError("Inventory item not found", 404, "ITEM_NOT_FOUND");
      }
      if (item.status && String(item.status).toLowerCase() === "inactive") {
        try { await session.abortTransaction(); } catch {}
        throw new AdjustmentServiceError("Cannot adjust inactive item", 400, "INACTIVE_ITEM");
      }

      // Unit check if provided
      if (unit) {
        const unitCheck = validateInventoryUnit(unit, "unit");
        if (!unitCheck.ok) {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError(unitCheck.error, 400, unitCheck.code);
        }
        if (item.unit && String(item.unit).trim().toLowerCase() !== String(unit).trim().toLowerCase()) {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError(`unit mismatch: item unit is ${item.unit}`, 400, "UNIT_MISMATCH");
        }
      }
      const movementUnit = unit ? String(unit).trim() : (item.unit ? String(item.unit).trim() : null);

      // Store validation & resolution
      let targetStoreId = null;
      let expectedGeneration = undefined;
      if (item.stores != null) {
        if (!storeId || String(storeId).trim() === "") {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError("storeId is required for stores-enabled item", 400, "STORE_REQUIRED");
        }
        const norm = normalizeInventoryStore(storeId);
        if (!norm) {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError(`Invalid storeId: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_STORE");
        }
        targetStoreId = norm;
        const storeData = item.stores[targetStoreId];
        if (!storeData) {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError(`Store ${targetStoreId} not initialized on item`, 400, "STORE_NOT_INITIALIZED");
        }
        expectedGeneration = Number(storeData.generation) || 0;

        // If decreasing stock, verify onHand + delta >= reserved
        const onHand = Number(storeData.onHand) || 0;
        const reserved = Number(storeData.reserved) || 0;
        if (deltaNum < 0 && (onHand + deltaNum) < reserved - 1e-5) {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError(
            `Adjustment would cause onHand (${onHand + deltaNum}) to fall below reserved (${reserved}) in store ${targetStoreId}`,
            400,
            "INSUFFICIENT_STOCK"
          );
        }
      } else {
        // LEGACY item
        if (storeId != null && String(storeId).trim() !== "") {
          const norm = normalizeInventoryStore(storeId);
          if (!norm) {
            try { await session.abortTransaction(); } catch {}
            throw new AdjustmentServiceError(`Invalid storeId: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_STORE");
          }
        }
        targetStoreId = null;
        const current = Number(item.currentStock) || 0;
        const reserved = Number(item.reservedStock) || 0;
        if (deltaNum < 0 && (current + deltaNum) < reserved - 1e-5) {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError(
            `Adjustment would cause stock (${current + deltaNum}) to fall below reserved (${reserved})`,
            400,
            "INSUFFICIENT_STOCK"
          );
        }
      }

      // Capture before stock for audit
      const beforeStock = Number(item.currentStock) || 0;
      const afterStock = beforeStock + deltaNum;

      // Call canonical adjustStock gateway
      let adjustRes;
      try {
        adjustRes = await adjustStock(conn, {
          itemId: sid,
          storeId: targetStoreId,
          delta: deltaNum,
          expectedGeneration,
          reason: effectiveReason,
          actorId: actorOid,
          idempotencyKey: trimmedKey,
          session,
        });
      } catch (err) {
        if (err instanceof InventoryBalanceError || err?.name === "InventoryBalanceError") {
          try { await session.abortTransaction(); } catch {}
          throw new AdjustmentServiceError(err.message, err.status || 400, err.code);
        }
        throw err;
      }

      if (adjustRes.skipped) {
        await session.commitTransaction();
        return {
          itemId: sid,
          delta: deltaNum,
          storeId: targetStoreId,
          movementId: String(adjustRes.movementId),
          replayed: true,
        };
      }

      // Update unit on movement if unit is specified and not yet set
      if (movementUnit && adjustRes.movementId) {
        const StockMovement = getStockMovementModel(conn);
        await StockMovement.updateOne(
          { _id: adjustRes.movementId },
          { $set: { unit: movementUnit } },
          { session }
        );
      }

      // Record audit trail inside same transaction
      let auditCorrelationId = null;
      if (mongoose.isValidObjectId(trimmedKey)) {
        auditCorrelationId = trimmedKey;
      } else if (adjustRes.movementId && mongoose.isValidObjectId(String(adjustRes.movementId))) {
        auditCorrelationId = String(adjustRes.movementId);
      }

      try {
        await createInventoryAudit(
          conn,
          {
            itemId: sid,
            action: "STOCK_ADJUSTED",
            actorId: actorOid ? String(actorOid) : null,
            actorRole: auditRole,
            quantityDelta: Math.abs(deltaNum),
            beforeStock,
            afterStock,
            reason: `${effectiveReason} (${targetStoreId || "inventory"})`,
            correlationId: auditCorrelationId,
          },
          { session }
        );
      } catch (auditErr) {
        console.warn("[adjustInventory] Audit log non-critical warning:", auditErr?.message);
      }

      await session.commitTransaction();

      return {
        itemId: sid,
        delta: deltaNum,
        storeId: targetStoreId,
        movementId: String(adjustRes.movementId),
        replayed: false,
      };
    } catch (err) {
      try { await session.abortTransaction(); } catch {}

      if (isAdjustmentServiceError(err)) {
        throw err;
      }

      if (isIdempotencyDuplicateKeyError(err)) {
        const StockMovement = getStockMovementModel(conn);
        const raced = await StockMovement.findOne({
          idempotencyKey: trimmedKey,
        }).lean();
        if (raced) {
          const same = isSameAdjustmentPayload(raced, {
            itemId: sid,
            delta: deltaNum,
            storeId: targetStoreId,
            unit,
          });
          if (!same) {
            throw new AdjustmentServiceError("Idempotency-Key already used with different payload", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH");
          }
          return {
            itemId: String(raced.item),
            delta: Number(raced.quantity),
            storeId: raced.storeId || null,
            movementId: String(raced._id),
            replayed: true,
          };
        }
      }

      const isTransient =
        err?.hasErrorLabel?.("TransientTransactionError") ||
        /WriteConflict/i.test(err?.message || "") ||
        err?.code === 112;

      if (isTransient && attempt < 2) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }

      throw new AdjustmentServiceError(err.message || "Failed to adjust inventory", 500, "ADJUSTMENT_FAILED");
    } finally {
      await session.endSession();
    }
  }

  throw new AdjustmentServiceError("Concurrent adjustment conflict, please retry", 409, "CONCURRENT_CONFLICT");
}
