import mongoose from "mongoose";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import { transferStock, InventoryBalanceError } from "@/lib/inventoryBalanceWriter";
import { INVENTORY_STORE_VALUES, normalizeInventoryStore } from "@/lib/inventoryStores";
import { validateInventoryUnit } from "@/lib/inventoryUnitGuard";

export class TransferServiceError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.name = "TransferServiceError";
    this.status = status;
    this.code = code;
    this._isTransferServiceError = true;
  }
}

export function isTransferServiceError(err) {
  return !!err && (err instanceof TransferServiceError || err._isTransferServiceError === true);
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

export function isSameTransferPayload(existing, payload) {
  const { itemId, quantity, fromStore, toStore, unit } = payload;
  const sameItem = String(existing.item) === String(itemId);
  const sameQty = Math.abs(Math.abs(Number(existing.quantity)) - Math.abs(Number(quantity))) < 1e-5;
  const sameFrom = String(existing.fromStore || "").trim().toUpperCase() === String(fromStore || "").trim().toUpperCase();
  const sameTo = String(existing.toStore || "").trim().toUpperCase() === String(toStore || "").trim().toUpperCase();
  let sameUnit = true;
  if (unit && existing.unit) {
    sameUnit = String(existing.unit).trim().toLowerCase() === String(unit).trim().toLowerCase();
  }
  return sameItem && sameQty && sameFrom && sameTo && sameUnit;
}

export async function transferInventory(conn, payload) {
  const { itemId, fromStore, toStore, quantity, unit, notes, actorId, actorRole, idempotencyKey } = payload || {};

  const sid = String(itemId || "").trim();
  if (!sid || !mongoose.isValidObjectId(sid)) {
    throw new TransferServiceError("Invalid itemId: must be valid ObjectId", 400, "INVALID_ITEM_ID");
  }

  // Strict finite numeric >0 validation
  if (Array.isArray(quantity) || (quantity != null && typeof quantity === "object") || typeof quantity === "boolean") {
    throw new TransferServiceError("quantity must be number > 0", 400, "INVALID_QUANTITY");
  }
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new TransferServiceError("quantity must be number > 0", 400, "INVALID_QUANTITY");
  }

  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new TransferServiceError("Idempotency-Key is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
  }
  const trimmedKey = idempotencyKey.trim();
  const transferId = trimmedKey;

  // Store validations
  if (!fromStore || String(fromStore).trim() === "") {
    throw new TransferServiceError("fromStore is required", 400, "FROM_STORE_REQUIRED");
  }
  const normFrom = normalizeInventoryStore(fromStore);
  if (!normFrom) {
    throw new TransferServiceError(`Invalid fromStore: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_FROM_STORE");
  }

  if (!toStore || String(toStore).trim() === "") {
    throw new TransferServiceError("toStore is required", 400, "TO_STORE_REQUIRED");
  }
  const normTo = normalizeInventoryStore(toStore);
  if (!normTo) {
    throw new TransferServiceError(`Invalid toStore: must be one of ${INVENTORY_STORE_VALUES.join(", ")}`, 400, "INVALID_TO_STORE");
  }

  if (normFrom === normTo) {
    throw new TransferServiceError("Source and destination stores must be different", 400, "SAME_STORE_TRANSFER_PROHIBITED");
  }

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
    $or: [
      { idempotencyKey: `${trimmedKey}:OUT` },
      { idempotencyKey: `${trimmedKey}:IN` },
      { transferId },
    ],
  }).lean();

  if (existingForIdempotency) {
    const same = isSameTransferPayload(existingForIdempotency, {
      itemId: sid,
      quantity: qty,
      fromStore: normFrom,
      toStore: normTo,
      unit,
    });
    if (!same) {
      throw new TransferServiceError("Idempotency-Key already used with different payload", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH");
    }

    const allMovements = await StockMovementForCheck.find({
      transferId: existingForIdempotency.transferId || transferId,
    }).lean();

    return {
      itemId: String(existingForIdempotency.item),
      quantity: Number(existingForIdempotency.quantity),
      fromStore: existingForIdempotency.fromStore,
      toStore: existingForIdempotency.toStore,
      transferId: existingForIdempotency.transferId || transferId,
      movementIds: allMovements.map((m) => String(m._id)),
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
        throw new TransferServiceError("Inventory item not found", 404, "ITEM_NOT_FOUND");
      }
      if (item.status && String(item.status).toLowerCase() === "inactive") {
        try { await session.abortTransaction(); } catch {}
        throw new TransferServiceError("Cannot transfer inactive item", 400, "INACTIVE_ITEM");
      }

      // Unit check if provided
      if (unit) {
        const unitCheck = validateInventoryUnit(unit, "unit");
        if (!unitCheck.ok) {
          try { await session.abortTransaction(); } catch {}
          throw new TransferServiceError(unitCheck.error, 400, unitCheck.code);
        }
        if (item.unit && String(item.unit).trim().toLowerCase() !== String(unit).trim().toLowerCase()) {
          try { await session.abortTransaction(); } catch {}
          throw new TransferServiceError(`unit mismatch: item unit is ${item.unit}`, 400, "UNIT_MISMATCH");
        }
      }
      const movementUnit = unit ? String(unit).trim() : (item.unit ? String(item.unit).trim() : null);

      if (item.stores == null) {
        try { await session.abortTransaction(); } catch {}
        throw new TransferServiceError("Inter-store transfer requires a stores-enabled inventory item", 400, "LEGACY_TRANSFER_NOT_SUPPORTED");
      }

      const fromStoreData = item.stores[normFrom];
      if (!fromStoreData) {
        try { await session.abortTransaction(); } catch {}
        throw new TransferServiceError(`Source store ${normFrom} not initialized on item`, 400, "STORE_NOT_INITIALIZED");
      }
      const toStoreData = item.stores[normTo];
      if (!toStoreData) {
        try { await session.abortTransaction(); } catch {}
        throw new TransferServiceError(`Destination store ${normTo} not initialized on item`, 400, "STORE_NOT_INITIALIZED");
      }

      const expectedGenerationFrom = Number(fromStoreData.generation) || 0;
      const expectedGenerationTo = Number(toStoreData.generation) || 0;

      // Check available stock (onHand - reserved >= qty)
      const onHand = Number(fromStoreData.onHand) || 0;
      const reserved = Number(fromStoreData.reserved) || 0;
      const available = Math.max(0, onHand - reserved);
      if (available < qty) {
        try { await session.abortTransaction(); } catch {}
        throw new TransferServiceError(`Insufficient available stock in store ${normFrom}: available ${available}, requested ${qty}`, 400, "INSUFFICIENT_STOCK");
      }

      const transferNotes = String(notes || "").trim().slice(0, 500);

      // Call canonical transferStock gateway
      let transferRes;
      try {
        transferRes = await transferStock(conn, {
          itemId: sid,
          fromStore: normFrom,
          toStore: normTo,
          quantity: qty,
          transferId,
          actorId: actorOid,
          idempotencyKey: trimmedKey,
          unit: movementUnit,
          notes: transferNotes,
          expectedGenerationFrom,
          expectedGenerationTo,
          session,
        });
      } catch (err) {
        if (err instanceof InventoryBalanceError || err?.name === "InventoryBalanceError") {
          try { await session.abortTransaction(); } catch {}
          throw new TransferServiceError(err.message, err.status || 400, err.code);
        }
        throw err;
      }

      if (transferRes.skipped) {
        // Idempotent replay inside transaction detected by gateway
        await session.commitTransaction();
        return {
          itemId: sid,
          quantity: qty,
          fromStore: normFrom,
          toStore: normTo,
          transferId,
          movementIds: (transferRes.movementIds || []).map((id) => String(id)),
          replayed: true,
        };
      }

      // Record audit trail inside same transaction
      const currentStock = Number(item.currentStock) || 0;
      let auditCorrelationId = null;
      if (mongoose.isValidObjectId(transferId)) {
        auditCorrelationId = transferId;
      } else if (transferRes.movementIds?.[0] && mongoose.isValidObjectId(String(transferRes.movementIds[0]))) {
        auditCorrelationId = String(transferRes.movementIds[0]);
      }
      try {
        await createInventoryAudit(
          conn,
          {
            itemId: sid,
            action: "TRANSFER",
            actorId: actorOid ? String(actorOid) : null,
            actorRole: auditRole,
            quantityDelta: 0,
            beforeStock: currentStock,
            afterStock: currentStock,
            reason: transferNotes || `Transfer: ${qty} ${movementUnit || ""} from ${normFrom} to ${normTo} (transferId: ${transferId})`,
            correlationId: auditCorrelationId,
          },
          { session }
        );
      } catch (auditErr) {
        // Non-blocking fallback if audit collection is unavailable or fails non-critically
        console.warn("[transferInventory] Audit log non-critical warning:", auditErr?.message);
      }

      await session.commitTransaction();

      return {
        itemId: sid,
        quantity: qty,
        fromStore: normFrom,
        toStore: normTo,
        transferId,
        movementIds: (transferRes.movementIds || []).map((id) => String(id)),
        replayed: false,
      };
    } catch (err) {
      try { await session.abortTransaction(); } catch {}

      if (isTransferServiceError(err)) {
        throw err;
      }

      if (isIdempotencyDuplicateKeyError(err)) {
        const StockMovement = getStockMovementModel(conn);
        const raced = await StockMovement.findOne({
          $or: [
            { idempotencyKey: `${trimmedKey}:OUT` },
            { idempotencyKey: `${trimmedKey}:IN` },
            { transferId },
          ],
        }).lean();
        if (raced) {
          const same = isSameTransferPayload(raced, {
            itemId: sid,
            quantity: qty,
            fromStore: normFrom,
            toStore: normTo,
            unit,
          });
          if (!same) {
            throw new TransferServiceError("Idempotency-Key already used with different payload", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH");
          }
          const allMovements = await StockMovement.find({
            transferId: raced.transferId || transferId,
          }).lean();
          return {
            itemId: String(raced.item),
            quantity: Number(raced.quantity),
            fromStore: raced.fromStore,
            toStore: raced.toStore,
            transferId: raced.transferId || transferId,
            movementIds: allMovements.map((m) => String(m._id)),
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

      // Never surface raw driver/Mongoose text to the client (e.g. session or
      // transaction internals). Keep full diagnostics server-side and return a
      // stable, human-readable failure instead.
      console.error("[transferInventory] transfer transaction failed:", err);
      throw new TransferServiceError(
        "Transfer could not be completed. Please retry.",
        500,
        "TRANSFER_FAILED"
      );
    } finally {
      await session.endSession();
    }
  }

  throw new TransferServiceError("Concurrent transfer conflict, please retry", 409, "CONCURRENT_CONFLICT");
}
