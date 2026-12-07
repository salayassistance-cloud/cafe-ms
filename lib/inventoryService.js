// Inventory service helpers — Phase D read-only helpers, no deduction logic.
// Reuses existing singleton pattern, no new DB connection.

import { availableStockOf } from "./inventoryStatus.js";
import { INVENTORY_STORE_VALUES } from "./inventoryStores.js";
import { normalizeStockAccess } from "./inventoryCategories.js";

// Sellable stock excludes quantities held by live orders, so status is derived
// from availableStock (currentStock - reservedStock), never physical stock alone.
// The derivation lives in lib/inventoryStatus so the Manager UI renders exactly
// the same rule the API applies — one implementation, no drift.
export { deriveInventoryStatus } from "./inventoryStatus.js";

/**
 * Serializes store-level balance subdocument.
 * Derived available is (onHand - reserved), non-negative when data is valid.
 */
function serializeStoreBalance(storeData) {
  if (!storeData || typeof storeData !== "object") return null;
  const onHand = Number(storeData.onHand);
  const reserved = Number(storeData.reserved);
  const generation = Number(storeData.generation);

  const validOnHand = Number.isFinite(onHand) && onHand >= 0 ? onHand : 0;
  const validReserved = Number.isFinite(reserved) && reserved >= 0 ? reserved : 0;
  const validGeneration = Number.isFinite(generation) && generation >= 0 ? generation : 0;

  return {
    onHand: validOnHand,
    reserved: validReserved,
    available: Math.max(0, validOnHand - validReserved),
    generation: validGeneration,
  };
}

export function serializeInventoryItem(doc) {
  let stores = null;
  if (doc.stores && typeof doc.stores === "object") {
    stores = {};
    for (const storeKey of INVENTORY_STORE_VALUES) {
      if (doc.stores[storeKey] && typeof doc.stores[storeKey] === "object") {
        stores[storeKey] = serializeStoreBalance(doc.stores[storeKey]);
      } else {
        stores[storeKey] = null;
      }
    }
  }

  return {
    _id: String(doc._id),
    id: String(doc._id),
    name: doc.name,
    category: doc.category,
    stockGroup: doc.stockGroup || null,
    stockAccess: normalizeStockAccess(doc.stockAccess),
    stores,
    unit: doc.unit,
    currentStock: Number(doc.currentStock) || 0,
    reservedStock: Number(doc.reservedStock) || 0,
    availableStock: Math.max(0, availableStockOf(doc.currentStock, doc.reservedStock)),
    minimumStock: Number(doc.minimumStock) || 0,
    cost: Number(doc.cost) || 0,
    supplier: doc.supplier ? String(doc.supplier) : null,
    status: doc.status,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}

export function serializeSupplier(doc) {
  return {
    _id: String(doc._id),
    id: String(doc._id),
    name: doc.name,
    contact: doc.contact || "",
    address: doc.address || "",
    status: doc.status,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}

export function serializeMovement(doc) {
  return {
    _id: String(doc._id),
    id: String(doc._id),
    item: doc.item ? String(doc.item) : null,
    storeId: doc.storeId ? String(doc.storeId) : null,
    consumingStation: doc.consumingStation ? String(doc.consumingStation) : null,
    fromStore: doc.fromStore ? String(doc.fromStore) : null,
    toStore: doc.toStore ? String(doc.toStore) : null,
    transferId: doc.transferId ? String(doc.transferId) : null,
    type: doc.type,
    quantity: Number(doc.quantity),
    unit: doc.unit || null,
    unitCost: doc.unitCost != null && Number.isFinite(Number(doc.unitCost)) ? Number(doc.unitCost) : null,
    totalCost: doc.totalCost != null && Number.isFinite(Number(doc.totalCost)) ? Number(doc.totalCost) : null,
    reason: doc.reason || null,
    createdBy: doc.createdBy ? String(doc.createdBy) : null,
    refOrderId: doc.refOrderId ? String(doc.refOrderId) : null,
    voidedAt: doc.voidedAt ? new Date(doc.voidedAt).toISOString() : null,
    voidReason: doc.voidReason || null,
    voidedBy: doc.voidedBy ? String(doc.voidedBy) : null,
    notes: doc.notes || "",
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}
