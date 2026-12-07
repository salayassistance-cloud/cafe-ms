// stationMenuCatalog.js — WP-2I station-scoped MenuItem catalog read helpers.
//
// Pure (no database, no Next.js runtime). Station filtering uses the canonical
// MenuItem station resolver only (`resolveMenuItemStation`), so legacy
// `targetStation` / `station` / `categoryType` precedence is identical to
// recipe stock-area validation and order-line station snapshots.
//
// Projection is operational-only: no price, description, image, financial or
// Manager administration fields. `inventoryPolicy` is included because WP-2I
// Phase G/H requires an honest TRACKED/UNTRACKED/UNKNOWN recipe-coverage view
// for the future station workspace; it is never inferred.

import { getLocalizedSingleString } from "./displayName.js";
import { normalizeStation, resolveMenuItemStation } from "./menuStation.js";
import { classifyRecipeCoverage } from "./stationRecipeAccess.js";

export const STATION_MENU_ITEM_FIELDS = Object.freeze([
  "_id",
  "id",
  "name",
  "category",
  "categoryType",
  "station",
  "isAvailable",
  "inventoryPolicy",
  "recipeCoverage",
]);

function localizedName(value) {
  if (value && typeof value === "object") return getLocalizedSingleString(value);
  return value == null ? "" : String(value);
}

/**
 * Keep only active (not soft-deleted) MenuItems whose authoritative station is
 * exactly the requested station. Order is preserved; pagination is applied by
 * the caller with `pageByIdDesc`.
 *
 * @param {Array<object>|null|undefined} menuItems
 * @param {unknown} station
 * @returns {Array<object>}
 */
export function filterMenuItemsForStation(menuItems, station) {
  const target = normalizeStation(station);
  if (!target) return [];
  return (Array.isArray(menuItems) ? menuItems : []).filter((menuItem) => {
    if (!menuItem || typeof menuItem !== "object") return false;
    if (menuItem.isDeleted === true) return false;
    return normalizeStation(resolveMenuItemStation(menuItem)) === target;
  });
}

/**
 * Operational MenuItem projection with honest Recipe coverage.
 *
 * @param {object|null|undefined} menuItem lean MenuItem
 * @param {object|null|undefined} recipe the unique Recipe for this MenuItem, if any
 * @returns {object|null}
 */
export function serializeStationMenuItem(menuItem, recipe) {
  if (!menuItem || typeof menuItem !== "object") return null;

  const coverage = classifyRecipeCoverage(menuItem, recipe);

  return {
    _id: String(menuItem._id),
    id: String(menuItem._id),
    name: localizedName(menuItem.name),
    category: menuItem.category ? String(menuItem.category) : null,
    categoryType: menuItem.categoryType || null,
    station: normalizeStation(resolveMenuItemStation(menuItem)),
    isAvailable: menuItem.isAvailable !== false,
    inventoryPolicy: coverage.policy,
    recipeCoverage: coverage.status,
  };
}
