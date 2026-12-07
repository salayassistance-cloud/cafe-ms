// Pure UI state, filtering, formatting, and query-builder helpers for Manager
// Store Operations workspace (WP-STORE-INVENTORY-INTEGRATION-2).
// Dependency-free so DB-free tests can exercise exact production UI logic.

import {
  INVENTORY_STORE,
  INVENTORY_STORE_VALUES,
  INVENTORY_STORE_LABELS,
} from "./inventoryStores.js";
import {
  STOCK_ACCESS,
  normalizeStockAccess,
  stockGroupLabel,
} from "./inventoryCategories.js";
import { isSharedStockBadgeVisible } from "./inventorySharedStockUi.js";

function numOrZero(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

export function isStoreEnabledItem(item) {
  return Boolean(item && item.stores && typeof item.stores === "object");
}

export function getStoreBalanceForItem(item, storeKey) {
  if (!isStoreEnabledItem(item)) return null;
  const s = item.stores[storeKey];
  if (!s || typeof s !== "object") return null;
  const onHand = numOrZero(s.onHand);
  const reserved = numOrZero(s.reserved);
  const available =
    s.available != null && Number.isFinite(Number(s.available))
      ? Math.max(0, Number(s.available))
      : Math.max(0, onHand - reserved);
  return { onHand, reserved, available, generation: numOrZero(s.generation) };
}

export function computeStoreSummaries(items = []) {
  const list = Array.isArray(items) ? items : [];
  let legacyCount = 0;

  const byStore = INVENTORY_STORE_VALUES.reduce((acc, storeKey) => {
    let catalogCount = 0;
    let stockedCount = 0;
    let hasIntegrityWarning = false;
    const byUnit = {};

    for (const it of list) {
      const bal = getStoreBalanceForItem(it, storeKey);
      if (!bal) continue;
      catalogCount += 1;
      if (bal.onHand > 0 || bal.reserved > 0) {
        stockedCount += 1;
        const u = it.unit || "unit";
        if (!byUnit[u]) byUnit[u] = { onHand: 0, reserved: 0, available: 0 };
        byUnit[u].onHand += bal.onHand;
        byUnit[u].reserved += bal.reserved;
        byUnit[u].available += bal.available;
      }
      if (bal.reserved > bal.onHand) {
        hasIntegrityWarning = true;
      }
    }

    acc[storeKey] = {
      key: storeKey,
      label: INVENTORY_STORE_LABELS[storeKey] || storeKey,
      catalogCount,
      stockedCount,
      itemCount: stockedCount,
      hasIntegrityWarning,
      byUnit,
    };
    return acc;
  }, {});

  for (const it of list) {
    if (!isStoreEnabledItem(it)) legacyCount += 1;
  }

  return {
    byStore,
    legacyCount,
    totalCatalogCount: list.length,
  };
}

export function filterStoreCatalogItems(
  items = [],
  {
    selectedStore = INVENTORY_STORE.MAIN,
    storeViewMode = "ALL", // 'ALL' | 'ENABLED' | 'LEGACY'
    searchQuery = "",
    statusFilter = "ALL", // 'ALL' | 'IN_STOCK' | 'HELD' | 'LOW'
  } = {}
) {
  const list = Array.isArray(items) ? items : [];
  const q = String(searchQuery || "").trim().toLowerCase();

  return list.filter((it) => {
    const enabled = isStoreEnabledItem(it);
    if (storeViewMode === "ENABLED" && !enabled) return false;
    if (storeViewMode === "LEGACY" && enabled) return false;

    if (q) {
      const matchName = String(it?.name || "").toLowerCase().includes(q);
      const matchCat = String(it?.category || "").toLowerCase().includes(q);
      const matchGroup = String(it?.stockGroup || "").toLowerCase().includes(q);
      if (!matchName && !matchCat && !matchGroup) return false;
    }

    if (statusFilter === "ALL") return true;

    // Never treat stores:null as zero-stock enabled balances
    if (!enabled) return false;

    const bal = getStoreBalanceForItem(it, selectedStore);
    if (!bal) return false;

    if (statusFilter === "IN_STOCK") return bal.onHand > 0;
    if (statusFilter === "HELD") return bal.reserved > 0;
    if (statusFilter === "LOW") {
      const min = numOrZero(it.minimumStock);
      return min > 0 && bal.onHand <= min;
    }
    return true;
  });
}

export function formatStoreOperationOptionLabel(
  item,
  selectedStore = INVENTORY_STORE.MAIN,
  {
    sharedWord = "Shared",
    legacyWord = "Not Store-Enabled",
    availableWord = "Avail",
    unassignedWord = "Unassigned",
    getGroupLabel = stockGroupLabel,
  } = {}
) {
  if (!item) return "";
  const base = `${item.name || ""} (${item.unit || ""})`;
  const groupText = (item.stockGroup && getGroupLabel(item.stockGroup)) || unassignedWord;
  const sharedSuffix = isSharedStockBadgeVisible(item) ? ` · ${sharedWord}` : "";

  if (!isStoreEnabledItem(item)) {
    return `${base} — ${groupText}${sharedSuffix} · ${legacyWord}`;
  }
  const bal = getStoreBalanceForItem(item, selectedStore);
  const avail = bal ? bal.available : 0;
  return `${base} — ${groupText}${sharedSuffix} · ${selectedStore} ${availableWord}: ${avail}`;
}

export function validateTransferSelection(
  item,
  {
    legacyErrorMessage = "This item is not store-enabled yet. Enable Stores for this item before transferring between physical stores.",
    missingItemMessage = "Please select an item",
  } = {}
) {
  if (!item) {
    return { ok: false, error: missingItemMessage };
  }
  if (!isStoreEnabledItem(item)) {
    return { ok: false, error: legacyErrorMessage, code: "LEGACY_TRANSFER_NOT_SUPPORTED" };
  }
  return { ok: true };
}

export function getDefaultReceiveStoreId() {
  return INVENTORY_STORE.MAIN;
}

export function buildStoreItemsQuery({
  page = 1,
  limit = 100,
  searchQuery = "",
  storeMode = "ALL",
} = {}) {
  const params = new URLSearchParams();
  params.set("page", String(Math.max(1, Number(page) || 1)));
  params.set("limit", String(Math.min(200, Math.max(1, Number(limit) || 100))));
  const q = String(searchQuery || "").trim();
  if (q) params.set("q", q);
  if (storeMode && storeMode !== "ALL") params.set("storeMode", storeMode);
  return `/api/inventory/items?${params.toString()}`;
}

export function buildStoreMovementsQuery({
  storeId = null,
  itemId = null,
  limit = 100,
} = {}) {
  const params = new URLSearchParams();
  params.set("limit", String(Math.min(200, Math.max(1, Number(limit) || 100))));
  if (storeId) params.set("storeId", String(storeId));
  if (itemId) params.set("itemId", String(itemId));
  return `/api/inventory/movements?${params.toString()}`;
}

export function isSharedAccessItem(item) {
  return normalizeStockAccess(item?.stockAccess) === STOCK_ACCESS.SHARED && isSharedStockBadgeVisible(item);
}

/**
 * Unwraps the standardized API envelope `{ success: true, data, error: null }`.
 * - Rejects `null`/`undefined` or `success: false` error envelopes rather than
 *   turning failures into empty payloads.
 * - Preserves already-unwrapped legacy response objects without mutating input.
 * - Preserves `data` values such as empty arrays (`[]`) and `0` counts.
 */
export function unwrapApiEnvelope(response) {
  if (response == null || typeof response !== "object") {
    throw new Error("Invalid API response");
  }
  if (response.success === false) {
    throw new Error(response.error || response.message || "API request failed");
  }
  if (
    response.success === true &&
    Object.prototype.hasOwnProperty.call(response, "data")
  ) {
    return response.data;
  }
  if (typeof response.error === "string" && response.error.trim()) {
    throw new Error(response.error);
  }
  return response;
}
