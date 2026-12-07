// stationWorkspaceUi.js — WP-2J pure helpers for the Station Inventory & Recipe Workspace.
//
// Pure (no database, no React, no Next.js runtime) so all navigation mapping,
// search/filtering, honest coverage classification, Manager-only entry points,
// and error classification can be unit-tested directly without a live DB.

import { RECIPE_COVERAGE } from "./stationRecipeAccess.js";
import { getSessionErrorKind } from "./clientFetch.js";

export const STATION_WORKSPACE_CONFIG = Object.freeze({
  KITCHEN: Object.freeze({
    station: "KITCHEN",
    stockGroup: "KITCHEN",
    kdsHref: "/kds",
    workspaceHref: "/kds/workspace",
    titleEn: "Kitchen Workspace",
    titleAm: "የኩሽና የስራ ቦታ",
    titleOm: "Iddoo Hojii Kushinaa",
    badge: "KITCHEN",
  }),
  BARISTA: Object.freeze({
    station: "BARISTA",
    stockGroup: "BARISTA",
    kdsHref: "/barista",
    workspaceHref: "/barista/workspace",
    titleEn: "Barista Workspace",
    titleAm: "የባሪስታ የስራ ቦታ",
    titleOm: "Iddoo Hojii Barista",
    badge: "BARISTA",
  }),
  HOT_DRINK: Object.freeze({
    station: "HOT_DRINK",
    stockGroup: "JEBENA",
    kdsHref: "/jebena",
    workspaceHref: "/jebena/workspace",
    titleEn: "Jebena Buna Workspace",
    titleAm: "የጀበና ቡና የስራ ቦታ",
    titleOm: "Iddoo Hojii Jabanaa Buna",
    badge: "JEBENA BUNA",
  }),
});

/**
 * Map a KDS `station` prop ("FOOD" | "DRINK" | "HOT_DRINK") to its workspace route.
 * Fails safe to /kds/workspace.
 *
 * @param {string} kdsStation
 * @returns {string}
 */
export function workspaceHrefForKdsStation(kdsStation) {
  if (kdsStation === "DRINK") return STATION_WORKSPACE_CONFIG.BARISTA.workspaceHref;
  if (kdsStation === "HOT_DRINK") return STATION_WORKSPACE_CONFIG.HOT_DRINK.workspaceHref;
  return STATION_WORKSPACE_CONFIG.KITCHEN.workspaceHref;
}

/**
 * Resolve static display metadata for a station key.
 * Note: API authorization & data scoping always come from the server session role,
 * never from this display helper.
 *
 * @param {string} station
 */
export function getStationWorkspaceConfig(station) {
  return STATION_WORKSPACE_CONFIG[station] || STATION_WORKSPACE_CONFIG.KITCHEN;
}

/**
 * Manager-authorized Recipe / Menu entry points.
 * Station roles cannot mutate Recipes or MenuItem policies directly; these
 * routes are protected by app/manager/layout.js (MANAGER session required).
 */
export function managerRecipeSetupHref(menuItemId) {
  const id = String(menuItemId ?? "").trim();
  if (!id) return "/manager/inventory?tab=recipes";
  return `/manager/inventory?tab=recipes&createMenuId=${encodeURIComponent(id)}`;
}

export function managerRecipeListHref() {
  return "/manager/inventory?tab=recipes";
}

export function managerMenuPolicyHref() {
  return "/manager/menu-crud";
}

/**
 * Honest coverage metadata for each WP-2I `recipeCoverage` status.
 * Never invents coverage or presents `INVALID_RECIPE` as a complete business-validation verdict.
 */
export const COVERAGE_STATUS_ORDER = Object.freeze([
  RECIPE_COVERAGE.COVERED,
  RECIPE_COVERAGE.MISSING_RECIPE,
  RECIPE_COVERAGE.INACTIVE_RECIPE,
  RECIPE_COVERAGE.INVALID_RECIPE,
  RECIPE_COVERAGE.UNTRACKED,
  RECIPE_COVERAGE.UNKNOWN_POLICY,
]);

export function summarizeCoverageCounts(menuItems) {
  const counts = {
    total: 0,
    [RECIPE_COVERAGE.COVERED]: 0,
    [RECIPE_COVERAGE.MISSING_RECIPE]: 0,
    [RECIPE_COVERAGE.INACTIVE_RECIPE]: 0,
    [RECIPE_COVERAGE.INVALID_RECIPE]: 0,
    [RECIPE_COVERAGE.UNTRACKED]: 0,
    [RECIPE_COVERAGE.UNKNOWN_POLICY]: 0,
  };
  for (const item of Array.isArray(menuItems) ? menuItems : []) {
    if (!item || typeof item !== "object") continue;
    counts.total += 1;
    const status = item.recipeCoverage;
    if (Object.prototype.hasOwnProperty.call(counts, status)) {
      counts[status] += 1;
    }
  }
  return counts;
}

export function filterStationInventory(items, query, statusFilter = "ALL") {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? "").trim().toLowerCase();
  return list.filter((it) => {
    if (statusFilter && statusFilter !== "ALL") {
      const s = String(it?.status ?? "").toLowerCase();
      if (statusFilter === "OUT_OF_STOCK" && s !== "out of stock") return false;
      if (statusFilter === "LOW_STOCK" && s !== "low stock") return false;
      if (statusFilter === "IN_STOCK" && s !== "in stock") return false;
    }
    if (!q) return true;
    const name = String(it?.name ?? "").toLowerCase();
    const cat = String(it?.category ?? "").toLowerCase();
    const unit = String(it?.unit ?? "").toLowerCase();
    const status = String(it?.status ?? "").toLowerCase();
    return name.includes(q) || cat.includes(q) || unit.includes(q) || status.includes(q);
  });
}

export function filterStationMenuItems(items, query, coverageFilter = "ALL") {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? "").trim().toLowerCase();
  return list.filter((it) => {
    if (coverageFilter && coverageFilter !== "ALL" && it?.recipeCoverage !== coverageFilter) {
      return false;
    }
    if (!q) return true;
    const name = String(it?.name ?? "").toLowerCase();
    const cat = String(it?.category ?? "").toLowerCase();
    const policy = String(it?.inventoryPolicy ?? "").toLowerCase();
    return name.includes(q) || cat.includes(q) || policy.includes(q);
  });
}

export function filterStationRecipes(recipes, query, activeFilter = "ALL") {
  const list = Array.isArray(recipes) ? recipes : [];
  const q = String(query ?? "").trim().toLowerCase();
  return list.filter((r) => {
    const active = r?.isActive !== false;
    if (activeFilter === "ACTIVE" && !active) return false;
    if (activeFilter === "INACTIVE" && active) return false;
    if (!q) return true;
    const menuName = String(r?.menuItem?.name ?? "").toLowerCase();
    const menuCat = String(r?.menuItem?.category ?? "").toLowerCase();
    const ingMatch = (Array.isArray(r?.ingredients) ? r.ingredients : []).some((ing) =>
      String(ing?.name ?? "").toLowerCase().includes(q)
    );
    return menuName.includes(q) || menuCat.includes(q) || ingMatch;
  });
}

/**
 * Classify a fetch/API error from `/api/station/*` without assuming strings.
 *
 * @param {unknown} err
 * @returns {{ kind: string, message: string }}
 */
export function classifyStationApiError(err) {
  const sessionKind = getSessionErrorKind(err);
  if (sessionKind) {
    return { kind: "session", sessionKind, message: err?.message || "Session expired" };
  }
  const status = err?.status;
  const code = err?.data?.code || err?.code || "";
  if (status === 403) {
    return { kind: "forbidden", message: err?.message || "Forbidden" };
  }
  if (status === 400 && code === "INVALID_CURSOR") {
    return { kind: "invalidCursor", message: err?.message || "Invalid pagination cursor" };
  }
  if (status === 404) {
    return { kind: "notFound", message: err?.message || "Not found" };
  }
  if (status === 429) {
    return { kind: "rateLimited", message: err?.message || "Too many requests" };
  }
  if (status === 503) {
    return { kind: "dbUnavailable", message: err?.message || "Service temporarily unavailable" };
  }
  return { kind: "error", message: err?.message || "Request failed" };
}

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const OBJECT_ID_WRAPPER_RE = /^ObjectId\(['"]?[a-f0-9]{24}['"]?\)$/i;

/**
 * Returns true if `value` is a raw MongoDB ObjectId (24-hex or ObjectId(...) wrapper)
 * or matches one of the explicit internal `forbiddenIds`.
 */
export function isRawBackendIdentifier(value, forbiddenIds = []) {
  if (value == null) return false;
  const text = String(value).trim();
  if (!text) return false;
  if (OBJECT_ID_RE.test(text) || OBJECT_ID_WRAPPER_RE.test(text)) return true;
  for (const id of forbiddenIds) {
    if (id != null && String(id).trim() === text) return true;
  }
  return false;
}

/**
 * Returns a clean user-facing string or `fallback` when `value` is empty,
 * `"null"`, `"undefined"`, or a raw backend identifier.
 */
export function safeStationDisplayText(value, fallback = "", forbiddenIds = []) {
  if (value == null) return fallback;
  const text = String(value).trim();
  if (!text || text === "null" || text === "undefined") return fallback;
  if (isRawBackendIdentifier(text, forbiddenIds)) return fallback;
  return text;
}

export function formatStationPolicyLabel(policy, copy) {
  if (policy === "TRACKED") return copy?.policyTracked ?? "Tracked";
  if (policy === "UNTRACKED") return copy?.policyUntracked ?? "Not tracked";
  return null;
}

export function formatStationInvStatusLabel(status, copy) {
  if (status === "OUT_OF_STOCK") return copy?.statusFilterOut ?? "Out Of Stock";
  if (status === "LOW_STOCK") return copy?.statusFilterLow ?? "Low Stock";
  if (status === "IN_STOCK") return copy?.statusFilterIn ?? "In Stock";
  return safeStationDisplayText(status, copy?.unavailableLabel ?? "Unavailable");
}

export function formatStationAttentionItemDisplay(item, copy) {
  const unavailable = copy?.unavailableLabel ?? "Unavailable";
  const forbidden = [item?.itemId, item?.id, item?._id];
  return {
    name: safeStationDisplayText(item?.name, unavailable, forbidden),
    derivedStatusLabel: formatStationInvStatusLabel(item?.derivedStatus, copy),
    persistedStatusLabel: formatStationInvStatusLabel(item?.persistedStatus, copy),
  };
}

export function formatStationInventoryDisplay(item, copy) {
  const unavailable = copy?.unavailableLabel ?? "Unavailable";
  const forbidden = [item?.id, item?._id, item?.itemId];
  return {
    name: safeStationDisplayText(item?.name, unavailable, forbidden),
    category: safeStationDisplayText(item?.category, "—", forbidden),
    unit: safeStationDisplayText(item?.unit, "", forbidden),
    statusLabel: formatStationInvStatusLabel(item?.status, copy),
  };
}

export function formatStationMenuItemDisplay(item, copy) {
  const unavailable = copy?.unavailableLabel ?? "Unavailable";
  const forbidden = [item?.id, item?._id, item?.menuItemId];
  return {
    name: safeStationDisplayText(item?.name, unavailable, forbidden),
    category: safeStationDisplayText(item?.category, copy?.generalCategory ?? "General", forbidden),
    policyLabel: formatStationPolicyLabel(item?.inventoryPolicy, copy),
  };
}

export function formatStationRecipeDisplay(recipe, copy) {
  const unavailable = copy?.unavailableLabel ?? "Unavailable";
  const forbiddenRecipe = [recipe?.id, recipe?._id, recipe?.menuItemId];
  const ingredients = (Array.isArray(recipe?.ingredients) ? recipe.ingredients : []).map((ing) => {
    const forbiddenIng = [ing?.inventoryItemId, ing?.id, ing?._id];
    return {
      ...ing,
      displayName: safeStationDisplayText(ing?.name, copy?.unknownIngredient ?? unavailable, forbiddenIng),
      displayUnit: safeStationDisplayText(ing?.unit, "", forbiddenIng),
    };
  });
  return {
    menuName: safeStationDisplayText(recipe?.menuItem?.name, unavailable, forbiddenRecipe),
    menuCategory: safeStationDisplayText(recipe?.menuItem?.category, null, forbiddenRecipe),
    ingredients,
  };
}
