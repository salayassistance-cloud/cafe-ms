// stationDashboardService.js — WP-2K station-scoped operational dashboard service.
//
// Read-only, server-derived station scope. Never accepts client-controlled
// station/stockGroup overrides, never mutates inventory or recipes, and never
// exposes financial fields (cost, price, margin, valuation), supplier data,
// or internal CAS/generation tokens.
//
// Canonical semantics reused (no duplicated rules):
//   * `availableStockOf`, `deriveInventoryStatus`, `INVENTORY_STATUS` from lib/inventoryStatus.js
//   * `filterMenuItemsForStation`, `serializeStationMenuItem` from lib/stationMenuCatalog.js
//   * `classifyRecipeCoverage`, `RECIPE_COVERAGE` from lib/stationRecipeAccess.js
//   * `isRecipeActive` from lib/inventoryReservationRules.js

import {
  availableStockOf,
  deriveInventoryStatus,
  INVENTORY_STATUS,
} from "./inventoryStatus.js";
import { filterMenuItemsForStation, serializeStationMenuItem } from "./stationMenuCatalog.js";
import { classifyRecipeCoverage, RECIPE_COVERAGE } from "./stationRecipeAccess.js";
import { isRecipeActive } from "./inventoryReservationRules.js";
import { getInventoryItemModel } from "./models/InventoryItem.js";
import { getMenuItemModel } from "./models/MenuItem.js";
import { getRecipeModel } from "./models/Recipe.js";

export const ATTENTION_LIST_LIMIT = 50;

export const INVENTORY_ATTENTION_REASON = Object.freeze({
  ZERO_AVAILABLE: "ZERO_AVAILABLE",
  BELOW_MINIMUM: "BELOW_MINIMUM",
  STATUS_CONFLICT: "STATUS_CONFLICT",
});

/**
 * Pure classification of a single InventoryItem's operational health.
 *
 * Rules:
 *   - availableStock = currentStock - reservedStock (canonical availableStockOf)
 *   - derivedStatus = deriveInventoryStatus(currentStock, minimumStock, reservedStock)
 *   - minimumStock === 0 with availableStock > 0 is IN_STOCK (never low stock)
 *   - availableStock <= 0 is ZERO_AVAILABLE (Out Of Stock)
 *   - 0 < availableStock <= minimumStock (when minimumStock > 0) is BELOW_MINIMUM (Low Stock)
 *   - persistedStatus !== derivedStatus (when persistedStatus is non-empty) is flagged
 *     as STATUS_CONFLICT without silently reinterpreting the persisted status.
 *
 * @param {object} doc
 */
export function evaluateStationInventoryItem(doc) {
  if (!doc || typeof doc !== "object") return null;

  const currentStock = Number(doc.currentStock);
  const reservedStock = Number(doc.reservedStock);
  const minimumStockRaw = Number(doc.minimumStock);
  const minimumStock = Number.isFinite(minimumStockRaw) && minimumStockRaw >= 0 ? minimumStockRaw : 0;

  const available = availableStockOf(
    Number.isFinite(currentStock) ? currentStock : 0,
    Number.isFinite(reservedStock) ? reservedStock : 0
  );
  const availableStock = Math.max(0, available);
  const derivedStatus = deriveInventoryStatus(
    Number.isFinite(currentStock) ? currentStock : 0,
    minimumStock,
    Number.isFinite(reservedStock) ? reservedStock : 0
  );

  const persistedStatus = doc.status != null && String(doc.status).trim() !== ""
    ? String(doc.status).trim()
    : null;
  const statusConflict = Boolean(persistedStatus && persistedStatus !== derivedStatus);

  const reasons = [];
  if (available <= 0) {
    reasons.push(INVENTORY_ATTENTION_REASON.ZERO_AVAILABLE);
  } else if (minimumStock > 0 && available <= minimumStock) {
    reasons.push(INVENTORY_ATTENTION_REASON.BELOW_MINIMUM);
  }
  if (statusConflict) {
    reasons.push(INVENTORY_ATTENTION_REASON.STATUS_CONFLICT);
  }

  return {
    itemId: String(doc._id || doc.id || ""),
    name: String(doc.name ?? ""),
    category: doc.category ? String(doc.category) : null,
    stockGroup: doc.stockGroup || null,
    unit: String(doc.unit ?? ""),
    availableStock,
    minimumStock,
    derivedStatus,
    persistedStatus,
    statusConflict,
    needsAttention: reasons.length > 0,
    reasons,
  };
}

/**
 * Pure station inventory summary + bounded attention list over a station's
 * scoped InventoryItem documents. Each item is counted once (no double-counting).
 *
 * @param {Array<object>} docs
 * @param {string} expectedStockGroup
 * @param {number} attentionLimit
 */
export function summarizeStationInventory(
  docs,
  expectedStockGroup,
  attentionLimit = ATTENTION_LIST_LIMIT
) {
  const summary = {
    totalItems: 0,
    inStockCount: 0,
    lowStockCount: 0,
    zeroAvailableCount: 0,
    positiveAvailableCount: 0,
    statusConflictCount: 0,
    attentionCount: 0,
  };

  const attentionAll = [];

  for (const doc of Array.isArray(docs) ? docs : []) {
    if (!doc || typeof doc !== "object") continue;
    // Defense in depth: only count items belonging to the server-derived stockGroup
    if (expectedStockGroup && doc.stockGroup !== expectedStockGroup) continue;

    const evaluated = evaluateStationInventoryItem(doc);
    if (!evaluated) continue;

    summary.totalItems += 1;
    if (evaluated.availableStock > 0) {
      summary.positiveAvailableCount += 1;
    } else {
      summary.zeroAvailableCount += 1;
    }

    if (evaluated.derivedStatus === INVENTORY_STATUS.OUT_OF_STOCK) {
      // zeroAvailableCount already tracks available <= 0
    } else if (evaluated.derivedStatus === INVENTORY_STATUS.LOW_STOCK) {
      summary.lowStockCount += 1;
    } else {
      summary.inStockCount += 1;
    }

    if (evaluated.statusConflict) {
      summary.statusConflictCount += 1;
    }

    if (evaluated.needsAttention) {
      summary.attentionCount += 1;
      attentionAll.push(evaluated);
    }
  }

  attentionAll.sort((a, b) => {
    if (a.availableStock !== b.availableStock) return a.availableStock - b.availableStock;
    return a.name.localeCompare(b.name);
  });

  const attentionItems = attentionAll.slice(0, attentionLimit);

  return {
    summary,
    attentionItems,
    attentionTotal: attentionAll.length,
    attentionTruncated: attentionAll.length > attentionLimit,
  };
}

/**
 * Pure station MenuItem + Recipe coverage aggregation.
 * Preserves TRACKED / UNTRACKED / UNKNOWN policy boundaries and qualifies
 * INVALID_RECIPE as structural usability only.
 *
 * @param {Array<object>} stationMenuDocs already filtered via filterMenuItemsForStation
 * @param {Array<object>} recipes matching Recipe docs for stationMenuDocs
 * @param {number} attentionLimit
 */
export function computeStationCoverageSummary(
  stationMenuDocs,
  recipes,
  attentionLimit = ATTENTION_LIST_LIMIT
) {
  const recipeByMenuId = new Map(
    (Array.isArray(recipes) ? recipes : []).map((r) => [String(r.menuItemId), r])
  );

  const summary = {
    totalMenuItems: 0,
    trackedCount: 0,
    coveredCount: 0,
    missingRecipeCount: 0,
    inactiveRecipeCount: 0,
    invalidRecipeCount: 0,
    needsRecipeAttentionCount: 0,
    untrackedCount: 0,
    unknownPolicyCount: 0,
    totalRecipes: 0,
    activeRecipesCount: 0,
    inactiveRecipesCount: 0,
  };

  const missingRecipeItems = [];
  const inactiveRecipeItems = [];
  const invalidRecipeItems = [];
  const unknownPolicyItems = [];

  for (const menuItem of Array.isArray(stationMenuDocs) ? stationMenuDocs : []) {
    if (!menuItem || typeof menuItem !== "object") continue;
    if (menuItem.isDeleted === true) continue;

    const recipe = recipeByMenuId.get(String(menuItem._id)) || null;
    const serialized = serializeStationMenuItem(menuItem, recipe);
    if (!serialized) continue;

    summary.totalMenuItems += 1;

    if (recipe) {
      summary.totalRecipes += 1;
      if (isRecipeActive(recipe)) {
        summary.activeRecipesCount += 1;
      } else {
        summary.inactiveRecipesCount += 1;
      }
    }

    switch (serialized.recipeCoverage) {
      case RECIPE_COVERAGE.COVERED:
        summary.trackedCount += 1;
        summary.coveredCount += 1;
        break;
      case RECIPE_COVERAGE.MISSING_RECIPE:
        summary.trackedCount += 1;
        summary.missingRecipeCount += 1;
        summary.needsRecipeAttentionCount += 1;
        missingRecipeItems.push(serialized);
        break;
      case RECIPE_COVERAGE.INACTIVE_RECIPE:
        summary.trackedCount += 1;
        summary.inactiveRecipeCount += 1;
        summary.needsRecipeAttentionCount += 1;
        inactiveRecipeItems.push(serialized);
        break;
      case RECIPE_COVERAGE.INVALID_RECIPE:
        summary.trackedCount += 1;
        summary.invalidRecipeCount += 1;
        summary.needsRecipeAttentionCount += 1;
        invalidRecipeItems.push(serialized);
        break;
      case RECIPE_COVERAGE.UNTRACKED:
        summary.untrackedCount += 1;
        break;
      default:
        summary.unknownPolicyCount += 1;
        unknownPolicyItems.push(serialized);
        break;
    }
  }

  return {
    summary,
    attention: {
      missingRecipeItems: missingRecipeItems.slice(0, attentionLimit),
      missingRecipeTruncated: missingRecipeItems.length > attentionLimit,
      inactiveRecipeItems: inactiveRecipeItems.slice(0, attentionLimit),
      inactiveRecipeTruncated: inactiveRecipeItems.length > attentionLimit,
      invalidRecipeItems: invalidRecipeItems.slice(0, attentionLimit),
      invalidRecipeTruncated: invalidRecipeItems.length > attentionLimit,
      unknownPolicyItems: unknownPolicyItems.slice(0, attentionLimit),
      unknownPolicyTruncated: unknownPolicyItems.length > attentionLimit,
    },
    qualifications: {
      invalidRecipeNote:
        "INVALID_RECIPE reflects structural recipe usability only; full stock-area and unit validation is enforced by Manager write checks.",
    },
  };
}

/**
 * Fetch station-scoped inventory summary & attention list from MongoDB.
 * Uses a single bounded projection query filtered by server-derived `stockGroup`.
 */
async function loadStationInventoryDashboard(conn, stockGroup) {
  const InventoryItem = getInventoryItemModel(conn);
  const docs = await InventoryItem.find({ stockGroup })
    .select("name category stockGroup unit currentStock reservedStock minimumStock status")
    .lean();
  return summarizeStationInventory(docs, stockGroup, ATTENTION_LIST_LIMIT);
}

/**
 * Fetch station-scoped MenuItem & Recipe coverage summary from MongoDB.
 * Bounded catalog read + single batch Recipe lookup (no N+1).
 */
async function loadStationCoverageDashboard(conn, station) {
  const MenuItem = getMenuItemModel(conn);
  const Recipe = getRecipeModel(conn);

  const menuDocs = await MenuItem.find({ isDeleted: { $ne: true } })
    .select("_id name category categoryType station targetStation isAvailable isDeleted inventoryPolicy")
    .lean();

  const stationMenuDocs = filterMenuItemsForStation(menuDocs, station);
  const menuIds = stationMenuDocs.map((m) => String(m._id));

  const recipes = menuIds.length
    ? await Recipe.find({ menuItemId: { $in: menuIds } })
        .select("menuItemId ingredients isActive")
        .lean()
    : [];

  return computeStationCoverageSummary(stationMenuDocs, recipes, ATTENTION_LIST_LIMIT);
}

/**
 * Build the complete station dashboard payload with honest partial-failure handling.
 * Never returns fake zero counts if a subsystem read fails.
 */
export async function getStationDashboard(conn, scope) {
  const [invResult, covResult] = await Promise.allSettled([
    loadStationInventoryDashboard(conn, scope.stockGroup),
    loadStationCoverageDashboard(conn, scope.station),
  ]);

  const inventoryOk = invResult.status === "fulfilled";
  const coverageOk = covResult.status === "fulfilled";

  if (!inventoryOk && !coverageOk) {
    throw invResult.reason || covResult.reason || new Error("Failed to load station dashboard");
  }

  return {
    station: scope.station,
    stockGroup: scope.stockGroup,
    generatedAt: new Date().toISOString(),
    partial: !inventoryOk || !coverageOk,
    inventory: inventoryOk ? invResult.value : null,
    inventoryError: inventoryOk ? null : "Unable to load station inventory summary.",
    coverage: coverageOk ? covResult.value : null,
    coverageError: coverageOk ? null : "Unable to load station recipe coverage summary.",
  };
}
