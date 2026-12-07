// recipeEditDraft.js — pure, dependency-free builder for the Manager Recipe
// edit PATCH payload.
//
// M-2: the edit form used to filter incomplete ingredient rows out of the
// payload. If the Manager changed any other field, the server then received a
// reduced array and deleted the legacy/incomplete rows. This module never
// filters: it either sends the complete, validated row list or refuses the save
// so the Manager can repair the row in place. When the ingredient tuple is
// unchanged, no ingredient array is sent at all (minimal PATCH), which keeps an
// unrelated metadata/activation edit from rewriting a legacy recipe.
//
// No React, no DB, no Next.js imports so the DB-free suite can exercise the
// exact production payload logic.

import { isValidInventoryUnit } from "./inventoryUnitGuard.js";
import { resolveMenuItemStation } from "./menuStation.js";
import { stockGroupForStation, stockGroupLabel } from "./inventoryCategories.js";

export const INGREDIENT_ID_REQUIRED = "INGREDIENT_ID_REQUIRED";
export const INGREDIENT_QTY_INVALID = "INGREDIENT_QTY_INVALID";
export const INGREDIENT_QTY_PRECISION = "INGREDIENT_QTY_PRECISION";
export const INGREDIENT_UNIT_REQUIRED = "INGREDIENT_UNIT_REQUIRED";
export const INGREDIENT_UNIT_INVALID = "INGREDIENT_UNIT_INVALID";
export const INGREDIENT_LIST_EMPTY = "INGREDIENT_LIST_EMPTY";
export const DIRECT_ITEM_SINGLE_INGREDIENT = "DIRECT_ITEM_REQUIRES_SINGLE_INGREDIENT";

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function ingredientId(row) {
  return String(row?.inventoryItemId || row?.itemId || row?.inventoryItem?._id || "").trim();
}

// Raw-text comparison so a legacy row rendered into the form (for example
// quantity `undefined` shown as "") is recognized as unchanged rather than as a
// pending rewrite.
export function recipeIngredientDraftTuple(rows) {
  return listOf(rows)
    .map((row) =>
      [
        ingredientId(row),
        String(row?.unit ?? "").trim().toLowerCase(),
        String(row?.quantity ?? "").trim(),
      ].join("|")
    )
    .sort()
    .join(",");
}

/**
 * Build the PATCH body for a Recipe edit.
 *
 * @param {{ current?: object, form?: object }} input
 *   `current` is the recipe being edited; `form` is
 *   { menuItemId, ingredients: [{ inventoryItemId, quantity, unit }], isActive }.
 * @returns {{ ok: true, payload: object, ingredientsChanged: boolean }
 *   | { ok: false, code: string, index: number, field: string }}
 */
export function buildRecipeEditPatch({ current, form } = {}) {
  const stored = current || {};
  const draft = form || {};

  const formMenuId = String(draft.menuItemId || "");
  const storedMenuId = String(stored.menuItemId || stored.menuItem?._id || "");
  const ingredientsChanged =
    recipeIngredientDraftTuple(draft.ingredients) !==
    recipeIngredientDraftTuple(stored.ingredients);

  // Activation defaults to the stored value: a legacy recipe without the field
  // is active (H-2), and the UI always submits the switch position.
  const payload = { isActive: draft.isActive !== false };
  if (formMenuId !== storedMenuId) payload.menuItemId = formMenuId;

  const storedType = stored.type || "RECIPE";
  const formType = draft.type === "DIRECT_ITEM" ? "DIRECT_ITEM" : draft.type === "RECIPE" ? "RECIPE" : storedType;
  if (draft.type && formType !== storedType) {
    payload.type = formType;
  }

  const effectiveCount = ingredientsChanged
    ? listOf(draft.ingredients).length
    : listOf(stored.ingredients).length;
  if (formType === "DIRECT_ITEM" && effectiveCount !== 1) {
    return { ok: false, code: DIRECT_ITEM_SINGLE_INGREDIENT, index: -1, field: "ingredients" };
  }

  if (!ingredientsChanged) {
    // Minimal PATCH: unrelated edits never rewrite the stored ingredient rows.
    return { ok: true, payload, ingredientsChanged: false };
  }

  const rows = listOf(draft.ingredients);
  if (rows.length === 0) {
    return { ok: false, code: INGREDIENT_LIST_EMPTY, index: -1, field: "ingredients" };
  }

  const cleaned = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    const id = ingredientId(row);
    if (!id) {
      return { ok: false, code: INGREDIENT_ID_REQUIRED, index: i, field: "inventoryItemId" };
    }
    const rawQty = row.quantity;
    const qty = Number(rawQty);
    if (rawQty == null || String(rawQty).trim() === "" || !Number.isFinite(qty) || qty <= 0) {
      return { ok: false, code: INGREDIENT_QTY_INVALID, index: i, field: "quantity" };
    }
    const fraction = String(rawQty).split(".")[1];
    if (fraction && fraction.length > 3) {
      return { ok: false, code: INGREDIENT_QTY_PRECISION, index: i, field: "quantity" };
    }
    const unit = String(row.unit ?? "").trim();
    if (!unit) {
      return { ok: false, code: INGREDIENT_UNIT_REQUIRED, index: i, field: "unit" };
    }
    if (!isValidInventoryUnit(unit)) {
      return { ok: false, code: INGREDIENT_UNIT_INVALID, index: i, field: "unit" };
    }
    cleaned.push({ inventoryItemId: id, quantity: qty, unit });
  }

  payload.ingredients = cleaned;
  return { ok: true, payload, ingredientsChanged: true };
}

export const DIRECT_STOCK_MENU_REQUIRED = "DIRECT_STOCK_MENU_REQUIRED";
export const DIRECT_STOCK_UNIT_REQUIRED = "DIRECT_STOCK_UNIT_REQUIRED";
export const DIRECT_STOCK_UNIT_INVALID = "DIRECT_STOCK_UNIT_INVALID";
export const DIRECT_STOCK_QTY_INVALID = "DIRECT_STOCK_QTY_INVALID";
export const DIRECT_STOCK_QTY_PRECISION = "DIRECT_STOCK_QTY_PRECISION";
export const DIRECT_STOCK_INITIAL_INVALID = "DIRECT_STOCK_INITIAL_INVALID";
export const DIRECT_STOCK_MIN_INVALID = "DIRECT_STOCK_MIN_INVALID";
export const DIRECT_STOCK_COST_INVALID = "DIRECT_STOCK_COST_INVALID";
export const DIRECT_STOCK_SHARED_ITEM_REQUIRED = "DIRECT_STOCK_SHARED_ITEM_REQUIRED";

function parseFormDecimal(raw, { allowZero = true, maxDecimals = 3, defaultValue = 0 } = {}) {
  if (raw == null || String(raw).trim() === "") {
    return { ok: true, value: defaultValue };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    return { ok: false, reason: "INVALID" };
  }
  const fraction = String(raw).trim().split(".")[1];
  if (fraction && fraction.length > maxDecimals) {
    return { ok: false, reason: "PRECISION" };
  }
  return { ok: true, value: n };
}

/**
 * Resolve authoritative station, stockGroup, and any existing DIRECT_ITEM
 * linked InventoryItem for a selected MenuItem without fabricating stock values.
 */
export function resolveDirectStockContext({ menuItem = null, recipe = null, items = [] } = {}) {
  const station = menuItem ? resolveMenuItemStation(menuItem) : null;
  const stockGroup = station ? stockGroupForStation(station) : null;
  const stockAreaLabel = stockGroup ? stockGroupLabel(stockGroup) : null;

  const isExistingDirect = recipe?.type === "DIRECT_ITEM";
  const ing0 = isExistingDirect && Array.isArray(recipe?.ingredients) ? recipe.ingredients[0] : null;
  const linkedInventoryId = ing0
    ? String(ing0.inventoryItemId || ing0.itemId || ing0.inventoryItem?._id || "").trim()
    : "";

  const matchedItem =
    linkedInventoryId && Array.isArray(items)
      ? items.find((it) => String(it?._id || it?.id || "") === linkedInventoryId) || null
      : null;
  const linkedInventoryItem = matchedItem || (ing0?.inventoryItem ? ing0.inventoryItem : null);

  return {
    station,
    stockGroup,
    stockAreaLabel,
    hasExistingDirectItem: Boolean(isExistingDirect && linkedInventoryId),
    linkedInventoryId: linkedInventoryId || null,
    linkedInventoryItem,
    isUnitLocked: Boolean(isExistingDirect && linkedInventoryId),
  };
}

/**
 * Build and validate the POST /api/recipes/direct-stock payload.
 * Never emits client-authoritative station, stockGroup, currentStock,
 * reservedStock, or stores. Never emits initialStock/minimumStock/cost
 * when updating or linking an existing InventoryItem.
 */
export function buildDirectStockPayload({
  menuItemId,
  form = {},
  existingRecipe = null,
} = {}) {
  const isExistingDirect = existingRecipe?.type === "DIRECT_ITEM";
  const persistedMenuId = isExistingDirect
    ? String(existingRecipe?.menuItemId || existingRecipe?.menuItem?._id || "").trim()
    : "";
  const mid = persistedMenuId || String(menuItemId || "").trim();
  if (!mid) {
    return { ok: false, code: DIRECT_STOCK_MENU_REQUIRED, field: "menuItemId" };
  }

  const unit = String(form.unit ?? "").trim();
  if (!unit) {
    return { ok: false, code: DIRECT_STOCK_UNIT_REQUIRED, field: "unit" };
  }
  if (!isValidInventoryUnit(unit)) {
    return { ok: false, code: DIRECT_STOCK_UNIT_INVALID, field: "unit" };
  }

  const qtyRes = parseFormDecimal(form.quantityPerSale, {
    allowZero: false,
    maxDecimals: 3,
    defaultValue: 1,
  });
  if (!qtyRes.ok) {
    return {
      ok: false,
      code: qtyRes.reason === "PRECISION" ? DIRECT_STOCK_QTY_PRECISION : DIRECT_STOCK_QTY_INVALID,
      field: "quantityPerSale",
    };
  }

  const payload = {
    menuItemId: mid,
    unit,
    quantityPerSale: Math.round(qtyRes.value * 1000) / 1000,
  };

  if (isExistingDirect) {
    const v = Number(existingRecipe?.version ?? existingRecipe?.__v ?? 0);
    if (Number.isInteger(v) && v >= 0) {
      payload.version = v;
    }
    return { ok: true, payload, isProvisioningNew: false };
  }

  if (form.useSharedStock) {
    const sharedId = String(form.sharedInventoryItemId || "").trim();
    if (!sharedId) {
      return { ok: false, code: DIRECT_STOCK_SHARED_ITEM_REQUIRED, field: "sharedInventoryItemId" };
    }
    payload.inventoryItemId = sharedId;
    return { ok: true, payload, isProvisioningNew: false };
  }

  const initRes = parseFormDecimal(form.initialStock, {
    allowZero: true,
    maxDecimals: 3,
    defaultValue: 0,
  });
  if (!initRes.ok) {
    return { ok: false, code: DIRECT_STOCK_INITIAL_INVALID, field: "initialStock" };
  }

  const minRes = parseFormDecimal(form.minimumStock, {
    allowZero: true,
    maxDecimals: 3,
    defaultValue: 0,
  });
  if (!minRes.ok) {
    return { ok: false, code: DIRECT_STOCK_MIN_INVALID, field: "minimumStock" };
  }

  const costRes = parseFormDecimal(form.cost, {
    allowZero: true,
    maxDecimals: 2,
    defaultValue: 0,
  });
  if (!costRes.ok) {
    return { ok: false, code: DIRECT_STOCK_COST_INVALID, field: "cost" };
  }

  payload.initialStock = Math.round(initRes.value * 1000) / 1000;
  payload.minimumStock = Math.round(minRes.value * 1000) / 1000;
  payload.cost = Math.round(costRes.value * 100) / 100;

  return { ok: true, payload, isProvisioningNew: true };
}
