// recipeIngredientCandidates.js — pure Recipe ingredient candidate filtering.
//
// The Manager Recipe Add/Edit selects must only offer inventory that physically
// lives in the stock area owned by the selected MenuItem's station:
//
//   KITCHEN   → KITCHEN
//   BARISTA   → BARISTA
//   HOT_DRINK → JEBENA
//
// The mapping itself lives ONLY in `inventoryCategories.js`
// (`stockGroupForStation`) and station resolution lives ONLY in
// `menuStation.js` (`resolveMenuItemStation`). This module never invents a
// second taxonomy: unclassified, unknown and EXTRA stock are excluded, and an
// existing saved row is never rewritten. It is dependency-free (relative
// imports, no DB/Next runtime) so the DB-free suite exercises the exact
// production filtering logic used by both Add and Edit.

import { resolveMenuItemStation } from "./menuStation.js";
import {
  canStationUseInventoryItem,
  stockGroupForStation,
} from "./inventoryCategories.js";

export function recipeInventoryItemId(item) {
  return String(item?._id || item?.id || "").trim();
}

/**
 * Resolve the MenuItem's authoritative station and the stock area its recipe
 * may consume. Canonical helpers only — never a client-supplied stockGroup.
 *
 * @param {object|null} menuItem
 * @returns {{ station: string|null, stockGroup: string|null }}
 */
export function recipeStationStockGroup(menuItem) {
  if (!menuItem) return { station: null, stockGroup: null };
  const station = resolveMenuItemStation(menuItem);
  return { station, stockGroup: stockGroupForStation(station) };
}

/**
 * Is an InventoryItem a valid NEW ingredient candidate for the expected area?
 * Null/missing/unknown stock groups and EXTRA stock are never eligible.
 */
export function isRecipeIngredientCandidate(item, stockGroup) {
  return canStationUseInventoryItem(item, stockGroup);
}

/**
 * Split inventory into compatible new candidates while keeping the currently
 * selected row visible even when it is legacy/incompatible. The selected row is
 * reported separately; it is never injected into `candidates`, so it cannot be
 * chosen again but also cannot silently disappear from the edit form.
 *
 * @param {{
 *   items?: Array<object>,
 *   menuItem?: object|null,
 *   selectedId?: string
 * }} input
 */
export function resolveRecipeIngredientSelection({ items, menuItem, selectedId } = {}) {
  const list = Array.isArray(items) ? items : [];
  const { station, stockGroup } = recipeStationStockGroup(menuItem);
  const key = String(selectedId ?? "").trim();
  const selectedItem = key
    ? list.find((item) => recipeInventoryItemId(item) === key) || null
    : null;
  const selectedCompatible = isRecipeIngredientCandidate(selectedItem, stockGroup);

  const seenIds = new Set();
  const candidates = [];
  for (const item of list) {
    if (!isRecipeIngredientCandidate(item, stockGroup)) continue;
    const id = recipeInventoryItemId(item);
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    candidates.push(item);
  }

  return {
    station,
    stockGroup,
    candidates,
    selectedId: key,
    selectedItem,
    isSelectedCompatible: selectedCompatible,
    // A selected id that is not compatible — including an item missing from the
    // loaded inventory page — is preserved as legacy. Compatibility is never
    // guessed from name/category/station.
    isSelectedLegacy: !!key && !selectedCompatible,
  };
}
