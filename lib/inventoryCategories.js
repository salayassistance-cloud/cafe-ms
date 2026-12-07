// Canonical inventory categories for the four physically separate stock areas.
//
// `InventoryItem.stockGroup` is the authoritative grouping. It is optional so
// legacy free-text items stay readable and are never guessed into a category
// (no automatic backfill). `category` remains the manager-visible label and is
// independent of the stock group.

export const STOCK_GROUP = Object.freeze({
  KITCHEN: "KITCHEN",
  BARISTA: "BARISTA",
  JEBENA: "JEBENA",
  // Historical read-only marker. Never assignable on new/updated InventoryItems.
  EXTRA: "EXTRA",
});

// Supported, assignable physical stock areas (KITCHEN, BARISTA, JEBENA).
export const STOCK_GROUP_VALUES = Object.freeze([
  STOCK_GROUP.KITCHEN,
  STOCK_GROUP.BARISTA,
  STOCK_GROUP.JEBENA,
]);

// Read-compatibility list for existing Mongoose documents that may hold legacy EXTRA.
export const STOCK_GROUP_READ_VALUES = Object.freeze([
  ...STOCK_GROUP_VALUES,
  STOCK_GROUP.EXTRA,
]);

export const STOCK_GROUP_LABELS = Object.freeze({
  KITCHEN: "Kitchen Stock",
  BARISTA: "Barista Stock",
  JEBENA: "Jebena Buna Stock",
  EXTRA: "Extra Items",
});

// Inventory stock that backs sellable Extra Items lives in the Extra Items
// group. It is still a normal InventoryItem with a canonical unit and stock.
export const EXTRA_ITEM_CATEGORY = STOCK_GROUP_LABELS.EXTRA;

export const EXTRA_ITEM_CATEGORIES = Object.freeze([
  STOCK_GROUP_LABELS.KITCHEN,
  STOCK_GROUP_LABELS.BARISTA,
  STOCK_GROUP_LABELS.JEBENA,
  STOCK_GROUP_LABELS.EXTRA,
]);

export function isStockGroup(value) {
  return typeof value === "string" && STOCK_GROUP_VALUES.includes(value);
}

// Returns a canonical stock group or null for an empty/absent value. Unknown
// values return null; callers that validate user input must reject null when a
// value was actually supplied.
export function normalizeStockGroup(value) {
  if (value == null) return null;
  const text = String(value).trim().toUpperCase();
  if (!text) return null;
  return isStockGroup(text) ? text : null;
}

export function stockGroupLabel(value) {
  const group = normalizeStockGroup(value);
  return group ? STOCK_GROUP_LABELS[group] : null;
}

// Recipe compatibility: a MenuItem's preparation station fixes the stock area
// its recipe may consume. HOT_DRINK is the Jebena Buna station and maps to the
// JEBENA stock area. This is intentionally a station → area mapping only; it is
// never used to guess a stockGroup for an existing inventory record.
export const STATION_STOCK_GROUP = Object.freeze({
  KITCHEN: STOCK_GROUP.KITCHEN,
  BARISTA: STOCK_GROUP.BARISTA,
  HOT_DRINK: STOCK_GROUP.JEBENA,
});

export function stockGroupForStation(station) {
  if (!station) return null;
  return STATION_STOCK_GROUP[String(station).trim().toUpperCase()] || null;
}

export const STOCK_GROUP_STATION = Object.freeze({
  KITCHEN: "KITCHEN",
  BARISTA: "BARISTA",
  JEBENA: "HOT_DRINK",
});

export function stationForStockGroup(stockGroup) {
  const group = normalizeStockGroup(stockGroup);
  if (!group) return null;
  return STOCK_GROUP_STATION[group] || null;
}

// Shared Stock access policy (WP-SHARED-STOCK-3):
// - OWN_STATION: only the station owning the InventoryItem may use it.
// - SHARED: KITCHEN, BARISTA, and HOT_DRINK/JEBENA may all use it.
// Legacy records missing stockAccess normalize safely to OWN_STATION.
export const STOCK_ACCESS = Object.freeze({
  OWN_STATION: "OWN_STATION",
  SHARED: "SHARED",
});

export const STOCK_ACCESS_VALUES = Object.freeze([
  STOCK_ACCESS.OWN_STATION,
  STOCK_ACCESS.SHARED,
]);

export function normalizeStockAccess(value) {
  if (value == null) return STOCK_ACCESS.OWN_STATION;
  const text = String(value).trim().toUpperCase();
  return text === STOCK_ACCESS.SHARED ? STOCK_ACCESS.SHARED : STOCK_ACCESS.OWN_STATION;
}

export function isStockAccessEligibleGroup(stockGroup) {
  const group = normalizeStockGroup(stockGroup);
  return Boolean(group && STOCK_GROUP_VALUES.includes(group));
}

export function canStationUseInventoryItem(item, targetStockGroup) {
  const ownerGroup = normalizeStockGroup(item?.stockGroup);
  const targetGroup = normalizeStockGroup(targetStockGroup);
  if (!isStockAccessEligibleGroup(ownerGroup) || !isStockAccessEligibleGroup(targetGroup)) {
    return false;
  }
  const access = normalizeStockAccess(item?.stockAccess);
  if (access === STOCK_ACCESS.SHARED) {
    return true;
  }
  return ownerGroup === targetGroup;
}
