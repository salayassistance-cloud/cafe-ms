// Recipe service helpers — Phase F, no stock deduction, no sales calc.
import { getLocalizedSingleString } from "@/lib/displayName";
import { availableStockOf } from "@/lib/inventoryStatus";

function serializeLinkedInventoryItem(inv) {
  if (!inv) return null;
  const out = {
    _id: String(inv._id),
    name: inv.name,
    category: inv.category,
    unit: inv.unit,
    currentStock: inv.currentStock,
    status: inv.status,
  };
  if (inv.stockGroup !== undefined) {
    out.stockGroup = inv.stockGroup || null;
  }
  if (inv.reservedStock !== undefined && inv.reservedStock !== null && Number.isFinite(Number(inv.reservedStock))) {
    out.reservedStock = Number(inv.reservedStock);
  }
  if (
    inv.currentStock !== undefined &&
    inv.currentStock !== null &&
    inv.reservedStock !== undefined &&
    inv.reservedStock !== null
  ) {
    out.availableStock = Math.max(0, availableStockOf(inv.currentStock, inv.reservedStock));
  }
  if (inv.minimumStock !== undefined && inv.minimumStock !== null && Number.isFinite(Number(inv.minimumStock))) {
    out.minimumStock = Number(inv.minimumStock);
  }
  if (inv.cost !== undefined && inv.cost !== null && Number.isFinite(Number(inv.cost))) {
    out.cost = Number(inv.cost);
  }
  return out;
}

export function serializeRecipe(doc, menuMap, inventoryMap) {
  const menuItem = doc.menuItemId ? menuMap?.get(String(doc.menuItemId)) : null;
  const ingredients = (doc.ingredients || []).map((ing) => {
    const inv = inventoryMap?.get(String(ing.inventoryItemId)) || null;
    return {
      inventoryItemId: String(ing.inventoryItemId),
      quantity: Number(ing.quantity),
      unit: String(ing.unit),
      inventoryItem: serializeLinkedInventoryItem(inv),
    };
  });

  // Menu item display - handle LocalizedString or string
  let menuItemInfo = null;
  if (menuItem) {
    const name = menuItem.name;
    const displayName = typeof name === "object" ? getLocalizedSingleString(name) : String(name || "");
    menuItemInfo = {
      _id: String(menuItem._id),
      name: displayName,
      nameObj: name,
      price: menuItem.price,
      category: menuItem.category ? String(menuItem.category) : null,
      isAvailable: menuItem.isAvailable,
    };
  } else if (doc.menuItemId) {
    menuItemInfo = { _id: String(doc.menuItemId), name: String(doc.menuItemId), price: null };
  }

  return {
    _id: String(doc._id),
    id: String(doc._id),
    menuItemId: String(doc.menuItemId),
    menuItem: menuItemInfo,
    type: doc.type === "DIRECT_ITEM" ? "DIRECT_ITEM" : doc.type === "RECIPE" ? "RECIPE" : null,
    ingredients,
    ingredientsCount: ingredients.length,
    isActive: doc.isActive !== false,
    // WP-2G: expose the document revision for stale-edit detection. Sourced
    // server-side from Mongoose `__v`; legacy missing/null -> 0. Not client-settable.
    version: Number.isInteger(Number(doc.__v ?? doc.version)) && Number(doc.__v ?? doc.version) >= 0 ? Number(doc.__v ?? doc.version) : 0,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}
