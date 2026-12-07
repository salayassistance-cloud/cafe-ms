/**
 * Pure client-side helpers for Waiter global Extra selection, quantity/price
 * validation, cart component updates, and order submission (WP-2AD-REARCHITECT-P3).
 *
 * Authoritative stock resolution, unit conversion, cost snapshots, and totals
 * are always enforced server-side by lib/extraItemService.js and lib/orderService.js.
 */

export const EXTRA_CATALOG_URL = "/api/extra-items/catalog";
export const MAX_WAITER_EXTRA_QUANTITY = 100000;
export const MAX_WAITER_EXTRA_PRICE = 100000;

export function buildExtraCatalogUrl() {
  return EXTRA_CATALOG_URL;
}

function decimalPlacesOfString(str) {
  const parts = String(str).split(".");
  return parts[1] ? parts[1].length : 0;
}

export function validateWaiterExtraQuantity(value, waiterUnit = "g", stockUnit = null) {
  if (typeof value !== "number" && typeof value !== "string") {
    return { ok: false, error: "Quantity must be a positive number" };
  }
  const rawStr = typeof value === "string" ? value.trim() : String(value);
  if (!rawStr || !/^\d+(\.\d+)?$/.test(rawStr)) {
    return { ok: false, error: "Quantity must be a positive number" };
  }
  const qty = Number(rawStr);
  if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_WAITER_EXTRA_QUANTITY) {
    return { ok: false, error: `Quantity must be > 0 and <= ${MAX_WAITER_EXTRA_QUANTITY}` };
  }

  const unit = String(waiterUnit || "").trim();
  const stored = String(stockUnit || "").trim();
  if (unit === "pcs") {
    if (decimalPlacesOfString(rawStr) > 0 || !Number.isInteger(qty)) {
      return { ok: false, error: "Quantity for pcs items must be a whole number" };
    }
  } else if (stored === "kg" || stored === "L") {
    // P1 exactness: kg/L stock balances store 3 decimals, so g/ml input must
    // be whole grams/ml to convert without silent rounding.
    if (decimalPlacesOfString(rawStr) > 0 || !Number.isInteger(qty)) {
      return {
        ok: false,
        error: `Enter whole ${unit} for ${stored}-stocked items (exact 3-decimal conversion)`,
      };
    }
  } else if (decimalPlacesOfString(rawStr) > 3) {
    return { ok: false, error: `Quantity for ${unit || "extra"} cannot exceed 3 decimal places` };
  }

  return { ok: true, quantity: qty };
}

export function validateWaiterExtraPrice(value) {
  if (typeof value !== "number" && typeof value !== "string") {
    return { ok: false, error: "Selling price is required" };
  }
  const rawStr = typeof value === "string" ? value.trim() : String(value);
  if (!rawStr || !/^\d+(\.\d+)?$/.test(rawStr)) {
    return { ok: false, error: "Selling price must be a nonnegative number" };
  }
  if (decimalPlacesOfString(rawStr) > 2) {
    return { ok: false, error: "Selling price cannot exceed 2 decimal places" };
  }
  const price = Number(rawStr);
  if (!Number.isFinite(price) || price < 0 || price > MAX_WAITER_EXTRA_PRICE) {
    return { ok: false, error: `Selling price must be between 0 and ${MAX_WAITER_EXTRA_PRICE}` };
  }
  return { ok: true, price: Math.round(price * 100) / 100 };
}

export function upsertExtraCartComponent(
  components,
  catalogEntry,
  waiterQty,
  waiterPrice,
  maxComponents = 20,
) {
  const list = Array.isArray(components) ? components : [];
  const extraItemId = String(catalogEntry?.extraItemId || "").trim();
  const waiterUnit = String(catalogEntry?.waiterUnit || catalogEntry?.unit || "").trim();
  const stockUnit = catalogEntry?.stockUnit ? String(catalogEntry.stockUnit).trim() : null;
  if (!extraItemId || !waiterUnit || catalogEntry?.isAvailable === false) return list;

  const qtyCheck = validateWaiterExtraQuantity(waiterQty, waiterUnit, stockUnit);
  const priceCheck = validateWaiterExtraPrice(waiterPrice);
  if (!qtyCheck.ok || !priceCheck.ok) return list;

  const existingIdx = list.findIndex(
    (c) => c && c.kind === "PRICED_COMPONENT" && String(c.extraItemId) === extraItemId,
  );
  if (existingIdx >= 0) {
    return list.map((c, idx) => {
      if (idx !== existingIdx) return c;
      return {
        ...c,
        quantity: qtyCheck.quantity,
        waiterUnit,
        unit: waiterUnit,
        stockUnit,
        unitPrice: priceCheck.price,
        lineSum: priceCheck.price,
      };
    });
  }

  if (list.length >= maxComponents) return list;
  return [
    ...list,
    {
      kind: "PRICED_COMPONENT",
      extraItemId,
      name: catalogEntry?.nameText || catalogEntry?.name || "",
      quantity: qtyCheck.quantity,
      waiterUnit,
      unit: waiterUnit,
      stockUnit,
      unitPrice: priceCheck.price,
      lineSum: priceCheck.price,
      consumingStation: catalogEntry?.consumingStation || null,
      isAvailable: true,
    },
  ];
}

export function setExtraCartComponentQuantity(components, extraItemId, nextQty) {
  const list = Array.isArray(components) ? components : [];
  const targetId = String(extraItemId || "").trim();
  if (!targetId) return list;

  return list.map((c) => {
    if (!c || c.kind !== "PRICED_COMPONENT" || String(c.extraItemId) !== targetId) {
      return c;
    }
    const check = validateWaiterExtraQuantity(nextQty, c.waiterUnit || c.unit || "g", c.stockUnit);
    if (!check.ok) return c;
    return {
      ...c,
      quantity: check.quantity,
    };
  });
}

export function buildOrderExtraComponentPayload(c) {
  return {
    kind: "PRICED_COMPONENT",
    extraItemId: c.extraItemId,
    quantity: c.quantity,
    unitPrice: c.unitPrice,
  };
}

function deepFreeze(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) {
      deepFreeze(obj[key]);
    }
  }
  return obj;
}

export function generateOrderRequestId() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `ord-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Snapshots and deep-freezes a POST /api/orders payload with one stable
// requestId so subsequent cart edits or retries cannot alter its identity.
export function createPendingOrderSubmission(basePayload, requestId = generateOrderRequestId()) {
  const cloned = JSON.parse(JSON.stringify(basePayload || {}));
  const payload = deepFreeze({
    requestId: String(requestId),
    ...cloned,
  });
  return Object.freeze({
    requestId: payload.requestId,
    payload,
  });
}

// Network/timeout errors (no HTTP status) and 5xx outcomes are uncertain: the
// server may have committed the Order before the response was lost.
export function isUncertainOrderSubmitError(err) {
  if (!err) return true;
  const status = Number(err.status);
  if (!Number.isFinite(status) || status === 0) return true;
  return status >= 500;
}

// Proven pre-commit 409 codes for POST /api/orders (all abort before or
// inside the shared transaction without persisting an Order).
const SAFE_409_PRE_COMMIT_CODES = new Set([
  "EXTRA_ITEM_INSUFFICIENT_STOCK",
  "POLICY_VERSION_CONFLICT",
  "ITEM_NOT_ORDERABLE",
  "EXTRA_ITEM_UNIT_UNSUPPORTED",
  "EXTRA_ITEM_INVENTORY_NOT_FOUND",
  "EXTRA_ITEM_INVENTORY_INACTIVE",
  "EXTRA_ITEM_STOCK_GROUP_INVALID",
]);

// Proven pre-persistence 400/401/403/404 codes for POST /api/orders.
const SAFE_PRE_PERSISTENCE_4XX_CODES = new Set([
  "EXTRA_ITEM_QUANTITY_INVALID",
  "EXTRA_ITEM_QUANTITY_PRECISION_UNSUPPORTED",
  "EXTRA_ITEM_QUANTITY_CONVERSION_FAILED",
  "EXTRA_ITEM_PRICE_INVALID",
  "EXTRA_ITEM_UNAVAILABLE",
  "EXTRA_ITEM_NOT_FOUND",
  "EXTRA_ITEM_INVENTORY_NOT_FOUND",
  "CATALOG_ITEM_NOT_FOUND",
  "INVALID_STATION",
  "ORDER_CATALOG_INVALID",
  "SESSION_REVOKED",
  "SESSION_EXPIRED",
  "UNAUTHORIZED",
]);

const SAFE_400_ROUTE_PATTERNS = [
  /^Invalid request body/i,
  /^tableNumber is required/i,
  /^Order must contain at least one item/i,
  /^Too many items/i,
  /^Item \d+:/i,
  /^waiterName contains invalid characters/i,
  /^waiterNumber must be/i,
  /^waiterId must be valid ObjectId/i,
  /^paymentMethod must be/i,
  /^waiterInfo must be/i,
  /^requestId must be/i,
  /^Order contains an invalid item line/i,
  /^Order line has no catalog identity/i,
  /^Menu item .+ is currently unavailable/i,
];

// Classifies a POST /api/orders error fail-closed:
// - IDEMPOTENCY_CONFLICT: BLOCK_CONFLICT (preserve exact pending request)
// - Network / 0 / undefined / 408 / 499 / 5xx / unknown: PRESERVE_RETRY
// - Explicitly proven pre-commit 409 / pre-persistence 4xx: CLEAR_DEFINITIVE_REJECTION
export function resolveOrderSubmitErrorOutcome(err) {
  if (!err) {
    return { action: "PRESERVE_RETRY", preservePending: true, allowDiscard: false };
  }
  const status = Number(err.status);
  const code = String(err?.code || err?.data?.code || "").trim();
  const message = String(err?.message || "").trim();

  if (code === "IDEMPOTENCY_CONFLICT") {
    return { action: "BLOCK_CONFLICT", preservePending: true, allowDiscard: false };
  }
  if (!Number.isFinite(status) || status === 0 || status === 408 || status === 499 || status >= 500) {
    return { action: "PRESERVE_RETRY", preservePending: true, allowDiscard: false };
  }
  if (status === 409) {
    if (SAFE_409_PRE_COMMIT_CODES.has(code)) {
      return { action: "CLEAR_DEFINITIVE_REJECTION", preservePending: false, allowDiscard: false };
    }
    return { action: "PRESERVE_RETRY", preservePending: true, allowDiscard: false };
  }
  if (SAFE_PRE_PERSISTENCE_4XX_CODES.has(code)) {
    return { action: "CLEAR_DEFINITIVE_REJECTION", preservePending: false, allowDiscard: false };
  }
  if (!code) {
    if (status === 400 && SAFE_400_ROUTE_PATTERNS.some((re) => re.test(message))) {
      return { action: "CLEAR_DEFINITIVE_REJECTION", preservePending: false, allowDiscard: false };
    }
    if (status === 401 && /unauthorized|authentication|session|log in/i.test(message)) {
      return { action: "CLEAR_DEFINITIVE_REJECTION", preservePending: false, allowDiscard: false };
    }
    if (status === 403 && /^Forbidden: requires WAITER or MANAGER$/i.test(message)) {
      return { action: "CLEAR_DEFINITIVE_REJECTION", preservePending: false, allowDiscard: false };
    }
    if (status === 413 && /^Payload too large$/i.test(message)) {
      return { action: "CLEAR_DEFINITIVE_REJECTION", preservePending: false, allowDiscard: false };
    }
    if (status === 429 && /^Too many order requests/i.test(message)) {
      return { action: "CLEAR_DEFINITIVE_REJECTION", preservePending: false, allowDiscard: false };
    }
  }
  return { action: "PRESERVE_RETRY", preservePending: true, allowDiscard: false };
}
