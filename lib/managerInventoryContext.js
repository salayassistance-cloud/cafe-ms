// managerInventoryContext.js — WP-2N pure helpers for station-aware Manager Inventory UI.
//
// Reuses canonical domain rules (no parallel calculations):
//   * `availableStockOf`, `deriveInventoryStatus`, `INVENTORY_STATUS` (lib/inventoryStatus.js)
//   * `resolveMenuItemStation`, `STATIONS` (lib/menuStation.js)
//   * `STOCK_GROUP` (lib/inventoryCategories.js)

import {
  availableStockOf,
  deriveInventoryStatus,
  INVENTORY_STATUS,
} from "./inventoryStatus.js";
import { resolveMenuItemStation, STATIONS } from "./menuStation.js";
import { stationForStockGroup, STOCK_GROUP } from "./inventoryCategories.js";
import { normalizeUnit } from "./inventoryUnits.js";

export const MANAGER_WORKSPACE_SCOPES = Object.freeze([
  "ALL",
  STOCK_GROUP.KITCHEN,
  STOCK_GROUP.BARISTA,
  STOCK_GROUP.JEBENA,
  "UNASSIGNED",
]);

const SCOPE_TO_STATION = Object.freeze({
  [STOCK_GROUP.KITCHEN]: STATIONS.KITCHEN,
  [STOCK_GROUP.BARISTA]: STATIONS.BARISTA,
  [STOCK_GROUP.JEBENA]: STATIONS.HOT_DRINK,
});

export function stockGroupOfItem(item) {
  return item?.stockGroup || item?.categoryGroup || null;
}

/**
 * Map a Manager workspace scope ("KITCHEN" | "BARISTA" | "JEBENA" | "EXTRA" | "ALL" | "UNASSIGNED")
 * to its canonical MenuItem preparation station, or null if not a preparation station.
 * EXTRA is Manager-managed and is NEVER treated as a preparation station.
 */
export function stationForWorkspaceScope(scope) {
  return SCOPE_TO_STATION[scope] || null;
}

export function isPreparationStationScope(scope) {
  return stationForWorkspaceScope(scope) !== null;
}

/**
 * Filter InventoryItems by workspace scope, search query, and derived operational status.
 */
export function filterItemsByWorkspaceScope(
  items,
  scope = "ALL",
  searchQuery = "",
  statusFilter = "ALL"
) {
  const list = Array.isArray(items) ? items : [];
  const q = String(searchQuery ?? "").trim().toLowerCase();

  return list.filter((it) => {
    if (!it || typeof it !== "object") return false;
    const sg = stockGroupOfItem(it);
    if (scope === "UNASSIGNED") {
      if (sg) return false;
    } else if (scope !== "ALL") {
      if (sg !== scope) return false;
    }

    if (statusFilter && statusFilter !== "ALL") {
      const derived = deriveInventoryStatus(
        it.currentStock,
        it.minimumStock,
        it.reservedStock
      );
      if (statusFilter === "OUT_OF_STOCK" && derived !== INVENTORY_STATUS.OUT_OF_STOCK) {
        return false;
      }
      if (statusFilter === "LOW_STOCK" && derived !== INVENTORY_STATUS.LOW_STOCK) {
        return false;
      }
      if (statusFilter === "IN_STOCK" && derived !== INVENTORY_STATUS.IN_STOCK) {
        return false;
      }
    }

    if (!q) return true;
    const name = String(it.name ?? "").toLowerCase();
    const cat = String(it.category ?? "").toLowerCase();
    const unit = String(it.unit ?? "").toLowerCase();
    return name.includes(q) || cat.includes(q) || unit.includes(q);
  });
}

/**
 * Compute Manager KPI summary metrics for the selected workspace scope.
 * Uses server `globalOverview` when scope === "ALL"; otherwise computes
 * strictly over the scoped items using canonical `deriveInventoryStatus` and
 * `currentStock * cost` valuation (matching lib/inventoryDashboardService.js).
 */
export function computeWorkspaceSummaryMetrics(
  items,
  scope = "ALL",
  serverOverviewOrByScope = null,
  itemsTruncated = false
) {
  const scopedBucket =
    serverOverviewOrByScope &&
      typeof serverOverviewOrByScope === "object" &&
      serverOverviewOrByScope[scope] &&
      typeof serverOverviewOrByScope[scope] === "object"
      ? serverOverviewOrByScope[scope]
      : scope === "ALL" &&
        serverOverviewOrByScope &&
        typeof serverOverviewOrByScope === "object" &&
        serverOverviewOrByScope.totalItems != null
        ? serverOverviewOrByScope
        : null;

  if (scopedBucket) {
    const totalItems = Number(scopedBucket.totalItems) || 0;
    const lowStockCount = Number(scopedBucket.lowStockCount) || 0;
    const outOfStockCount = Number(scopedBucket.outOfStockCount) || 0;
    const inStockCount =
      scopedBucket.inStockCount != null
        ? Number(scopedBucket.inStockCount) || 0
        : Math.max(0, totalItems - lowStockCount - outOfStockCount);
    const inventoryValue =
      Math.round((Number(scopedBucket.inventoryValue) || 0) * 100) / 100;
    return {
      totalItems,
      lowStockCount,
      outOfStockCount,
      inStockCount,
      inventoryValue,
      source: "server_overview",
      truncated: false,
    };
  }

  const scoped = filterItemsByWorkspaceScope(items, scope, "", "ALL");
  let lowStockCount = 0;
  let outOfStockCount = 0;
  let inStockCount = 0;
  let inventoryValue = 0;

  for (const it of scoped) {
    const status = deriveInventoryStatus(
      it.currentStock,
      it.minimumStock,
      it.reservedStock
    );
    if (status === INVENTORY_STATUS.OUT_OF_STOCK) outOfStockCount += 1;
    else if (status === INVENTORY_STATUS.LOW_STOCK) lowStockCount += 1;
    else inStockCount += 1;

    const cur = Number(it.currentStock);
    const cost = Number(it.cost);
    if (Number.isFinite(cur) && Number.isFinite(cost)) {
      inventoryValue += cur * cost;
    }
  }

  return {
    totalItems: scoped.length,
    lowStockCount,
    outOfStockCount,
    inStockCount,
    inventoryValue: Math.round(inventoryValue * 100) / 100,
    source: "scoped_items",
    truncated: Boolean(itemsTruncated),
  };
}

/**
 * Filter server alerts ({ lowStock, outOfStock }) by the selected workspace scope.
 */
export function filterAlertsByWorkspaceScope(alerts, items, scope = "ALL") {
  if (!alerts || typeof alerts !== "object") return { lowStock: [], outOfStock: [] };
  if (scope === "ALL") {
    return {
      lowStock: Array.isArray(alerts.lowStock) ? alerts.lowStock : [],
      outOfStock: Array.isArray(alerts.outOfStock) ? alerts.outOfStock : [],
    };
  }
  const itemGroupById = new Map(
    (Array.isArray(items) ? items : []).map((it) => [
      String(it._id || it.id || ""),
      stockGroupOfItem(it),
    ])
  );
  const matches = (alert) => {
    const id = String(alert?.itemId || alert?._id || "");
    if (!itemGroupById.has(id)) return false;
    const sg = itemGroupById.get(id);
    if (scope === "UNASSIGNED") return !sg;
    return sg === scope;
  };
  return {
    lowStock: (Array.isArray(alerts.lowStock) ? alerts.lowStock : []).filter(matches),
    outOfStock: (Array.isArray(alerts.outOfStock) ? alerts.outOfStock : []).filter(matches),
  };
}

/**
 * Filter StockMovements by workspace scope and movement type.
 */
export function filterMovementsByWorkspaceScope(
  movements,
  items,
  scope = "ALL",
  typeFilter = "ALL"
) {
  const list = Array.isArray(movements) ? movements : [];
  const itemGroupById = new Map(
    (Array.isArray(items) ? items : []).map((it) => [
      String(it._id || it.id || ""),
      stockGroupOfItem(it),
    ])
  );

  return list.filter((m) => {
    if (!m || typeof m !== "object") return false;
    if (typeFilter && typeFilter !== "ALL" && m.type !== typeFilter) {
      return false;
    }
    if (scope === "ALL") return true;

    const itemId = String(typeof m.item === "object" ? m.item?._id : m.item || "");
    if (itemGroupById.has(itemId)) {
      const sg = itemGroupById.get(itemId);
      if (scope === "UNASSIGNED") return !sg;
      return sg === scope;
    }

    // Fallback when item is outside the 200-row items cache: check station store custody
    if (
      scope === STOCK_GROUP.KITCHEN ||
      scope === STOCK_GROUP.BARISTA ||
      scope === STOCK_GROUP.JEBENA
    ) {
      return m.storeId === scope || m.fromStore === scope || m.toStore === scope;
    }
    return false;
  });
}

/**
 * Filter MenuItems by workspace scope using canonical `resolveMenuItemStation`.
 * EXTRA and UNASSIGNED are not preparation stations and yield [].
 */
export function filterMenuItemsByWorkspaceScope(menuItems, scope = "ALL") {
  const list = Array.isArray(menuItems) ? menuItems : [];
  if (scope === "ALL") return list;
  const targetStation = stationForWorkspaceScope(scope);
  if (!targetStation) return [];
  return list.filter((m) => m && resolveMenuItemStation(m) === targetStation);
}

/**
 * Filter Recipes by workspace scope using canonical MenuItem station resolution.
 */
export function filterRecipesByWorkspaceScope(recipes, menuItemById, scope = "ALL") {
  const list = Array.isArray(recipes) ? recipes : [];
  if (scope === "ALL") return list;
  const targetStation = stationForWorkspaceScope(scope);
  if (!targetStation) return [];
  return list.filter((r) => {
    if (!r || typeof r !== "object") return false;
    const menuId = String(r.menuItemId || r.menuItem?._id || "");
    const menuItem = (menuItemById && menuItemById.get(menuId)) || r.menuItem || null;
    if (!menuItem) return false;
    return resolveMenuItemStation(menuItem) === targetStation;
  });
}

const ELIGIBLE_EXTRA_STOCK_GROUPS = new Set([
  STOCK_GROUP.KITCHEN,
  STOCK_GROUP.BARISTA,
  STOCK_GROUP.JEBENA,
]);

function normalizeExtraStockGroup(item) {
  return String(item?.stockGroup || item?.category || "").toUpperCase();
}

export function eligibleExtraStockCandidates(items = []) {
  return [...items]
    .filter(
      (item) =>
        item &&
        item.isDeleted !== true &&
        item.isActive !== false &&
        ELIGIBLE_EXTRA_STOCK_GROUPS.has(normalizeExtraStockGroup(item)),
    )
    .sort((a, b) => {
      const groupCmp = normalizeExtraStockGroup(a).localeCompare(normalizeExtraStockGroup(b));
      if (groupCmp !== 0) return groupCmp;
      return String(a?.name || "").localeCompare(String(b?.name || ""));
    });
}

export function availableExtraDesignationCandidates(items = [], extras = [], currentExtraId = null) {
  const takenInventoryIds = new Set(
    (Array.isArray(extras) ? extras : [])
      .filter((ex) => !currentExtraId || String(ex?._id || ex?.id || "") !== String(currentExtraId))
      .map((ex) => String(ex?.inventoryItemId || ""))
      .filter(Boolean),
  );
  return eligibleExtraStockCandidates(items).filter(
    (item) => !takenInventoryIds.has(String(item?._id || item?.id || "")),
  );
}

export function resolveExtraWaiterDisplayUnit(stockUnit) {
  const raw = typeof stockUnit === "string" ? stockUnit.trim() : "";
  if (!raw) return null;
  try {
    return normalizeUnit(raw, "unit").canonicalUnit;
  } catch {
    return null;
  }
}

export function filterExtrasByWorkspace(extras = [], items = [], scope = "ALL") {
  const targetStation = SCOPE_TO_STATION[String(scope || "ALL").toUpperCase()] || null;
  if (!targetStation) return extras;

  const itemById = new Map(items.map((item) => [String(item?._id || ""), item]));
  return extras.filter((extra) => {
    const linked =
      extra?.inventory && typeof extra.inventory === "object"
        ? extra.inventory
        : itemById.get(String(extra?.inventoryItemId || ""));
    const group = normalizeExtraStockGroup(linked) || String(extra?.stockGroup || "").toUpperCase();
    return stationForStockGroup(group) === targetStation;
  });
}

export function buildEditExtraFormDraft(ex) {
  return {
    inventoryItemId: ex?.inventoryItemId ? String(ex.inventoryItemId) : "",
    isAvailable: ex?.isAvailable !== false,
  };
}

export function validateExtraDesignationDraft(form, messages = {}) {
  if (!String(form?.inventoryItemId || "").trim()) {
    return messages.stockRequired || "Please select an eligible station stock item";
  }
  return "";
}

export function buildExtraDesignationPayload(form) {
  return {
    inventoryItemId: String(form?.inventoryItemId || "").trim(),
    isAvailable: form?.isAvailable !== false,
  };
}

export function formatExtraApiError(err, fallback = "Failed to update Extra designation") {
  if (
    err?.code === "EXTRA_ITEM_DUPLICATE_INVENTORY" ||
    (err?.status === 409 && /already exists|duplicate/i.test(err?.message || ""))
  ) {
    return "This InventoryItem is already designated as a Sellable Extra.";
  }
  return err?.message || fallback;
}

export { availableStockOf };
