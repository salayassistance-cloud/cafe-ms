// Pure UI state, payload, badge, and label helpers for Manager Shared Stock UI
// (WP-SHARED-STOCK-UI-1). Dependency-free so DB-free tests can exercise exact
// production UI logic without a Next.js/JSX runtime.

import {
  STOCK_ACCESS,
  normalizeStockAccess,
  normalizeStockGroup,
  isStockAccessEligibleGroup,
  stockGroupLabel,
} from "./inventoryCategories.js";

export function resolveFormStockAccess(stockGroup, requestedAccess) {
  if (!isStockAccessEligibleGroup(stockGroup)) {
    return STOCK_ACCESS.OWN_STATION;
  }
  return normalizeStockAccess(requestedAccess);
}

export function buildAddInventoryPayload({ addForm, stockGroupFilter }) {
  const resolvedStockGroup =
    stockGroupFilter !== "ALL" && stockGroupFilter !== "UNASSIGNED"
      ? stockGroupFilter
      : addForm.stockGroup;

  return {
    name: String(addForm.name || "").trim(),
    category: String(addForm.category || "").trim(),
    stockGroup: resolvedStockGroup,
    stockAccess: resolveFormStockAccess(resolvedStockGroup, addForm.stockAccess),
    unit: String(addForm.unit || "").trim(),
    currentStock: addForm.currentStock === "" ? undefined : Number(addForm.currentStock),
    minimumStock: addForm.minimumStock === "" ? undefined : Number(addForm.minimumStock),
    cost: addForm.cost === "" ? undefined : Number(addForm.cost),
    supplier: addForm.supplier || undefined,
  };
}

export function buildEditFormInitialState(item) {
  const stockGroup = item?.stockGroup || "";
  return {
    name: item?.name || "",
    category: item?.category || "",
    stockGroup,
    stockAccess: resolveFormStockAccess(stockGroup, item?.stockAccess),
    unit: item?.unit || "",
    minimumStock: String(item?.minimumStock ?? ""),
    cost: String(item?.cost ?? ""),
    status: item?.status || "In Stock",
    supplier: item?.supplier ? String(item.supplier) : "",
  };
}

export function buildEditInventoryPayload({ editForm, beforeSupplier = "" }) {
  const payload = {
    name: String(editForm.name || "").trim(),
    category: String(editForm.category || "").trim(),
    // Empty selects clear the grouping (never auto-assigned/backfilled).
    stockGroup: editForm.stockGroup || null,
    stockAccess: resolveFormStockAccess(editForm.stockGroup, editForm.stockAccess),
    unit: String(editForm.unit || "").trim(),
    minimumStock: editForm.minimumStock === "" ? undefined : Number(editForm.minimumStock),
    cost: editForm.cost === "" ? undefined : Number(editForm.cost),
  };
  const nextSupplier = editForm.supplier ? String(editForm.supplier) : "";
  if (nextSupplier !== beforeSupplier) payload.supplier = nextSupplier;
  return payload;
}

export function isSharedStockBadgeVisible(item) {
  return (
    isStockAccessEligibleGroup(item?.stockGroup) &&
    normalizeStockAccess(item?.stockAccess) === STOCK_ACCESS.SHARED
  );
}

export function formatRecipeIngredientOptionLabel(
  item,
  targetStockGroup,
  { sharedWord = "Shared", getGroupLabel = stockGroupLabel } = {}
) {
  const base = `${item?.name || ""} (${item?.unit || ""})`;
  if (!item) return base;
  if (normalizeStockAccess(item.stockAccess) !== STOCK_ACCESS.SHARED) {
    return base;
  }
  const ownerGroup = normalizeStockGroup(item.stockGroup);
  const target = normalizeStockGroup(targetStockGroup);
  if (ownerGroup && target && ownerGroup !== target) {
    const ownerLabel = getGroupLabel(ownerGroup) || ownerGroup;
    return `${base} — ${sharedWord} · ${ownerLabel}`;
  }
  return base;
}
