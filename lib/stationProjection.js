// stationProjection.js — WP-2I operational-only InventoryItem projection.
//
// Station roles receive an explicit allowlist. This module builds a NEW plain
// object; it never returns a raw Mongoose/Mongo document and never spreads a
// full serialized payload (which would leak cost/supplier/financial fields).
//
// Reused canonical semantics (no duplicated calculations):
//   * `serializeInventoryItem` — item identity, store-balance normalization and
//     the authoritative `availableStock` (currentStock - reservedStock, clamped)
//   * `deriveInventoryStatus` — the same available-stock status rule the API,
//     dashboard and Manager UI use (persisted `status` is never authoritative)
//
// Excluded deliberately: cost, supplier, root currentStock/reservedStock
// aggregates, store `generation` CAS tokens, timestamps, and any unknown field.

import { serializeInventoryItem } from "./inventoryService.js";
import { deriveInventoryStatus } from "./inventoryStatus.js";
import { INVENTORY_STORE_VALUES } from "./inventoryStores.js";

// Documented allowlist, consumed by tests and reviewers. `stores` exposes the
// four canonical custody locations only (never an EXTRA store).
export const STATION_INVENTORY_FIELDS = Object.freeze([
  "_id",
  "id",
  "name",
  "category",
  "stockGroup",
  "unit",
  "availableStock",
  "minimumStock",
  "status",
  "stores",
]);

export const STATION_STORE_BALANCE_FIELDS = Object.freeze([
  "onHand",
  "reserved",
  "available",
]);

/**
 * Project the canonical four-store balance map without the internal CAS
 * `generation` token or any unapproved nested field.
 *
 * @param {Record<string, unknown>|null|undefined} stores canonical serializer output
 * @returns {Record<string, {onHand: number, reserved: number, available: number}|null>|null}
 */
export function projectStationStoreBalances(stores) {
  if (!stores || typeof stores !== "object") return null;
  const out = {};
  for (const storeKey of INVENTORY_STORE_VALUES) {
    const balance = stores[storeKey];
    if (!balance || typeof balance !== "object") {
      out[storeKey] = null;
      continue;
    }
    out[storeKey] = {
      onHand: Number.isFinite(Number(balance.onHand)) ? Number(balance.onHand) : 0,
      reserved: Number.isFinite(Number(balance.reserved))
        ? Number(balance.reserved)
        : 0,
      available: Number.isFinite(Number(balance.available))
        ? Number(balance.available)
        : 0,
    };
  }
  return out;
}

/**
 * Serialize an InventoryItem for a station role.
 *
 * The caller is responsible for having selected the document through the
 * server-derived stock-group scope. This function preserves `stockGroup` as
 * stored (including null) and never infers or rewrites it.
 *
 * @param {object|null|undefined} doc lean InventoryItem
 * @returns {object|null}
 */
export function serializeStationInventoryItem(doc) {
  if (!doc || typeof doc !== "object") return null;

  const canonical = serializeInventoryItem(doc);

  return {
    _id: canonical._id,
    id: canonical.id,
    name: canonical.name,
    category: canonical.category,
    stockGroup: canonical.stockGroup,
    unit: canonical.unit,
    availableStock: canonical.availableStock,
    minimumStock: canonical.minimumStock,
    status: deriveInventoryStatus(
      doc.currentStock,
      doc.minimumStock,
      doc.reservedStock
    ),
    stores: projectStationStoreBalances(canonical.stores),
  };
}
