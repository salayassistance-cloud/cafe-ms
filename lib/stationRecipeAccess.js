// stationRecipeAccess.js — WP-2I station-scoped Recipe read helpers.
//
// Pure (no database, no Next.js runtime). Station ownership is always derived
// from the authoritative MenuItem station resolution
// (`lib/menuStation.js#resolveMenuItemStation`), never from Recipe ingredient
// names, MenuItem display names, or client-supplied station values.
//
// Projection is an explicit operational allowlist. The canonical Manager
// serializer (`lib/recipeService.js#serializeRecipe`) is deliberately NOT
// reused because it exposes `menuItem.price` (financial) — a station payload
// must never carry cost or price.

import { getLocalizedSingleString } from "./displayName.js";
import { normalizeStation, resolveMenuItemStation } from "./menuStation.js";
import {
  INVENTORY_POLICY,
  INVENTORY_POLICY_UNKNOWN,
  isTrackedRecipeUsable,
  resolveInventoryPolicy,
} from "./inventoryPolicy.js";
import { isRecipeActive } from "./inventoryReservationRules.js";

export const RECIPE_COVERAGE = Object.freeze({
  COVERED: "COVERED",
  MISSING_RECIPE: "MISSING_RECIPE",
  INACTIVE_RECIPE: "INACTIVE_RECIPE",
  INVALID_RECIPE: "INVALID_RECIPE",
  UNTRACKED: "UNTRACKED",
  UNKNOWN_POLICY: "UNKNOWN_POLICY",
});

export const STATION_RECIPE_FIELDS = Object.freeze([
  "_id",
  "id",
  "menuItemId",
  "menuItem",
  "station",
  "ingredients",
  "ingredientsCount",
  "isActive",
]);

export const STATION_RECIPE_INGREDIENT_FIELDS = Object.freeze([
  "inventoryItemId",
  "name",
  "quantity",
  "unit",
]);

/**
 * Resolve the authoritative station for a MenuItem, normalized to the
 * canonical vocabulary. Invalid/unknown values return null (fail closed).
 *
 * @param {object|null|undefined} menuItem
 * @returns {"KITCHEN"|"BARISTA"|"HOT_DRINK"|null}
 */
export function resolveRecipeStation(menuItem) {
  if (!menuItem || typeof menuItem !== "object") return null;
  return normalizeStation(resolveMenuItemStation(menuItem));
}

/**
 * True only when the MenuItem's authoritative station is the requested one.
 *
 * @param {object|null|undefined} menuItem
 * @param {unknown} station
 */
export function isRecipeOwnedByStation(menuItem, station) {
  const expected = normalizeStation(station);
  if (!expected) return false;
  return resolveRecipeStation(menuItem) === expected;
}

/**
 * Classify Recipe coverage for a station MenuItem without inventing policy,
 * Recipe presence, or activation state.
 *
 * TRACKED:
 *   no Recipe                     -> MISSING_RECIPE
 *   explicit isActive === false   -> INACTIVE_RECIPE
 *   active but unusable rows      -> INVALID_RECIPE
 *   active and usable             -> COVERED
 * UNTRACKED                      -> UNTRACKED
 * UNKNOWN / historical EXTERNAL  -> UNKNOWN_POLICY (policy is preserved as
 *                                   UNKNOWN for operational reads)
 *
 * @param {object|null|undefined} menuItem
 * @param {object|null|undefined} recipe
 * @returns {{policy: "TRACKED"|"UNTRACKED"|"UNKNOWN", status: string}}
 */
export function classifyRecipeCoverage(menuItem, recipe) {
  const resolvedPolicy = resolveInventoryPolicy(menuItem);

  if (resolvedPolicy === INVENTORY_POLICY.TRACKED) {
    if (!recipe) {
      return { policy: INVENTORY_POLICY.TRACKED, status: RECIPE_COVERAGE.MISSING_RECIPE };
    }
    if (!isRecipeActive(recipe)) {
      return { policy: INVENTORY_POLICY.TRACKED, status: RECIPE_COVERAGE.INACTIVE_RECIPE };
    }
    if (!isTrackedRecipeUsable(recipe)) {
      return { policy: INVENTORY_POLICY.TRACKED, status: RECIPE_COVERAGE.INVALID_RECIPE };
    }
    return { policy: INVENTORY_POLICY.TRACKED, status: RECIPE_COVERAGE.COVERED };
  }

  if (resolvedPolicy === INVENTORY_POLICY.UNTRACKED) {
    return { policy: INVENTORY_POLICY.UNTRACKED, status: RECIPE_COVERAGE.UNTRACKED };
  }

  // UNKNOWN and historical EXTERNAL remain unclassified operational reads.
  return { policy: INVENTORY_POLICY_UNKNOWN, status: RECIPE_COVERAGE.UNKNOWN_POLICY };
}

function localizedName(value) {
  if (value && typeof value === "object") return getLocalizedSingleString(value);
  return value == null ? "" : String(value);
}

/**
 * Operational Recipe projection for a station role.
 *
 * The caller must have already proven station ownership (list scope or the
 * individual-read ownership check). Financial fields (price/cost/margin) and
 * version/CAS tokens are never emitted.
 *
 * @param {object|null|undefined} recipe lean Recipe
 * @param {object|null|undefined} menuItem lean MenuItem
 * @param {Map<string, object>} inventoryMap inventory item id -> lean doc
 * @returns {object|null}
 */
export function serializeStationRecipe(recipe, menuItem, inventoryMap) {
  if (!recipe || typeof recipe !== "object") return null;

  const ingredients = (Array.isArray(recipe.ingredients) ? recipe.ingredients : []).map(
    (ingredient) => {
      const id = String(ingredient?.inventoryItemId ?? "").trim();
      const inventory = inventoryMap?.get?.(id) || null;
      return {
        inventoryItemId: id,
        name: inventory ? String(inventory.name ?? "") : null,
        quantity: Number(ingredient?.quantity),
        unit: String(ingredient?.unit ?? ""),
      };
    }
  );

  const menu = menuItem
    ? {
        _id: String(menuItem._id),
        name: localizedName(menuItem.name),
        category: menuItem.category ? String(menuItem.category) : null,
        categoryType: menuItem.categoryType || null,
        isAvailable: menuItem.isAvailable !== false,
      }
    : null;

  return {
    _id: String(recipe._id),
    id: String(recipe._id),
    menuItemId: String(recipe.menuItemId ?? ""),
    menuItem: menu,
    station: resolveRecipeStation(menuItem),
    ingredients,
    ingredientsCount: ingredients.length,
    isActive: isRecipeActive(recipe),
  };
}
