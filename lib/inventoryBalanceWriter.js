// lib/inventoryBalanceWriter.js — Canonical Inventory Balance Writer (WP-2.4)
//
// Single authoritative balance mutation layer for BONO Multi-Store Inventory.
// Enforces mathematical invariants, CAS/generation fencing, atomic root mirrors,
// legacy mode compatibility, and strict fail-closed behavior on corrupted balances.
//
// This module is a balance mutation gateway, NOT an inventory reservation orchestrator.
// It is invoked inside an active MongoDB session and does not manage order lifecycles.

import mongoose from "mongoose";
import { INVENTORY_STORE_VALUES, isInventoryStore } from "./inventoryStores.js";
import {
  buildSaleDeductionIdempotencyKey,
  validateSaleDeductionConsumingStation,
} from "./menuStation.js";
import { getInventoryItemModel } from "./models/InventoryItem.js";
import { getStockMovementModel } from "./models/StockMovement.js";

export const QTY_EPSILON = 1e-5;

export class InventoryBalanceError extends Error {
  constructor(message, status = 409, code = "BALANCE_MUTATION_FAILED", details = {}) {
    super(message);
    this.name = "InventoryBalanceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Validates finite positive number.
 */
function assertPositiveQuantity(qty, field = "quantity") {
  const num = Number(qty);
  if (!Number.isFinite(num) || num <= 0) {
    throw new InventoryBalanceError(
      `${field} must be a positive finite number, got ${qty}`,
      400,
      "INVALID_QUANTITY"
    );
  }
  return Math.round(num * 1000) / 1000;
}

/**
 * Validates finite non-zero adjustment delta.
 */
function assertNonZeroDelta(delta, field = "delta") {
  const num = Number(delta);
  if (!Number.isFinite(num) || Math.abs(num) < QTY_EPSILON) {
    throw new InventoryBalanceError(
      `${field} must be a non-zero finite number, got ${delta}`,
      400,
      "INVALID_DELTA"
    );
  }
  return Math.round(num * 1000) / 1000;
}

/**
 * Validates active session requirement.
 */
function assertSession(session) {
  if (!session) {
    throw new InventoryBalanceError(
      "An active MongoDB ClientSession is required for balance mutations",
      500,
      "SESSION_REQUIRED"
    );
  }
}

/**
 * Classifies an InventoryItem document into:
 *   - "LEGACY": stores === null or undefined
 *   - "STORES_ENABLED": all 4 canonical stores exist with valid numbers & mirror sums match
 * Throws InventoryBalanceError if the structure is corrupt, partial, or has mirror drift.
 */
export function classifyInventoryItem(item) {
  if (!item) {
    throw new InventoryBalanceError("InventoryItem not found", 404, "ITEM_NOT_FOUND");
  }

  if (item.stores == null) {
    return {
      type: "LEGACY",
      currentStock: Number(item.currentStock) || 0,
      reservedStock: Number(item.reservedStock) || 0,
    };
  }

  if (typeof item.stores !== "object") {
    throw new InventoryBalanceError(
      "Corrupt inventory item: stores field is not an object",
      500,
      "INVENTORY_STORE_CORRUPTION"
    );
  }

  let sumOnHand = 0;
  let sumReserved = 0;
  const storeStates = {};

  for (const store of INVENTORY_STORE_VALUES) {
    const s = item.stores[store];
    if (!s || typeof s !== "object") {
      throw new InventoryBalanceError(
        `Corrupt inventory item: store ${store} is missing or not an object`,
        500,
        "INVENTORY_STORE_CORRUPTION",
        { missingStore: store }
      );
    }

    const onHand = Number(s.onHand);
    const reserved = Number(s.reserved);
    const generation = Number(s.generation);

    if (!Number.isFinite(onHand) || onHand < -QTY_EPSILON) {
      throw new InventoryBalanceError(
        `Corrupt inventory item: store ${store} has invalid onHand balance ${s.onHand}`,
        500,
        "INVENTORY_STORE_CORRUPTION",
        { store, onHand: s.onHand }
      );
    }

    if (!Number.isFinite(reserved) || reserved < -QTY_EPSILON) {
      throw new InventoryBalanceError(
        `Corrupt inventory item: store ${store} has invalid reserved balance ${s.reserved}`,
        500,
        "INVENTORY_STORE_CORRUPTION",
        { store, reserved: s.reserved }
      );
    }

    if (reserved - onHand > QTY_EPSILON) {
      throw new InventoryBalanceError(
        `Corrupt inventory item: store ${store} has reserved (${reserved}) exceeding onHand (${onHand})`,
        500,
        "INVENTORY_STORE_CORRUPTION",
        { store, onHand, reserved }
      );
    }

    sumOnHand += onHand;
    sumReserved += reserved;
    storeStates[store] = {
      onHand,
      reserved,
      generation: Number.isFinite(generation) ? generation : 0,
      available: Math.max(0, onHand - reserved),
    };
  }

  const rootCurrent = Number(item.currentStock) || 0;
  const rootReserved = Number(item.reservedStock) || 0;

  if (Math.abs(sumOnHand - rootCurrent) > 0.01) {
    throw new InventoryBalanceError(
      `Mirror drift detected: sum of store onHand (${sumOnHand}) does not match root currentStock (${rootCurrent})`,
      500,
      "INVENTORY_STORE_CORRUPTION",
      { sumOnHand, rootCurrent }
    );
  }

  if (Math.abs(sumReserved - rootReserved) > 0.01) {
    throw new InventoryBalanceError(
      `Mirror drift detected: sum of store reserved (${sumReserved}) does not match root reservedStock (${rootReserved})`,
      500,
      "INVENTORY_STORE_CORRUPTION",
      { sumReserved, rootReserved }
    );
  }

  return {
    type: "STORES_ENABLED",
    stores: storeStates,
    currentStock: rootCurrent,
    reservedStock: rootReserved,
  };
}

/**
 * Checks idempotency for external movements (RECEIVE, ADJUST) via StockMovement.idempotencyKey.
 */
async function checkMovementIdempotency(StockMovement, idempotencyKey, session, expectedPayload = {}) {
  if (!idempotencyKey || typeof idempotencyKey !== "string") return null;
  const existing = await StockMovement.findOne({ idempotencyKey }).session(session).lean();
  if (!existing) return null;

  // Validate payload consistency
  if (expectedPayload.itemId && String(existing.item) !== String(expectedPayload.itemId)) {
    throw new InventoryBalanceError(
      `Idempotency key collision with different item: ${idempotencyKey}`,
      409,
      "IDEMPOTENCY_PAYLOAD_MISMATCH"
    );
  }
  if (expectedPayload.quantity != null && Math.abs(Math.abs(existing.quantity) - Math.abs(expectedPayload.quantity)) > QTY_EPSILON) {
    throw new InventoryBalanceError(
      `Idempotency key collision with different quantity: ${idempotencyKey}`,
      409,
      "IDEMPOTENCY_PAYLOAD_MISMATCH"
    );
  }
  // WP-3.1 P2-01 remediation: validate storeId consistency when present in expectedPayload
  if ("storeId" in expectedPayload) {
    const existingStore = existing.storeId ? String(existing.storeId).trim().toUpperCase() : null;
    const expectedStore = expectedPayload.storeId ? String(expectedPayload.storeId).trim().toUpperCase() : null;
    if (existingStore !== expectedStore) {
      throw new InventoryBalanceError(
        `Idempotency key collision with different store: ${idempotencyKey} (expected '${expectedStore}', existing '${existingStore}')`,
        409,
        "IDEMPOTENCY_PAYLOAD_MISMATCH"
      );
    }
  }
  return existing;
}

/**
 * 1. RESERVE STOCK
 * Holds stock for an active order without moving physical shelf inventory.
 */
export async function reserveStock(conn, params) {
  const { itemId, storeId, quantity, session } = params;
  assertSession(session);
  const qty = assertPositiveQuantity(quantity);
  const InventoryItem = getInventoryItemModel(conn);

  const doc = await InventoryItem.findById(itemId).session(session);
  const classification = classifyInventoryItem(doc);

  if (classification.type === "LEGACY") {
    const updated = await InventoryItem.updateOne(
      {
        _id: itemId,
        stores: null,
        $expr: {
          $gte: [
            { $subtract: [{ $ifNull: ["$currentStock", 0] }, { $ifNull: ["$reservedStock", 0] }] },
            qty,
          ],
        },
      },
      { $inc: { reservedStock: qty } },
      { session }
    );
    if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
      throw new InventoryBalanceError(
        "Insufficient available stock for reservation",
        409,
        "INSUFFICIENT_STOCK"
      );
    }
    return { success: true, mode: "LEGACY", reserved: qty };
  }

  if (!isInventoryStore(storeId)) {
    throw new InventoryBalanceError(
      `Invalid or unassigned storeId '${storeId}' for stores-enabled item`,
      400,
      "INVALID_STORE"
    );
  }

  const updated = await InventoryItem.updateOne(
    {
      _id: itemId,
      stores: { $ne: null },
      [`stores.${storeId}.onHand`]: { $gte: qty },
      $expr: {
        $gte: [
          { $subtract: [`$stores.${storeId}.onHand`, `$stores.${storeId}.reserved`] },
          qty,
        ],
      },
    },
    {
      $inc: {
        [`stores.${storeId}.reserved`]: qty,
        reservedStock: qty,
        [`stores.${storeId}.generation`]: 1,
      },
    },
    { session }
  );

  if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
    throw new InventoryBalanceError(
      `Insufficient available stock in store ${storeId} for reservation`,
      409,
      "INSUFFICIENT_STOCK",
      { storeId, required: qty }
    );
  }

  return { success: true, mode: "STORES_ENABLED", storeId, reserved: qty };
}

/**
 * 2. RELEASE STOCK
 * Releases hold without decrementing physical stock (e.g. order cancelled before preparation).
 */
export async function releaseStock(conn, params) {
  const { itemId, storeId, quantity, session } = params;
  assertSession(session);
  const qty = assertPositiveQuantity(quantity);
  const InventoryItem = getInventoryItemModel(conn);

  const doc = await InventoryItem.findById(itemId).session(session);
  const classification = classifyInventoryItem(doc);

  if (classification.type === "LEGACY") {
    const updated = await InventoryItem.updateOne(
      {
        _id: itemId,
        stores: null,
        reservedStock: { $gte: qty },
      },
      { $inc: { reservedStock: -qty } },
      { session }
    );
    if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
      throw new InventoryBalanceError(
        "Insufficient reserved stock to release",
        409,
        "INSUFFICIENT_RESERVED_STOCK"
      );
    }
    return { success: true, mode: "LEGACY", released: qty };
  }

  if (!isInventoryStore(storeId)) {
    throw new InventoryBalanceError(
      `Invalid or unassigned storeId '${storeId}' for stores-enabled item`,
      400,
      "INVALID_STORE"
    );
  }

  const updated = await InventoryItem.updateOne(
    {
      _id: itemId,
      stores: { $ne: null },
      [`stores.${storeId}.reserved`]: { $gte: qty },
    },
    {
      $inc: {
        [`stores.${storeId}.reserved`]: -qty,
        reservedStock: -qty,
        [`stores.${storeId}.generation`]: 1,
      },
    },
    { session }
  );

  if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
    throw new InventoryBalanceError(
      `Insufficient reserved stock in store ${storeId} to release`,
      409,
      "INSUFFICIENT_RESERVED_STOCK",
      { storeId, releaseRequested: qty }
    );
  }

  return { success: true, mode: "STORES_ENABLED", storeId, released: qty };
}

/**
 * 3. CONSUME RESERVED STOCK
 * Consumes physical stock previously reserved for an order (e.g. sent to preparation).
 * Appends StockMovement with reason SaleDeduction.
 */
export async function consumeReservedStock(conn, params) {
  const { itemId, storeId, quantity, orderId, actorId, idempotencyKey, unit, unitCost, consumingStation = null, session } = params;
  assertSession(session);
  const qty = assertPositiveQuantity(quantity);
  if (!orderId) {
    throw new InventoryBalanceError("orderId is required to consume reserved stock", 400, "ORDER_ID_REQUIRED");
  }

  let validatedStation = null;
  try {
    validatedStation = validateSaleDeductionConsumingStation(consumingStation);
  } catch (err) {
    throw new InventoryBalanceError(
      err.message,
      400,
      err.code || "INVALID_CONSUMING_STATION"
    );
  }

  const InventoryItem = getInventoryItemModel(conn);
  const StockMovement = getStockMovementModel(conn);

  const doc = await InventoryItem.findById(itemId).session(session);
  const classification = classifyInventoryItem(doc);

  const itemUnitCost = Number.isFinite(Number(unitCost)) ? Number(unitCost) : Number(doc.cost) || 0;
  const movementIdempotency =
    idempotencyKey ||
    buildSaleDeductionIdempotencyKey({ orderId, itemId, consumingStation: validatedStation });

  if (classification.type === "LEGACY") {
    const updated = await InventoryItem.updateOne(
      {
        _id: itemId,
        stores: null,
        currentStock: { $gte: qty },
        reservedStock: { $gte: qty },
      },
      {
        $inc: {
          currentStock: -qty,
          reservedStock: -qty,
        },
      },
      { session }
    );

    if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
      throw new InventoryBalanceError(
        "Insufficient current or reserved stock for consumption",
        409,
        "CONSUMPTION_CONFLICT"
      );
    }

    try {
      const [movement] = await StockMovement.create(
        [
          {
            item: itemId,
            type: "OUT",
            quantity: qty,
            unit: unit || doc.unit || null,
            unitCost: itemUnitCost,
            totalCost: Math.round(qty * itemUnitCost * 100) / 100,
            reason: "SaleDeduction",
            refOrderId: orderId,
            idempotencyKey: movementIdempotency,
            ...(consumingStation ? { consumingStation } : {}),
            ...(actorId ? { createdBy: actorId } : {}),
            notes: `Sale deduction for order ${String(orderId)}`,
          },
        ],
        { session }
      );
      return { success: true, mode: "LEGACY", consumed: qty, movementId: movement._id };
    } catch (err) {
      if (err?.code === 11000) {
        throw new InventoryBalanceError(
          "Duplicate sale deduction movement for this order and item",
          409,
          "DUPLICATE_SALE_DEDUCTION"
        );
      }
      throw err;
    }
  }

  if (!isInventoryStore(storeId)) {
    throw new InventoryBalanceError(
      `Invalid or unassigned storeId '${storeId}' for stores-enabled item`,
      400,
      "INVALID_STORE"
    );
  }

  const updated = await InventoryItem.updateOne(
    {
      _id: itemId,
      stores: { $ne: null },
      [`stores.${storeId}.onHand`]: { $gte: qty },
      [`stores.${storeId}.reserved`]: { $gte: qty },
    },
    {
      $inc: {
        [`stores.${storeId}.onHand`]: -qty,
        [`stores.${storeId}.reserved`]: -qty,
        currentStock: -qty,
        reservedStock: -qty,
        [`stores.${storeId}.generation`]: 1,
      },
    },
    { session }
  );

  if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
    throw new InventoryBalanceError(
      `Insufficient onHand or reserved stock in store ${storeId} to consume`,
      409,
      "CONSUMPTION_CONFLICT",
      { storeId, required: qty }
    );
  }

  try {
    const [movement] = await StockMovement.create(
      [
        {
          item: itemId,
          storeId,
          type: "OUT",
          quantity: qty,
          unit: unit || doc.unit || null,
          unitCost: itemUnitCost,
          totalCost: Math.round(qty * itemUnitCost * 100) / 100,
          reason: "SaleDeduction",
          refOrderId: orderId,
          idempotencyKey: movementIdempotency,
          ...(consumingStation ? { consumingStation } : {}),
          ...(actorId ? { createdBy: actorId } : {}),
          notes: `Sale deduction for order ${String(orderId)} from ${storeId}`,
        },
      ],
      { session }
    );
    return { success: true, mode: "STORES_ENABLED", storeId, consumed: qty, movementId: movement._id };
  } catch (err) {
    if (err?.code === 11000) {
      throw new InventoryBalanceError(
        "Duplicate sale deduction movement for this order and item",
        409,
        "DUPLICATE_SALE_DEDUCTION"
      );
    }
    throw err;
  }
}

/**
 * 4. RECEIVE STOCK
 * Adds physical stock from supplier purchase into designated store.
 * Requires mandatory idempotencyKey.
 */
export async function receiveStock(conn, params) {
  const { itemId, storeId, quantity, supplierId, actorId, idempotencyKey, unit, unitCost, session } = params;
  assertSession(session);
  const qty = assertPositiveQuantity(quantity);
  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new InventoryBalanceError("idempotencyKey is required for stock receiving", 400, "IDEMPOTENCY_KEY_REQUIRED");
  }

  const InventoryItem = getInventoryItemModel(conn);
  const StockMovement = getStockMovementModel(conn);

  // Check idempotency first
  const existing = await checkMovementIdempotency(StockMovement, idempotencyKey, session, {
    itemId,
    storeId,
    quantity: qty,
  });
  if (existing) {
    return { success: true, skipped: true, movementId: existing._id, reason: "IDEMPOTENT_REPLAY" };
  }

  const doc = await InventoryItem.findById(itemId).session(session);
  const classification = classifyInventoryItem(doc);

  const itemUnitCost = Number.isFinite(Number(unitCost)) ? Number(unitCost) : Number(doc.cost) || 0;

  if (classification.type === "LEGACY") {
    await InventoryItem.updateOne(
      { _id: itemId, stores: null },
      { $inc: { currentStock: qty } },
      { session }
    );

    try {
      const [movement] = await StockMovement.create(
        [
          {
            item: itemId,
            type: "IN",
            quantity: qty,
            unit: unit || doc.unit || null,
            unitCost: itemUnitCost,
            totalCost: Math.round(qty * itemUnitCost * 100) / 100,
            reason: "Purchase",
            supplier: supplierId || null,
            idempotencyKey,
            ...(actorId ? { createdBy: actorId } : {}),
            notes: `Purchase receipt for ${doc.name}`,
          },
        ],
        { session }
      );
      return { success: true, mode: "LEGACY", received: qty, movementId: movement._id };
    } catch (err) {
      if (err?.code === 11000) {
        const raced = await checkMovementIdempotency(StockMovement, idempotencyKey, session, {
          itemId,
          quantity: qty,
        });
        if (raced) return { success: true, skipped: true, movementId: raced._id, reason: "IDEMPOTENT_REPLAY" };
      }
      throw err;
    }
  }

  if (!isInventoryStore(storeId)) {
    throw new InventoryBalanceError(
      `Invalid or unassigned storeId '${storeId}' for stores-enabled item`,
      400,
      "INVALID_STORE"
    );
  }

  await InventoryItem.updateOne(
    { _id: itemId, stores: { $ne: null } },
    {
      $inc: {
        [`stores.${storeId}.onHand`]: qty,
        currentStock: qty,
        [`stores.${storeId}.generation`]: 1,
      },
    },
    { session }
  );

  try {
    const [movement] = await StockMovement.create(
      [
        {
          item: itemId,
          storeId,
          type: "IN",
          quantity: qty,
          unit: unit || doc.unit || null,
          unitCost: itemUnitCost,
          totalCost: Math.round(qty * itemUnitCost * 100) / 100,
          reason: "Purchase",
          supplier: supplierId || null,
          idempotencyKey,
          ...(actorId ? { createdBy: actorId } : {}),
          notes: `Purchase receipt for ${doc.name} into ${storeId}`,
        },
      ],
      { session }
    );
    return { success: true, mode: "STORES_ENABLED", storeId, received: qty, movementId: movement._id };
  } catch (err) {
    if (err?.code === 11000) {
      const raced = await checkMovementIdempotency(StockMovement, idempotencyKey, session, {
        itemId,
        quantity: qty,
      });
      if (raced) return { success: true, skipped: true, movementId: raced._id, reason: "IDEMPOTENT_REPLAY" };
    }
    throw err;
  }
}

/**
 * 5. ADJUST STOCK
 * Physical count realignment or manual administrative stock correction.
 * Requires:
 *   - non-zero delta
 *   - mandatory reason (length >= 5)
 *   - mandatory idempotencyKey
 *   - expectedGeneration when modifying a stores-enabled item (CAS fencing)
 */
export async function adjustStock(conn, params) {
  const { itemId, storeId, delta, expectedGeneration, reason, actorId, idempotencyKey, session } = params;
  assertSession(session);
  const deltaQty = assertNonZeroDelta(delta);

  if (!reason || typeof reason !== "string" || reason.trim().length < 5) {
    throw new InventoryBalanceError(
      "A substantive reason (at least 5 characters) is mandatory for adjustments",
      400,
      "REASON_REQUIRED"
    );
  }
  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new InventoryBalanceError(
      "idempotencyKey is required for stock adjustment",
      400,
      "IDEMPOTENCY_KEY_REQUIRED"
    );
  }

  const InventoryItem = getInventoryItemModel(conn);
  const StockMovement = getStockMovementModel(conn);

  // Check idempotency first
  const existing = await checkMovementIdempotency(StockMovement, idempotencyKey, session, {
    itemId,
    quantity: deltaQty,
    storeId,
  });
  if (existing) {
    return { success: true, skipped: true, movementId: existing._id, reason: "IDEMPOTENT_REPLAY" };
  }

  const doc = await InventoryItem.findById(itemId).session(session);
  if (!doc) {
    throw new InventoryBalanceError("InventoryItem not found", 404, "ITEM_NOT_FOUND");
  }

  const classification = classifyInventoryItem(doc);

  if (classification.type === "LEGACY") {
    const newCurrent = classification.currentStock + deltaQty;
    if (newCurrent < -QTY_EPSILON || newCurrent < classification.reservedStock - QTY_EPSILON) {
      throw new InventoryBalanceError(
        `Adjustment would cause stock to drop below zero or below reserved (${classification.reservedStock})`,
        400,
        "INSUFFICIENT_STOCK",
        { currentStock: classification.currentStock, delta: deltaQty }
      );
    }

    const updated = await InventoryItem.updateOne(
      {
        _id: itemId,
        stores: null,
        $expr: {
          $gte: [{ $add: ["$currentStock", deltaQty] }, "$reservedStock"],
        },
      },
      {
        $inc: { currentStock: deltaQty },
      },
      { session }
    );

    if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
      throw new InventoryBalanceError(
        "Legacy adjustment rejected: concurrency conflict or currentStock would drop below reserved",
        409,
        "CONCURRENT_CONFLICT"
      );
    }

    try {
      const [movement] = await StockMovement.create(
        [
          {
            item: itemId,
            storeId: null,
            type: "ADJUSTMENT",
            quantity: deltaQty,
            unit: doc.unit || null,
            reason: "Correction",
            idempotencyKey,
            ...(actorId ? { createdBy: actorId } : {}),
            notes: reason.trim(),
          },
        ],
        { session }
      );
      return { success: true, mode: "LEGACY", adjusted: deltaQty, movementId: movement._id };
    } catch (err) {
      if (err?.code === 11000) {
        const raced = await checkMovementIdempotency(StockMovement, idempotencyKey, session, {
          itemId,
          quantity: deltaQty,
          storeId: null,
        });
        if (raced) return { success: true, skipped: true, movementId: raced._id, reason: "IDEMPOTENT_REPLAY" };
      }
      throw err;
    }
  }

  // STORES_ENABLED
  if (!storeId || !isInventoryStore(storeId)) {
    throw new InventoryBalanceError(
      `Invalid or unassigned storeId '${storeId}' for stores-enabled item`,
      400,
      "INVALID_STORE"
    );
  }

  if (expectedGeneration == null || !Number.isInteger(Number(expectedGeneration))) {
    throw new InventoryBalanceError(
      "expectedGeneration integer is mandatory for CAS fencing on stores-enabled adjustment",
      400,
      "GENERATION_REQUIRED"
    );
  }

  const updated = await InventoryItem.updateOne(
    {
      _id: itemId,
      stores: { $ne: null },
      [`stores.${storeId}.generation`]: Number(expectedGeneration),
      $expr: {
        $gte: [
          { $add: [`$stores.${storeId}.onHand`, deltaQty] },
          `$stores.${storeId}.reserved`,
        ],
      },
    },
    {
      $inc: {
        [`stores.${storeId}.onHand`]: deltaQty,
        currentStock: deltaQty,
        [`stores.${storeId}.generation`]: 1,
      },
    },
    { session }
  );

  if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
    throw new InventoryBalanceError(
      `Adjustment rejected: generation mismatch (CAS collision) or onHand would fall below reserved in store ${storeId}`,
      409,
      "STALE_GENERATION_CONFLICT",
      { storeId, expectedGeneration }
    );
  }

  try {
    const [movement] = await StockMovement.create(
      [
        {
          item: itemId,
          storeId,
          type: "ADJUSTMENT",
          quantity: deltaQty,
          unit: doc.unit || null,
          reason: "Correction",
          idempotencyKey,
          ...(actorId ? { createdBy: actorId } : {}),
          notes: `${reason.trim()} (${storeId})`,
        },
      ],
      { session }
    );
    return { success: true, mode: "STORES_ENABLED", storeId, adjusted: deltaQty, movementId: movement._id };
  } catch (err) {
    if (err?.code === 11000) {
      const raced = await checkMovementIdempotency(StockMovement, idempotencyKey, session, {
        itemId,
        quantity: deltaQty,
        storeId,
      });
      if (raced) return { success: true, skipped: true, movementId: raced._id, reason: "IDEMPOTENT_REPLAY" };
    }
    throw err;
  }
}

/**
 * Executes an atomic inter-store inventory transfer.
 *
 * Debits `fromStore.onHand` by `quantity` and credits `toStore.onHand` by `quantity`.
 * Net change to item.currentStock = 0, net change to item.reservedStock = 0.
 * Invariant: onHand(fromStore) - reserved(fromStore) >= quantity.
 * Fencing: stores[fromStore].generation must match expectedGenerationFrom.
 * If expectedGenerationTo is provided, stores[toStore].generation must also match.
 * Increments generation by 1 on both fromStore and toStore.
 * Inserts two correlated StockMovements (OUT at fromStore, IN at toStore) linked by transferId.
 *
 * @param {Connection} conn - Mongoose connection
 * @param {Object} params
 * @param {string|ObjectId} params.itemId
 * @param {string} params.fromStore
 * @param {string} params.toStore
 * @param {number} params.quantity
 * @param {string} params.transferId
 * @param {string|ObjectId} [params.actorId]
 * @param {string} params.idempotencyKey
 * @param {string} [params.unit]
 * @param {string} [params.notes]
 * @param {number} params.expectedGenerationFrom
 * @param {number} [params.expectedGenerationTo]
 * @param {ClientSession} params.session
 */
export async function transferStock(conn, params) {
  const {
    itemId,
    fromStore,
    toStore,
    quantity,
    transferId,
    actorId,
    idempotencyKey,
    unit,
    notes,
    expectedGenerationFrom,
    expectedGenerationTo,
    session,
  } = params;

  assertSession(session);
  const transferQty = assertPositiveQuantity(quantity, "quantity");

  if (!fromStore || !isInventoryStore(fromStore)) {
    throw new InventoryBalanceError(
      `Invalid source storeId '${fromStore}'`,
      400,
      "INVALID_STORE"
    );
  }

  if (!toStore || !isInventoryStore(toStore)) {
    throw new InventoryBalanceError(
      `Invalid destination storeId '${toStore}'`,
      400,
      "INVALID_STORE"
    );
  }

  if (fromStore === toStore) {
    throw new InventoryBalanceError(
      "Source and destination stores must be different",
      400,
      "SAME_STORE_TRANSFER_PROHIBITED"
    );
  }

  if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
    throw new InventoryBalanceError(
      "transferId string is required for inter-store transfer",
      400,
      "TRANSFER_ID_REQUIRED"
    );
  }

  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new InventoryBalanceError(
      "idempotencyKey string is required for inter-store transfer",
      400,
      "IDEMPOTENCY_KEY_REQUIRED"
    );
  }

  if (expectedGenerationFrom == null || !Number.isInteger(Number(expectedGenerationFrom))) {
    throw new InventoryBalanceError(
      "expectedGenerationFrom integer is mandatory for CAS fencing on source store",
      400,
      "GENERATION_REQUIRED"
    );
  }

  const InventoryItem = getInventoryItemModel(conn);
  const StockMovement = getStockMovementModel(conn);

  // Fast replay check within session
  const outKey = `${idempotencyKey}:OUT`;
  const inKey = `${idempotencyKey}:IN`;

  const existingMovement = await StockMovement.findOne({
    $or: [
      { idempotencyKey: outKey },
      { idempotencyKey: inKey },
      { transferId: transferId.trim() },
    ],
  }).session(session);

  if (existingMovement) {
    if (
      String(existingMovement.item) !== String(itemId) ||
      Math.abs(existingMovement.quantity - transferQty) >= QTY_EPSILON ||
      existingMovement.fromStore !== fromStore ||
      existingMovement.toStore !== toStore
    ) {
      throw new InventoryBalanceError(
        "Idempotency conflict: transfer with this key/id already exists with different payload",
        409,
        "IDEMPOTENCY_PAYLOAD_MISMATCH"
      );
    }

    const allMovements = await StockMovement.find({
      transferId: existingMovement.transferId || transferId.trim(),
    }).session(session);

    return {
      success: true,
      skipped: true,
      transferId: existingMovement.transferId || transferId.trim(),
      movementIds: allMovements.map((m) => m._id),
      reason: "IDEMPOTENT_REPLAY",
    };
  }

  const doc = await InventoryItem.findById(itemId).session(session);
  if (!doc) {
    throw new InventoryBalanceError("InventoryItem not found", 404, "ITEM_NOT_FOUND");
  }

  const classification = classifyInventoryItem(doc);
  if (classification.type === "LEGACY") {
    throw new InventoryBalanceError(
      "Inter-store transfer requires a stores-enabled inventory item",
      400,
      "LEGACY_TRANSFER_NOT_SUPPORTED"
    );
  }

  const fromStoreState = classification.stores[fromStore];
  if (!fromStoreState) {
    throw new InventoryBalanceError(
      `Source store '${fromStore}' does not exist on item`,
      400,
      "STORE_NOT_FOUND"
    );
  }

  const availableToTransfer = fromStoreState.onHand - fromStoreState.reserved;
  if (availableToTransfer + QTY_EPSILON < transferQty) {
    throw new InventoryBalanceError(
      `Insufficient available stock in ${fromStore}: onHand (${fromStoreState.onHand}) minus reserved (${fromStoreState.reserved}) is less than transfer quantity (${transferQty})`,
      409,
      "INSUFFICIENT_STOCK",
      {
        storeId: fromStore,
        onHand: fromStoreState.onHand,
        reserved: fromStoreState.reserved,
        available: availableToTransfer,
        requested: transferQty,
      }
    );
  }

  const filter = {
    _id: itemId,
    stores: { $ne: null },
    [`stores.${fromStore}.generation`]: Number(expectedGenerationFrom),
    $expr: {
      $gte: [
        { $subtract: [`$stores.${fromStore}.onHand`, `$stores.${fromStore}.reserved`] },
        transferQty,
      ],
    },
  };

  if (expectedGenerationTo != null && Number.isInteger(Number(expectedGenerationTo))) {
    filter[`stores.${toStore}.generation`] = Number(expectedGenerationTo);
  }

  const update = {
    $inc: {
      [`stores.${fromStore}.onHand`]: -transferQty,
      [`stores.${fromStore}.generation`]: 1,
      [`stores.${toStore}.onHand`]: transferQty,
      [`stores.${toStore}.generation`]: 1,
    },
  };

  const updated = await InventoryItem.updateOne(filter, update, { session });

  if ((updated.modifiedCount ?? updated.nModified ?? 0) === 0) {
    throw new InventoryBalanceError(
      `Transfer rejected: generation mismatch (CAS collision) or available stock in ${fromStore} fell below transfer quantity`,
      409,
      "STALE_GENERATION_CONFLICT",
      { fromStore, toStore, expectedGenerationFrom, expectedGenerationTo }
    );
  }

  try {
    const movements = await StockMovement.create(
      [
        {
          item: itemId,
          storeId: fromStore,
          fromStore,
          toStore,
          type: "OUT",
          quantity: transferQty,
          unit: unit || doc.unit || null,
          reason: "Transfer",
          transferId: transferId.trim(),
          idempotencyKey: outKey,
          ...(actorId ? { createdBy: actorId } : {}),
          notes: notes ? `${notes} (Transfer OUT: ${fromStore} -> ${toStore})` : `Transfer OUT: ${fromStore} -> ${toStore}`,
        },
        {
          item: itemId,
          storeId: toStore,
          fromStore,
          toStore,
          type: "IN",
          quantity: transferQty,
          unit: unit || doc.unit || null,
          reason: "Transfer",
          transferId: transferId.trim(),
          idempotencyKey: inKey,
          ...(actorId ? { createdBy: actorId } : {}),
          notes: notes ? `${notes} (Transfer IN: ${fromStore} -> ${toStore})` : `Transfer IN: ${fromStore} -> ${toStore}`,
        },
      ],
      { session }
    );

    return {
      success: true,
      mode: "STORES_ENABLED",
      fromStore,
      toStore,
      quantity: transferQty,
      transferId: transferId.trim(),
      movementIds: movements.map((m) => m._id),
    };
  } catch (err) {
    if (err?.code === 11000) {
      const raced = await StockMovement.findOne({
        $or: [{ idempotencyKey: outKey }, { transferId: transferId.trim() }],
      }).session(session);
      if (raced) {
        const allMovements = await StockMovement.find({
          transferId: raced.transferId || transferId.trim(),
        }).session(session);
        return {
          success: true,
          skipped: true,
          transferId: raced.transferId || transferId.trim(),
          movementIds: allMovements.map((m) => m._id),
          reason: "IDEMPOTENT_REPLAY",
        };
      }
    }
    throw err;
  }
}
