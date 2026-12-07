// Recipe validation — follows lib/validate.js + lib/inventoryValidation.js style.
import { sanitizeString, OBJECTID_RE } from "./validate.js";
import { validateInventoryUnit } from "./inventoryUnitGuard.js";
import { RECIPE_TYPES, RECIPE_TYPE_VALUES } from "./models/Recipe.js";

export const INVALID_RECIPE_TYPE = "INVALID_RECIPE_TYPE";
export const DIRECT_ITEM_SINGLE_INGREDIENT = "DIRECT_ITEM_REQUIRES_SINGLE_INGREDIENT";

function parseRecipeType(rawType, defaultType = null) {
  if (rawType == null || String(rawType).trim() === "") {
    return { ok: true, value: defaultType };
  }
  const normalized = String(rawType).trim().toUpperCase();
  if (!RECIPE_TYPE_VALUES.includes(normalized)) {
    return {
      ok: false,
      error: `type must be one of ${RECIPE_TYPE_VALUES.join(", ")}`,
      code: INVALID_RECIPE_TYPE,
    };
  }
  return { ok: true, value: normalized };
}

export function validateRecipeCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Invalid request body: expected JSON object" };
  }
  const menuIdRaw = body.menuItemId ?? body.menuId;
  const menuId = String(menuIdRaw || "").trim();
  if (!menuId) return { error: "menuItemId is required" };
  if (!OBJECTID_RE.test(menuId)) return { error: "menuItemId must be valid ObjectId" };

  const typeCheck = parseRecipeType(body.type, RECIPE_TYPES.RECIPE);
  if (!typeCheck.ok) return { error: typeCheck.error, code: typeCheck.code };

  const ingredients = body.ingredients;
  if (!Array.isArray(ingredients) || ingredients.length === 0) {
    return { error: "ingredients is required and must be non-empty array" };
  }
  if (ingredients.length > 50) return { error: "Too many ingredients (max 50)" };
  if (typeCheck.value === RECIPE_TYPES.DIRECT_ITEM && ingredients.length !== 1) {
    return {
      error: "DIRECT_ITEM recipe must have exactly one ingredient",
      code: DIRECT_ITEM_SINGLE_INGREDIENT,
    };
  }

  const sanitizedIngredients = [];
  for (let i = 0; i < ingredients.length; i++) {
    const raw = ingredients[i];
    if (!raw || typeof raw !== "object") return { error: `ingredients[${i}]: invalid shape` };
    const invId = String(raw.inventoryItemId || raw.itemId || "").trim();
    if (!invId) return { error: `ingredients[${i}].inventoryItemId is required` };
    if (!OBJECTID_RE.test(invId)) return { error: `ingredients[${i}].inventoryItemId must be valid ObjectId` };
    const qty = Number(raw.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return { error: `ingredients[${i}].quantity must be number > 0` };
    const parts = String(raw.quantity).split('.');
    if (parts[1] && parts[1].length > 3) {
      return { error: `ingredients[${i}].quantity cannot exceed 3 decimal places` };
    }
    const unitRaw = raw.unit;
    const unit = sanitizeString(unitRaw, { maxLen: 50 });
    if (!unit) return { error: `ingredients[${i}].unit is required`, code: "INVALID_UNIT" };
    const unitCheck = validateInventoryUnit(unit, `ingredients[${i}].unit`);
    if (!unitCheck.ok) return { error: unitCheck.error, code: unitCheck.code };
    sanitizedIngredients.push({ inventoryItemId: invId, quantity: qty, unit });
  }

  return { ok: true, data: { menuItemId: menuId, type: typeCheck.value, ingredients: sanitizedIngredients } };
}

export function validateRecipeUpdate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Invalid request body" };
  }
  const data = {};
  let hasField = false;

  if (body.menuItemId != null || body.menuId != null) {
    const mid = String(body.menuItemId ?? body.menuId).trim();
    if (!mid) return { error: "menuItemId cannot be empty" };
    if (!OBJECTID_RE.test(mid)) return { error: "menuItemId must be valid ObjectId" };
    data.menuItemId = mid;
    hasField = true;
  }
  if (body.ingredients != null) {
    if (!Array.isArray(body.ingredients) || body.ingredients.length === 0) {
      return { error: "ingredients must be non-empty array" };
    }
    if (body.ingredients.length > 50) return { error: "Too many ingredients (max 50)" };
    const sanitized = [];
    for (let i = 0; i < body.ingredients.length; i++) {
      const raw = body.ingredients[i];
      if (!raw || typeof raw !== "object") return { error: `ingredients[${i}]: invalid shape` };
      const invId = String(raw.inventoryItemId || raw.itemId || "").trim();
      if (!invId) return { error: `ingredients[${i}].inventoryItemId is required` };
      if (!OBJECTID_RE.test(invId)) return { error: `ingredients[${i}].inventoryItemId must be valid ObjectId` };
      const qty = Number(raw.quantity);
      if (!Number.isFinite(qty) || qty <= 0) return { error: `ingredients[${i}].quantity must be number > 0` };
      const parts = String(raw.quantity).split('.');
      if (parts[1] && parts[1].length > 3) {
        return { error: `ingredients[${i}].quantity cannot exceed 3 decimal places` };
      }
      const unit = sanitizeString(raw.unit, { maxLen: 50 });
      if (!unit) return { error: `ingredients[${i}].unit is required`, code: "INVALID_UNIT" };
      const unitCheck = validateInventoryUnit(unit, `ingredients[${i}].unit`);
      if (!unitCheck.ok) return { error: unitCheck.error, code: unitCheck.code };
      sanitized.push({ inventoryItemId: invId, quantity: qty, unit });
    }
    data.ingredients = sanitized;
    hasField = true;
  }
  if (body.isActive != null) {
    // Strict boolean required: Boolean("false") is true, so coercion would let a
    // non-UI client activate a recipe by sending the string "false". Reject every
    // non-boolean value instead of guessing the caller's intent.
    if (typeof body.isActive !== "boolean") {
      return {
        error: "isActive must be a boolean (true or false)",
        code: "INVALID_IS_ACTIVE",
      };
    }
    data.isActive = body.isActive;
    hasField = true;
  }

  if (body.type != null) {
    const typeCheck = parseRecipeType(body.type, null);
    if (!typeCheck.ok) return { error: typeCheck.error, code: typeCheck.code };
    if (typeCheck.value) {
      data.type = typeCheck.value;
      hasField = true;
    }
  }
  if (data.type === RECIPE_TYPES.DIRECT_ITEM && data.ingredients && data.ingredients.length !== 1) {
    return {
      error: "DIRECT_ITEM recipe must have exactly one ingredient",
      code: DIRECT_ITEM_SINGLE_INGREDIENT,
    };
  }

  // WP-2G (BONO-AUD-06): `version` is required CAS input, not a mutable field.
  // Malformed values are rejected; it does not count as an update field and is
  // never written back to the document. Server-controlled `__v`/`version` on the
  // payload cannot be smuggled through any other field.
  if (body.version != null) {
    const v = body.version;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || !Number.isFinite(v)) {
      return { error: "version must be a non-negative integer", code: "RECIPE_VERSION_INVALID" };
    }
    data.version = v;
  } else {
    return { error: "A valid integer `version` is required to update a Recipe", code: "RECIPE_VERSION_REQUIRED" };
  }

  if (!hasField) return { error: "No update fields provided (need menuItemId, ingredients, or isActive)" };
  return { ok: true, data };
}

/**
 * Validate DELETE /api/recipes/[id] CAS version input.
 * Accepts integer `version` from JSON body or numeric `?version=` query param.
 */
export function validateRecipeDelete(body, searchParams = null) {
  if (body != null && (typeof body !== "object" || Array.isArray(body))) {
    return { error: "Invalid request body" };
  }

  let rawVersion = body?.version;
  if (rawVersion == null && searchParams && typeof searchParams.get === "function") {
    const qp = searchParams.get("version");
    if (qp != null && String(qp).trim() !== "") {
      if (!/^\d+$/.test(String(qp).trim())) {
        return { error: "version must be a non-negative integer", code: "RECIPE_VERSION_INVALID" };
      }
      rawVersion = Number(String(qp).trim());
    }
  }

  if (rawVersion == null) {
    return {
      error: "A valid integer `version` is required to deactivate a Recipe",
      code: "RECIPE_VERSION_REQUIRED",
    };
  }
  if (typeof rawVersion !== "number" || !Number.isInteger(rawVersion) || rawVersion < 0 || !Number.isFinite(rawVersion)) {
    return { error: "version must be a non-negative integer", code: "RECIPE_VERSION_INVALID" };
  }

  return { ok: true, data: { version: rawVersion } };
}

function parseNonNegativeDecimal(raw, field, { allowZero = true, maxDecimals = 3, defaultValue = 0 } = {}) {
  if (raw == null || String(raw).trim() === "") {
    return { ok: true, value: defaultValue };
  }
  if (typeof raw === "boolean" || Array.isArray(raw) || typeof raw === "object") {
    return { ok: false, error: `${field} must be a valid number` };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    return {
      ok: false,
      error: allowZero
        ? `${field} must be a finite number >= 0`
        : `${field} must be a finite number > 0`,
    };
  }
  const parts = String(raw).trim().split(".");
  if (parts[1] && parts[1].length > maxDecimals) {
    return { ok: false, error: `${field} cannot exceed ${maxDecimals} decimal places` };
  }
  return { ok: true, value: n };
}

/**
 * Validate POST /api/recipes/direct-stock configuration payload.
 * Client-supplied station, stockGroup, currentStock, reservedStock, and stores
 * are intentionally ignored — station and stockGroup are always derived from
 * the authoritative MenuItem server-side.
 */
export function validateDirectStockConfig(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Invalid request body: expected JSON object" };
  }

  const menuIdRaw = body.menuItemId ?? body.menuId;
  const menuItemId = String(menuIdRaw || "").trim();
  if (!menuItemId) return { error: "menuItemId is required" };
  if (!OBJECTID_RE.test(menuItemId)) return { error: "menuItemId must be valid ObjectId" };

  const unit = sanitizeString(body.unit, { maxLen: 50 });
  if (!unit) return { error: "unit is required", code: "INVALID_UNIT" };
  const unitCheck = validateInventoryUnit(unit, "unit");
  if (!unitCheck.ok) return { error: unitCheck.error, code: unitCheck.code };

  const qtyCheck = parseNonNegativeDecimal(body.quantityPerSale ?? body.quantity, "quantityPerSale", {
    allowZero: false,
    maxDecimals: 3,
    defaultValue: 1,
  });
  if (!qtyCheck.ok) return { error: qtyCheck.error };

  const initialStockCheck = parseNonNegativeDecimal(body.initialStock, "initialStock", {
    allowZero: true,
    maxDecimals: 3,
    defaultValue: 0,
  });
  if (!initialStockCheck.ok) return { error: initialStockCheck.error };

  const minStockCheck = parseNonNegativeDecimal(body.minimumStock, "minimumStock", {
    allowZero: true,
    maxDecimals: 3,
    defaultValue: 0,
  });
  if (!minStockCheck.ok) return { error: minStockCheck.error };

  const costCheck = parseNonNegativeDecimal(body.cost, "cost", {
    allowZero: true,
    maxDecimals: 2,
    defaultValue: 0,
  });
  if (!costCheck.ok) return { error: costCheck.error };

  let inventoryItemId = null;
  if (body.inventoryItemId != null && String(body.inventoryItemId).trim() !== "") {
    const rawInvId = String(body.inventoryItemId).trim();
    if (!OBJECTID_RE.test(rawInvId)) {
      return { error: "inventoryItemId must be valid ObjectId" };
    }
    inventoryItemId = rawInvId;
  }

  let version = null;
  if (body.version != null) {
    const v = body.version;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || !Number.isFinite(v)) {
      return { error: "version must be a non-negative integer", code: "RECIPE_VERSION_INVALID" };
    }
    version = v;
  }

  return {
    ok: true,
    data: {
      menuItemId,
      unit,
      quantityPerSale: Math.round(qtyCheck.value * 1000) / 1000,
      initialStock: Math.round(initialStockCheck.value * 1000) / 1000,
      minimumStock: Math.round(minStockCheck.value * 1000) / 1000,
      cost: Math.round(costCheck.value * 100) / 100,
      inventoryItemId,
      version,
    },
  };
}
