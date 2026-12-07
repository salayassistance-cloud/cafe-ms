import mongoose from "mongoose";
import { getExtraItemModel } from "@/lib/models/ExtraItem";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getInventoryReservationModel } from "@/lib/models/InventoryReservation";
import { getLocalizedSingleString } from "@/lib/displayName";
import {
  MAX_EXTRA_PRICE,
  MAX_EXTRA_QUANTITY,
  sanitizeString,
  validateExtraQuantityInput,
  validateExtraSellingPriceInput,
} from "@/lib/validate";
import { isValidInventoryUnit } from "@/lib/inventoryUnitGuard";
import {
  convertQuantityExact,
  InventoryUnitError,
  normalizeUnit,
} from "@/lib/inventoryUnits";
import { EXTRA_ITEM_CATEGORY, normalizeStockGroup, stationForStockGroup } from "@/lib/inventoryCategories";

// ExtraItem is a lightweight Manager-approved designation pointing to an
// existing canonical InventoryItem in KITCHEN, BARISTA, or JEBENA.
// Waiter enters quantity (in canonical display unit g/ml/pcs) and selling price;
// backend converts quantity into InventoryItem.unit via lib/inventoryUnits.js
// and snapshots price/cost/station onto the Order PRICED_COMPONENT.

const OBJECTID_RE = /^[a-fA-F0-9]{24}$/;
export const MAX_WAITER_EXTRA_QUANTITY = MAX_EXTRA_QUANTITY;
export const MAX_WAITER_EXTRA_PRICE = MAX_EXTRA_PRICE;

export class ExtraItemError extends Error {
  constructor(message, status = 400, code = "EXTRA_ITEM_ERROR") {
    super(message);
    this.name = "ExtraItemError";
    this.status = status;
    this.code = code;
  }
}

function round2(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function toOid(value) {
  return value instanceof mongoose.Types.ObjectId
    ? value
    : new mongoose.Types.ObjectId(String(value));
}

export function isExtraItemAvailable(extra) {
  return Boolean(extra) && extra.isAvailable !== false;
}

export function assertSupportedStockUnit(unit, field = "unit") {
  const trimmed = typeof unit === "string" ? unit.trim() : "";
  if (!trimmed || !isValidInventoryUnit(trimmed)) {
    throw new ExtraItemError(
      `Linked inventory item has unsupported ${field} "${String(unit || "")}"`,
      409,
      "EXTRA_ITEM_UNIT_UNSUPPORTED"
    );
  }
  return trimmed;
}

export function resolveWaiterDisplayUnit(inventoryUnit) {
  const storedUnit = assertSupportedStockUnit(inventoryUnit, "unit");
  try {
    const def = normalizeUnit(storedUnit, "unit");
    return {
      storedUnit,
      waiterUnit: def.canonicalUnit, // "g" | "ml" | "pcs"
      dimension: def.dimension,
    };
  } catch (err) {
    throw new ExtraItemError(
      err?.message || `Unsupported inventory unit "${storedUnit}"`,
      409,
      "EXTRA_ITEM_UNIT_UNSUPPORTED"
    );
  }
}

function decimalPlacesOfString(str) {
  const parts = String(str).split(".");
  return parts[1] ? parts[1].length : 0;
}

/**
 * Validate Waiter-entered Extra quantity in the Waiter display unit (g/ml/pcs)
 * and convert it exactly into the canonical InventoryItem's stored unit using
 * lib/inventoryUnits.js. Rejects inexact or unrepresentable conversions rather
 * than silently rounding.
 */
export function convertWaiterExtraQuantityToStockUnit(waiterQtyInput, inventoryUnit) {
  const qtyCheck = validateExtraQuantityInput(waiterQtyInput);
  if (!qtyCheck.ok) {
    throw new ExtraItemError(
      qtyCheck.error,
      400,
      qtyCheck.code || "EXTRA_ITEM_QUANTITY_INVALID"
    );
  }
  const { quantity: num, rawStr, decimals } = qtyCheck;

  const { storedUnit, waiterUnit } = resolveWaiterDisplayUnit(inventoryUnit);

  if (waiterUnit === "pcs") {
    if (decimals > 0 || !Number.isInteger(num)) {
      throw new ExtraItemError(
        "Quantity for pcs items must be a whole number",
        400,
        "EXTRA_ITEM_QUANTITY_INVALID"
      );
    }
  } else if (decimals > 3) {
    throw new ExtraItemError(
      `Quantity for ${waiterUnit} items cannot exceed 3 decimal places`,
      400,
      "EXTRA_ITEM_QUANTITY_PRECISION_UNSUPPORTED"
    );
  }

  let converted;
  try {
    converted = convertQuantityExact(rawStr, waiterUnit, storedUnit, "quantity");
  } catch (err) {
    if (err instanceof InventoryUnitError) {
      throw new ExtraItemError(err.message, 400, "EXTRA_ITEM_QUANTITY_CONVERSION_FAILED");
    }
    throw err;
  }

  // InventoryItem balances and reservation/deduction rules use 3-decimal
  // precision in the stored unit. Reject conversions (such as 150.5 g -> 0.1505 kg)
  // that would be silently rounded by downstream 3-decimal storage.
  if (decimalPlacesOfString(converted.value) > 3) {
    throw new ExtraItemError(
      `Quantity ${rawStr} ${waiterUnit} cannot be represented exactly in ${storedUnit} (max 3 decimals in ${storedUnit})`,
      400,
      "EXTRA_ITEM_QUANTITY_PRECISION_UNSUPPORTED"
    );
  }

  const stockQuantity = Number(converted.value);
  if (!Number.isFinite(stockQuantity) || stockQuantity <= 0) {
    throw new ExtraItemError(
      "Converted stock deduction quantity must be greater than 0",
      400,
      "EXTRA_ITEM_QUANTITY_INVALID"
    );
  }

  return {
    waiterQuantity: num,
    waiterUnit,
    stockQuantity,
    stockUnit: storedUnit,
  };
}

export function validateWaiterExtraSellingPrice(priceInput) {
  const check = validateExtraSellingPriceInput(priceInput);
  if (!check.ok) {
    throw new ExtraItemError(check.error, 400, "EXTRA_ITEM_PRICE_INVALID");
  }
  return check.price;
}

export function assertExtraItemEligible(extra, inventoryItem) {
  if (!extra) {
    throw new ExtraItemError("Extra Item not found", 404, "EXTRA_ITEM_NOT_FOUND");
  }
  if (!isExtraItemAvailable(extra)) {
    throw new ExtraItemError(
      "Extra Item is not available for ordering",
      403,
      "EXTRA_ITEM_UNAVAILABLE"
    );
  }
  if (!inventoryItem) {
    throw new ExtraItemError(
      "Extra Item is not linked to an inventory stock item",
      409,
      "EXTRA_ITEM_INVENTORY_NOT_FOUND"
    );
  }
  if (inventoryItem.isDeleted === true || inventoryItem.isActive === false) {
    throw new ExtraItemError(
      "Linked inventory item is inactive or deleted",
      409,
      "EXTRA_ITEM_INVENTORY_INACTIVE"
    );
  }
  if (!normalizeStockGroup(inventoryItem.stockGroup)) {
    throw new ExtraItemError(
      "Linked inventory item has no valid stock area classification",
      409,
      "EXTRA_ITEM_STOCK_GROUP_INVALID"
    );
  }
  if (!stationForStockGroup(inventoryItem.stockGroup)) {
    throw new ExtraItemError(
      "Source InventoryItem must belong to KITCHEN, BARISTA, or JEBENA stock",
      409,
      "EXTRA_ITEM_STOCK_GROUP_INVALID"
    );
  }
  assertSupportedStockUnit(inventoryItem.unit);
  return true;
}

// Strict source-item eligibility for Manager ExtraItem creation/updates:
// source InventoryItem must be active/non-deleted, have a supported unit, and
// belong to KITCHEN, BARISTA, or JEBENA stockGroup (never EXTRA or unassigned).
export function assertExtraItemSourceEligible(inventoryItem) {
  if (!inventoryItem) {
    throw new ExtraItemError("Linked inventory item not found", 404, "EXTRA_ITEM_INVENTORY_NOT_FOUND");
  }
  if (inventoryItem.isDeleted === true || inventoryItem.isActive === false) {
    throw new ExtraItemError(
      "Linked inventory item is inactive or deleted",
      409,
      "EXTRA_ITEM_INVENTORY_INACTIVE"
    );
  }
  assertSupportedStockUnit(inventoryItem.unit);
  const station = stationForStockGroup(inventoryItem.stockGroup);
  if (!station) {
    throw new ExtraItemError(
      "Source InventoryItem must belong to KITCHEN, BARISTA, or JEBENA stock",
      400,
      "EXTRA_ITEM_STOCK_GROUP_INVALID"
    );
  }
  return station;
}

// Server-owned global Waiter picker projection. Cost, stock levels and
// reservation details are deliberately never exposed to the waiter.
export function toCatalogEntry(extra, inventoryItem) {
  assertExtraItemEligible(extra, inventoryItem);
  const { storedUnit, waiterUnit } = resolveWaiterDisplayUnit(inventoryItem.unit);
  const rawName = inventoryItem.name || extra.name || "";
  return {
    extraItemId: String(extra._id),
    name: rawName,
    nameText: getLocalizedSingleString(rawName) || "",
    category: extra.category || EXTRA_ITEM_CATEGORY,
    unit: waiterUnit,
    waiterUnit,
    stockUnit: storedUnit,
    consumingStation: stationForStockGroup(inventoryItem.stockGroup),
    isAvailable: isExtraItemAvailable(extra),
    inventoryItemId: String(inventoryItem._id),
  };
}

// Build a fully server-authoritative PRICED_COMPONENT for one Waiter Extra selection.
// Waiter supplies quantity (in waiterUnit g/ml/pcs) and sellingPrice; backend converts
// quantity into InventoryItem.unit and snapshots price, cost, and consumingStation.
export function buildExtraComponent(
  extra,
  inventoryItem,
  waiterQuantity,
  sellingPriceOrOpts = null,
  maybeComponentId = null
) {
  assertExtraItemEligible(extra, inventoryItem);

  let sellingPrice = sellingPriceOrOpts;
  let componentId = maybeComponentId;
  if (sellingPriceOrOpts && typeof sellingPriceOrOpts === "object" && !(sellingPriceOrOpts instanceof mongoose.Types.ObjectId)) {
    sellingPrice = sellingPriceOrOpts.sellingPrice;
    componentId = sellingPriceOrOpts.componentId ?? maybeComponentId;
  }

  const converted = convertWaiterExtraQuantityToStockUnit(waiterQuantity, inventoryItem.unit);
  const unitPrice = validateWaiterExtraSellingPrice(sellingPrice);
  const consumingStation = stationForStockGroup(inventoryItem.stockGroup);
  const costSnapshot = round2(inventoryItem.cost);
  const displayName =
    getLocalizedSingleString(inventoryItem.name || extra.name) ||
    String(inventoryItem.name || extra.name || "").slice(0, 100);

  return {
    componentId: componentId || new mongoose.Types.ObjectId(),
    kind: "PRICED_COMPONENT",
    note: null,
    name: sanitizeString(displayName, { maxLen: 100 }) || displayName.slice(0, 100),
    quantity: 1,
    unitPrice,
    lineSum: unitPrice,
    extraItemId: toOid(extra._id),
    inventoryItemId: toOid(inventoryItem._id),
    stockQuantity: converted.stockQuantity,
    stockUnit: converted.stockUnit,
    waiterQuantity: converted.waiterQuantity,
    waiterUnit: converted.waiterUnit,
    consumingStation,
    costSnapshot,
    totalCost: round2(converted.stockQuantity * costSnapshot),
  };
}

// Batch-load ExtraItem + linked InventoryItem documents and resolve a list of
// normalized components. Anything invalid fails closed (typed error) before the
// caller persists the order.
export async function resolveExtraComponents(conn, components) {
  if (!Array.isArray(components) || components.length === 0) return [];
  const extraIds = [
    ...new Set(
      components
        .filter((c) => c && c.kind === "PRICED_COMPONENT" && c.extraItemId)
        .map((c) => String(c.extraItemId))
        .filter((id) => mongoose.isValidObjectId(id))
    ),
  ];
  if (extraIds.length === 0) return components;

  const ExtraItem = getExtraItemModel(conn);
  const InventoryItem = getInventoryItemModel(conn);
  const extras = await ExtraItem.find({ _id: { $in: extraIds } })
    .select("_id name category inventoryItemId isAvailable")
    .lean();
  const extraMap = new Map(extras.map((e) => [String(e._id), e]));

  const inventoryIds = [
    ...new Set(
      extras
        .map((e) => (e.inventoryItemId ? String(e.inventoryItemId) : ""))
        .filter((id) => mongoose.isValidObjectId(id))
    ),
  ];
  const inventoryDocs = inventoryIds.length
    ? await InventoryItem.find({ _id: { $in: inventoryIds } })
        .select("_id name unit cost currentStock reservedStock stockGroup isDeleted isActive")
        .lean()
    : [];
  const inventoryMap = new Map(inventoryDocs.map((i) => [String(i._id), i]));

  return components.map((component) => {
    if (!component || component.kind !== "PRICED_COMPONENT") return component;
    const extra = extraMap.get(String(component.extraItemId));
    const inventory = extra?.inventoryItemId
      ? inventoryMap.get(String(extra.inventoryItemId))
      : null;
    return buildExtraComponent(
      extra,
      inventory,
      component.waiterQuantity ?? component.quantity,
      {
        sellingPrice: component.unitPrice,
        componentId: component.componentId,
      }
    );
  });
}

// Read-only global Waiter catalog. All active, eligible Extra designations are
// returned without requiring any parent MenuItem filter.
export async function listExtraItemCatalog(conn) {
  const ExtraItem = getExtraItemModel(conn);
  const extras = await ExtraItem.find({ isAvailable: { $ne: false } })
    .select("_id name category inventoryItemId isAvailable")
    .lean();
  if (extras.length === 0) return [];

  const inventoryIds = [
    ...new Set(
      extras
        .map((e) => (e.inventoryItemId ? String(e.inventoryItemId) : ""))
        .filter((id) => mongoose.isValidObjectId(id))
    ),
  ];
  const InventoryItem = getInventoryItemModel(conn);
  const inventoryDocs = inventoryIds.length
    ? await InventoryItem.find({ _id: { $in: inventoryIds } })
        .select("_id name unit cost currentStock reservedStock stockGroup isDeleted isActive")
        .lean()
    : [];
  const inventoryMap = new Map(inventoryDocs.map((i) => [String(i._id), i]));

  const entries = [];
  for (const extra of extras) {
    const inventory = inventoryMap.get(String(extra.inventoryItemId));
    if (!inventory) continue;
    try {
      entries.push(toCatalogEntry(extra, inventory));
    } catch {
      // Invalid stock association/unit — hide it instead of offering an item
      // that would fail at order time.
    }
  }
  entries.sort((a, b) => a.nameText.localeCompare(b.nameText));
  return entries;
}

export async function listExtraItems(conn) {
  const ExtraItem = getExtraItemModel(conn);
  const InventoryItem = getInventoryItemModel(conn);
  const extras = await ExtraItem.find({}).sort({ name: 1 }).lean();
  const inventoryIds = [
    ...new Set(
      extras
        .map((e) => (e.inventoryItemId ? String(e.inventoryItemId) : ""))
        .filter((id) => mongoose.isValidObjectId(id))
    ),
  ];
  const inventoryDocs = inventoryIds.length
    ? await InventoryItem.find({ _id: { $in: inventoryIds } })
        .select("_id name unit cost currentStock reservedStock stockGroup isDeleted isActive")
        .lean()
    : [];
  const inventoryMap = new Map(inventoryDocs.map((i) => [String(i._id), i]));
  return extras.map((extra) => serializeExtraItem(extra, inventoryMap.get(String(extra.inventoryItemId))));
}

export function serializeExtraItem(extra, inventoryItem = null) {
  let waiterUnit = null;
  if (inventoryItem?.unit) {
    try {
      waiterUnit = resolveWaiterDisplayUnit(inventoryItem.unit).waiterUnit;
    } catch {
      waiterUnit = null;
    }
  }
  return {
    _id: String(extra._id),
    id: String(extra._id),
    name: inventoryItem?.name || extra.name || "",
    category: extra.category || EXTRA_ITEM_CATEGORY,
    inventoryItemId: extra.inventoryItemId ? String(extra.inventoryItemId) : null,
    waiterUnit,
    stockUnit: inventoryItem?.unit || null,
    consumingStation: inventoryItem ? stationForStockGroup(inventoryItem.stockGroup) : null,
    isAvailable: extra.isAvailable !== false,
    inventory: inventoryItem
      ? {
          _id: String(inventoryItem._id),
          name: inventoryItem.name || "",
          unit: inventoryItem.unit || null,
          stockGroup: inventoryItem.stockGroup || null,
          currentStock: Number(inventoryItem.currentStock) || 0,
          reservedStock: Number(inventoryItem.reservedStock) || 0,
        }
      : null,
    createdAt: extra.createdAt ? new Date(extra.createdAt).toISOString() : null,
    updatedAt: extra.updatedAt ? new Date(extra.updatedAt).toISOString() : null,
  };
}

// Validate Manager Extra designation payloads. Only inventoryItemId and
// isAvailable (plus optional category) are accepted; Manager cannot set
// sellingPrice, stockQuantity, menuItemIds, or independent stock name/unit.
export function validateExtraItemPayload(body, { partial = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Invalid request body" };
  }
  const data = {};
  let hasField = false;

  if (body.inventoryItemId !== undefined || !partial) {
    const inventoryItemId = String(body.inventoryItemId || "").trim();
    if (!OBJECTID_RE.test(inventoryItemId)) {
      return { error: "inventoryItemId must be a valid ObjectId" };
    }
    data.inventoryItemId = inventoryItemId;
    hasField = true;
  }

  if (body.category !== undefined) {
    const category = sanitizeString(body.category, { maxLen: 80 }) || EXTRA_ITEM_CATEGORY;
    data.category = category;
    hasField = true;
  } else if (!partial) {
    data.category = EXTRA_ITEM_CATEGORY;
  }

  if (body.isAvailable !== undefined) {
    if (typeof body.isAvailable !== "boolean") {
      return { error: "isAvailable must be a boolean" };
    }
    data.isAvailable = body.isAvailable;
    hasField = true;
  } else if (!partial) {
    data.isAvailable = true;
  }

  if (!hasField) {
    return { error: "No update fields provided (need inventoryItemId, category, or isAvailable)" };
  }
  return { ok: true, data };
}

export function collectExtraStockItemIds(items) {
  const ids = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.cancelled === true) continue;
    for (const comp of Array.isArray(item.components) ? item.components : []) {
      if (comp && comp.kind === "PRICED_COMPONENT" && comp.inventoryItemId) {
        ids.add(String(comp.inventoryItemId));
      }
    }
  }
  return [...ids];
}

export function hasExtraComponents(items) {
  return collectExtraStockItemIds(items).length > 0;
}

export async function assertExtraStockReserved(conn, orderOrId, { session = null } = {}) {
  const orderId = orderOrId?._id || orderOrId;
  if (!orderId) return;
  const requiredIds = Array.isArray(orderOrId?.items)
    ? collectExtraStockItemIds(orderOrId.items)
    : [];
  if (requiredIds.length === 0) return;

  const Reservation = getInventoryReservationModel(conn);
  let query = Reservation.findOne({ orderId });
  if (session) query = query.session(session);
  const res = await query.lean();
  if (!res || res.status === "INSUFFICIENT_STOCK" || res.status === "APPROVAL_REQUIRED") {
    throw new ExtraItemError(
      "Insufficient stock for selected Extra Item",
      409,
      "EXTRA_ITEM_INSUFFICIENT_STOCK"
    );
  }
  const heldByItem = new Map(
    (res.items || []).map((it) => [String(it.inventoryItemId), Number(it.reservedQuantity) || 0])
  );
  for (const invId of requiredIds) {
    if (!heldByItem.has(invId) || heldByItem.get(invId) <= 0) {
      throw new ExtraItemError(
        "Insufficient stock for selected Extra Item",
        409,
        "EXTRA_ITEM_INSUFFICIENT_STOCK"
      );
    }
  }
}
