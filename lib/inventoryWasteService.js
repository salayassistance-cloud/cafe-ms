import mongoose from "mongoose";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import { adjustStock, InventoryBalanceError } from "@/lib/inventoryBalanceWriter";
import { INVENTORY_STORE_VALUES, normalizeInventoryStore } from "@/lib/inventoryStores";
import { validateInventoryUnit } from "@/lib/inventoryUnitGuard";

export class WasteServiceError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.name = "WasteServiceError";
    this.status = status;
    this.code = code;
    this._isWasteServiceError = true;
  }
}

export function isWasteServiceError(err) {
  return !!err && (err instanceof WasteServiceError || err._isWasteServiceError === true);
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

export function isSameWastePayload(existing, payload) {
  const { itemId, quantity, storeId, unit } = payload;
  const sameItem = String(existing.item) === String(itemId);
  const sameQty = Math.abs(Math.abs(Number(existing.quantity)) - Math.abs(Number(quantity))) < 1e-5;
  let sameStore = true;
  if (storeId !== undefined && storeId !== null) {
    const existingStore = existing.storeId ? String(existing.storeId).trim().toUpperCase() : null;
    const expectedStore = String(storeId).trim().toUpperCase();
    sameStore = existingStore === expectedStore;
  }
  let sameUnit = true;
  if (unit && existing.unit) {
    sameUnit = String(existing.unit).trim().toLowerCase() === String(unit).trim().toLowerCase();
  }
  return sameItem && sameQty && sameStore && sameUnit;
}

export async function createWasteMovement(conn, payload) {
  const { itemId, quantity, storeId, unit, notes, actorId, actorRole, idempotencyKey } = payload || {};
  const sid = String(itemId || "").trim();
  if (!sid || !mongoose.isValidObjectId(sid)) {
    throw new WasteServiceError("Invalid itemId: must be valid ObjectId", 400, "INVALID_ITEM_ID");
  }

  // Strict finite numeric >0 validation
  if (Array.isArray(quantity) || (quantity != null && typeof quantity === "object") || typeof quantity === "boolean") {
    throw new WasteServiceError("quantity must be number > 0", 400, "INVALID_QUANTITY");
  }
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new WasteServiceError("quantity must be number > 0", 400, "INVALID_QUANTITY");
  }

  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new WasteServiceError("Idempotency-Key is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
  }
  const trimmedKey = idempotencyKey.trim();

  let actorOid = null;
  if (actorId && mongoose.isValidObjectId(String(actorId))) {
    actorOid = new mongoose.Types.ObjectId(String(actorId));
  }
  const normalizedRole = actorRole ? String(actorRole).trim().toUpperCase() : null;
  const allowedRoles = ["WAITER", "KITCHEN", "BARISTA", "MANAGER"];
  const auditRole = allowedRoles.includes(normalizedRole) ? normalizedRole : null;

  // Fast pre-transaction replay check outside transaction
  const StockMovementForCheck = getStockMovementModel(conn);
  const existingForIdempotency = await StockMovementForCheck.findOne({ idempotencyKey: trimmedKey, reason: "Waste" }).lean();
  if (existingForIdempotency) {
    const same = isSameWastePayload(existingForIdempotency, { itemId: sid, quantity: qty, storeId, unit });
    if (!same) {
      throw new WasteServiceError("Idempotency-Key already used with different payload", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH");
    }
    return {
      itemId: String(existingForIdempotency.item),
      quantity: Number(existingForIdempotency.quantity),
      reason: "Waste",
      storeId: existingForIdempotency.storeId || null,
      movementId: String(existingForIdempotency._id),
      replayed: true,
    };
  }

  // Bounded retry for TransientTransactionError only (max 2 retries)
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await conn.startSession();
    try {
      session.startTransaction();

      const InventoryItem = getInventoryItemModel(conn);
      const item = await InventoryItem.findById(sid).session(session).select("_id name status unit currentStock reservedStock stores").lean();
      if (!item) {
        try { await session.abortTransaction(); } catch {}
        throw new WasteServiceError("Inventory item not found", 404, "ITEM_NOT_FOUND");
      }
      if (item.status && String(item.status).toLowerCase() === "inactive") {
        try { await session.abortTransaction(); } catch {}
        throw new WasteServiceError("Cannot waste inactive item", 400, "INACTIVE_ITEM");
      }

      // Unit check if provided
      if (unit) {
        const unitCheck = validateInventoryUnit(unit, "unit");
        if (!unitCheck.ok) {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError(unitCheck.error, 400, unitCheck.code);
        }
        if (item.unit && String(item.unit).trim().toLowerCase() !== String(unit).trim().toLowerCase()) {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError(`unit mismatch: item unit is ${item.unit}`, 400, "UNIT_MISMATCH");
        }
      }
      const movementUnit = unit ? String(unit).trim() : (item.unit ? String(item.unit).trim() : null);

      // Store validation & resolution
      let targetStoreId = null;
      let expectedGeneration = undefined;
      if (item.stores != null) {
        if (!storeId || String(storeId).trim() === "") {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError("storeId is required for stores-enabled item", 400, "STORE_REQUIRED");
        }
        const norm = normalizeInventoryStore(storeId);
        if (!norm) {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError(`Invalid storeId: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_STORE");
        }
        targetStoreId = norm;
        const storeData = item.stores[targetStoreId];
        if (!storeData) {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError(`Store ${targetStoreId} not initialized on item`, 400, "STORE_NOT_INITIALIZED");
        }
        expectedGeneration = Number(storeData.generation) || 0;

        // Check available stock (onHand - reserved >= qty)
        const onHand = Number(storeData.onHand) || 0;
        const reserved = Number(storeData.reserved) || 0;
        const available = Math.max(0, onHand - reserved);
        if (available < qty) {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError(`Insufficient available stock in store ${targetStoreId}: available ${available}, requested ${qty}`, 400, "INSUFFICIENT_STOCK");
        }
      } else {
        // LEGACY item
        if (storeId != null && String(storeId).trim() !== "") {
          const norm = normalizeInventoryStore(storeId);
          if (!norm) {
            try { await session.abortTransaction(); } catch {}
            throw new WasteServiceError(`Invalid storeId: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_STORE");
          }
        }
        targetStoreId = null;
        const current = Number(item.currentStock) || 0;
        const reserved = Number(item.reservedStock) || 0;
        const available = Math.max(0, current - reserved);
        if (available < qty) {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError(`Insufficient available stock: available ${available}, requested ${qty}`, 400, "INSUFFICIENT_STOCK");
        }
      }

      // Capture before stock snapshot for audit inside transaction
      const beforeDocForAudit = await InventoryItem.findById(sid).session(session).select("currentStock").lean();
      const beforeStockAudit = beforeDocForAudit ? Number(beforeDocForAudit.currentStock) : null;
      const auditReason = String(notes || "").trim().slice(0, 500) || `Waste deduction from ${targetStoreId || "inventory"}`;

      // Call canonical adjustStock gateway with negative delta
      let adjustRes;
      try {
        adjustRes = await adjustStock(conn, {
          itemId: sid,
          storeId: targetStoreId,
          delta: -qty,
          expectedGeneration,
          reason: auditReason.length >= 5 ? auditReason : `Waste: ${auditReason}`,
          actorId: actorOid,
          idempotencyKey: trimmedKey,
          session,
        });
      } catch (err) {
        if (err instanceof InventoryBalanceError || err?.name === "InventoryBalanceError") {
          try { await session.abortTransaction(); } catch {}
          throw new WasteServiceError(err.message, err.status || 400, err.code);
        }
        throw err;
      }

      if (adjustRes.skipped) {
        // Idempotent replay inside transaction detected by gateway
        await session.commitTransaction();
        const StockMovement = getStockMovementModel(conn);
        const existingMov = await StockMovement.findById(adjustRes.movementId).lean();
        return {
          itemId: sid,
          quantity: qty,
          reason: "Waste",
          storeId: existingMov?.storeId || targetStoreId,
          movementId: String(adjustRes.movementId),
          replayed: true,
        };
      }

      // Reclassify StockMovement to OUT / Waste inside same session
      const StockMovement = getStockMovementModel(conn);
      await StockMovement.updateOne(
        { _id: adjustRes.movementId },
        {
          $set: {
            type: "OUT",
            quantity: qty,
            reason: "Waste",
            storeId: targetStoreId || null,
            notes: auditReason,
            unit: movementUnit,
            createdBy: actorOid,
          },
        },
        { session }
      );

      // Audit trail — WASTE inside same transaction
      const afterStockAudit = beforeStockAudit != null && Number.isFinite(beforeStockAudit) ? beforeStockAudit - qty : null;
      try {
        await createInventoryAudit(
          conn,
          {
            itemId: sid,
            action: "WASTE",
            actorId: actorOid ? String(actorOid) : null,
            actorRole: auditRole,
            quantityDelta: qty,
            beforeStock: Number.isFinite(beforeStockAudit) ? beforeStockAudit : null,
            afterStock: Number.isFinite(afterStockAudit) ? afterStockAudit : null,
            unit: movementUnit,
            reason: auditReason,
            correlationId: String(adjustRes.movementId),
          },
          { session }
        );
      } catch (auditErr) {
        try { await session.abortTransaction(); } catch {}
        throw auditErr;
      }

      await session.commitTransaction();

      return {
        itemId: sid,
        quantity: qty,
        reason: "Waste",
        storeId: targetStoreId,
        movementId: String(adjustRes.movementId),
      };
    } catch (err) {
      if (isWasteServiceError(err)) {
        try { await session.abortTransaction(); } catch {}
        throw err;
      }
      const hasUnknownLabel =
        (typeof err.hasErrorLabel === "function" && err.hasErrorLabel("UnknownTransactionCommitResult")) ||
        (Array.isArray(err.errorLabels) && err.errorLabels.includes("UnknownTransactionCommitResult"));
      const isBusinessError = err && (err.status === 400 || err.status === 404 || err.status === 409);
      const hasTransientLabel =
        !isBusinessError &&
        !hasUnknownLabel &&
        ((typeof err.hasErrorLabel === "function" && err.hasErrorLabel("TransientTransactionError")) ||
          (Array.isArray(err.errorLabels) && err.errorLabels.includes("TransientTransactionError")) ||
          err.code === 112 ||
          err.code === 251);

      const isIdempotencyDup = isIdempotencyDuplicateKeyError(err);

      if (isIdempotencyDup) {
        try { await session.abortTransaction(); } catch {}
        const StockMovementForDup = getStockMovementModel(conn);
        const existing = await StockMovementForDup.findOne({ idempotencyKey: trimmedKey, reason: "Waste" }).lean();
        if (existing) {
          if (!isSameWastePayload(existing, { itemId: sid, quantity: qty, storeId, unit })) {
            throw new WasteServiceError("Idempotency-Key already used with different payload", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH");
          }
          return {
            itemId: String(existing.item),
            quantity: Number(existing.quantity),
            reason: "Waste",
            storeId: existing.storeId || null,
            movementId: String(existing._id),
            replayed: true,
          };
        }
        if (hasUnknownLabel) {
          throw new WasteServiceError("Waste status unknown — retry with the same Idempotency-Key to confirm.", 503);
        }
        if (hasTransientLabel && attempt < 2) {
          try { await new Promise((r) => setTimeout(r, 20)); } catch {}
        } else {
          throw new WasteServiceError("Idempotency-Key already used", 409);
        }
      } else {
        try { await session.abortTransaction(); } catch {}
        if (hasUnknownLabel) {
          throw new WasteServiceError("Waste status unknown — retry with the same Idempotency-Key to confirm.", 503);
        }
        if (hasTransientLabel && attempt < 2) {
          try { await new Promise((r) => setTimeout(r, 20)); } catch {}
        } else {
          throw err;
        }
      }
    } finally {
      try { await session.endSession(); } catch {}
    }
  }
  const retryErr = new Error("Failed to record waste after retry");
  retryErr.status = 409;
  throw retryErr;
}
