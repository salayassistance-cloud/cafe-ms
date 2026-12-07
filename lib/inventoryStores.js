// Canonical physical store definitions for BONO multi-store inventory (Phase S2.5 / WP-1).
//
// These represent the four physical custody locations within the single
// authoritative BONO inventory architecture:
//   - MAIN: Central warehouse / Main Store
//   - KITCHEN: Kitchen Store
//   - BARISTA: Barista Store
//   - JEBENA: Jebena Buna Store (HOT_DRINK)
//
// Physical store custody is decoupled from taxonomic `stockGroup` (lib/inventoryCategories.js).
// Stores represent WHERE physical items reside, while `stockGroup` represents WHAT an item is.

export const INVENTORY_STORE = Object.freeze({
  MAIN: "MAIN",
  KITCHEN: "KITCHEN",
  BARISTA: "BARISTA",
  JEBENA: "JEBENA",
});

export const INVENTORY_STORE_VALUES = Object.freeze(Object.values(INVENTORY_STORE));

export const INVENTORY_STORE_LABELS = Object.freeze({
  MAIN: "Main Store",
  KITCHEN: "Kitchen Store",
  BARISTA: "Barista Store",
  JEBENA: "Jebena Buna Store",
});

export function isInventoryStore(value) {
  return typeof value === "string" && INVENTORY_STORE_VALUES.includes(value);
}

// Normalizes a store key: trims, upper-cases, and checks against canonical values.
// Returns canonical store identifier string or null if empty/invalid.
export function normalizeInventoryStore(value) {
  if (value == null) return null;
  const text = String(value).trim().toUpperCase();
  if (!text) return null;
  return isInventoryStore(text) ? text : null;
}

export function inventoryStoreLabel(value) {
  const store = normalizeInventoryStore(value);
  return store ? INVENTORY_STORE_LABELS[store] : null;
}

// WP-3.9.1: Generates canonical 4-store balance structure with initial stock in MAIN.
// Invariant: sum(onHand) == initialMainStock, sum(reserved) == 0.
export function createDefaultStoreBalances(initialMainStock = 0) {
  const stock = Number.isFinite(Number(initialMainStock)) && Number(initialMainStock) > 0
    ? Math.round(Number(initialMainStock) * 1000) / 1000
    : 0;
  return {
    [INVENTORY_STORE.MAIN]: { onHand: stock, reserved: 0, generation: 0 },
    [INVENTORY_STORE.KITCHEN]: { onHand: 0, reserved: 0, generation: 0 },
    [INVENTORY_STORE.BARISTA]: { onHand: 0, reserved: 0, generation: 0 },
    [INVENTORY_STORE.JEBENA]: { onHand: 0, reserved: 0, generation: 0 },
  };
}
