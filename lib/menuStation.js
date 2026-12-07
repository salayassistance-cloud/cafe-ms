// menuStation.js — pure station vocabulary and MenuItem station resolution.
//
// The same field priority is used by menu serialization (lib/menuService.js),
// recipe stock-area compatibility, and order snapshotting. It lives in a
// dependency-free module so DB-free tests can exercise it without the Next.js
// path-alias loader.

export const STATIONS = Object.freeze({
  KITCHEN: "KITCHEN",
  BARISTA: "BARISTA",
  HOT_DRINK: "HOT_DRINK",
});

// Authoritative station resolution for a MenuItem document:
// explicit targetStation > explicit station > categoryType fallback.
// Client-supplied station values are never an input to this function.
export function resolveMenuItemStation(item) {
  if (!item) return STATIONS.KITCHEN;
  return (
    item.targetStation ||
    item.station ||
    (item.categoryType === "HOT_DRINK"
      ? STATIONS.HOT_DRINK
      : item.categoryType === "DRINK"
        ? STATIONS.BARISTA
        : STATIONS.KITCHEN)
  );
}

// Canonical station vocabulary for a persisted order-line `station` snapshot.
export const STATION_VALUES = Object.freeze([
  STATIONS.KITCHEN,
  STATIONS.BARISTA,
  STATIONS.HOT_DRINK,
]);

// Normalize a persisted station value to the canonical vocabulary. Unknown,
// empty, or non-string values resolve to null (caller must fail closed, never
// guess a stock area). No aliasing or client-supplied override is applied.
export function normalizeStation(value) {
  if (typeof value !== "string") return null;
  const s = value.trim().toUpperCase();
  return STATION_VALUES.includes(s) ? s : null;
}

// Validates consumingStation for SaleDeduction idempotency keys.
// Only null/undefined preserve legacy compatibility; any non-null invalid
// value (including "", "MAIN", "JEBENA", "EXTRA", "UNKNOWN") fails closed.
export function validateSaleDeductionConsumingStation(consumingStation) {
  if (consumingStation === undefined || consumingStation === null) {
    return null;
  }
  const station = normalizeStation(consumingStation);
  if (!station) {
    const err = new Error(
      `Invalid consumingStation '${String(consumingStation)}' for SaleDeduction`
    );
    err.status = 400;
    err.code = "INVALID_CONSUMING_STATION";
    throw err;
  }
  return station;
}

// Deterministic SaleDeduction idempotency key builder (WP-SHARED-STOCK-INDEX-3A).
// Canonical stations (KITCHEN, BARISTA, HOT_DRINK) produce station-scoped keys;
// null/undefined preserve the legacy key shape; invalid non-null values throw.
export function buildSaleDeductionIdempotencyKey({
  orderId,
  itemId,
  consumingStation = null,
} = {}) {
  const oid = String(orderId ?? "").trim();
  const iid = String(itemId ?? "").trim();
  const station = validateSaleDeductionConsumingStation(consumingStation);
  if (station) {
    return `sale:${oid}:${iid}:${station}`;
  }
  return `sale:${oid}:${iid}`;
}

// True when `value` names a recognized station OR the explicit MAIN store
// provenance token `preferredStoreForStation` already maps to MAIN. Used to
// distinguish known provenance from unknown/invalid values that must fail
// closed. Order-creation snapshots only ever write canonical STATION_VALUES;
// MAIN is accepted on read solely for explicit, unambiguous provenance and
// existing preferred-store mapping. Unknown/empty values return false.
export function isKnownStation(value) {
  if (typeof value !== "string") return false;
  const s = value.trim().toUpperCase();
  return s === "MAIN" || STATION_VALUES.includes(s);
}

// Supported legacy order-line `type` -> station mapping for orders written
// before an explicit `station` snapshot was persisted. Only the three canonical
// types map; any other value is ambiguous and yields null.
export const LEGACY_ORDER_LINE_TYPE_TO_STATION = Object.freeze({
  FOOD: STATIONS.KITCHEN,
  DRINK: STATIONS.BARISTA,
  HOT_DRINK: STATIONS.HOT_DRINK,
});

export function stationFromOrderLineType(type) {
  if (typeof type !== "string") return null;
  return LEGACY_ORDER_LINE_TYPE_TO_STATION[type.trim().toUpperCase()] ?? null;
}

// Resolve a single authoritative station for a catalog-backed order line,
// reusing canonical station resolution. Never consults client-supplied station
// fields. Returns null when no valid station can be established so the caller
// can reject or fail closed rather than guessing.
export function resolveOrderLineStation(item) {
  return normalizeStation(resolveMenuItemStation(item));
}
