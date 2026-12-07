// inventoryDashboardService.js — Phase H5.1 Dashboard Foundation
// Pure read-only aggregations, serializable JSON, no writes.
// Uses InventoryItem + StockMovement, separate from sales analytics.

import mongoose from "mongoose";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { STOCK_GROUP_VALUES, stationForStockGroup } from "@/lib/inventoryCategories";

export const DASHBOARD_SCOPES = Object.freeze([
  "ALL",
  ...STOCK_GROUP_VALUES,
]);

const SUPPORTED_STATIONS = Object.freeze(
  STOCK_GROUP_VALUES.map((group) => stationForStockGroup(group)).filter(Boolean)
);

/**
 * Parse and validate optional `?stockGroup=` query parameter for Manager dashboard.
 * Absent/blank defaults to "ALL". Any unrecognized value fails closed (ok: false).
 */
export function parseDashboardStockGroupParam(raw) {
  if (raw == null || String(raw).trim() === "") {
    return { ok: true, scope: "ALL" };
  }
  const normalized = String(raw).trim().toUpperCase();
  if (!DASHBOARD_SCOPES.includes(normalized)) {
    return { ok: false, error: `Invalid stockGroup scope: ${raw}` };
  }
  return { ok: true, scope: normalized };
}

function emptyOverviewBucket() {
  return {
    totalItems: 0,
    lowStockCount: 0,
    outOfStockCount: 0,
    inStockCount: 0,
    inventoryValue: 0,
  };
}

/**
 * Pure formatter turning `$group` buckets (keyed by resolvedScope) into
 * `{ ALL, KITCHEN, BARISTA, JEBENA, UNASSIGNED }` with zero double-counting.
 * `ALL` aggregates only the supported stock areas (KITCHEN + BARISTA + JEBENA).
 */
export function formatOverviewByScope(groupDocs) {
  const byScope = {
    ALL: emptyOverviewBucket(),
    KITCHEN: emptyOverviewBucket(),
    BARISTA: emptyOverviewBucket(),
    JEBENA: emptyOverviewBucket(),
    UNASSIGNED: emptyOverviewBucket(),
  };

  let allTotal = 0;
  let allLow = 0;
  let allOut = 0;
  let allIn = 0;
  let allValue = 0;

  for (const row of Array.isArray(groupDocs) ? groupDocs : []) {
    const isSupported = STOCK_GROUP_VALUES.includes(row?._id);
    const key = isSupported ? row._id : "UNASSIGNED";
    const totalItems = Number(row?.totalItems) || 0;
    const lowStockCount = Number(row?.lowStockCount) || 0;
    const outOfStockCount = Number(row?.outOfStockCount) || 0;
    const inStockCount = Number(row?.inStockCount) || 0;
    const rawVal = Number(row?.inventoryValue) || 0;

    byScope[key].totalItems += totalItems;
    byScope[key].lowStockCount += lowStockCount;
    byScope[key].outOfStockCount += outOfStockCount;
    byScope[key].inStockCount += inStockCount;
    byScope[key].inventoryValue =
      Math.round((byScope[key].inventoryValue + rawVal) * 100) / 100;

    if (isSupported) {
      allTotal += totalItems;
      allLow += lowStockCount;
      allOut += outOfStockCount;
      allIn += inStockCount;
      allValue += rawVal;
    }
  }

  byScope.ALL = {
    totalItems: allTotal,
    lowStockCount: allLow,
    outOfStockCount: allOut,
    inStockCount: allIn,
    inventoryValue: Math.round(allValue * 100) / 100,
  };

  return byScope;
}

/**
 * Single-pass server-side aggregation returning exact KPI metrics for ALL and
 * every stockGroup scope (KITCHEN, BARISTA, JEBENA, EXTRA, UNASSIGNED).
 * Uses canonical `availableStock = currentStock - reservedStock` and
 * `inventoryValue = currentStock * cost`.
 */
export async function getInventoryOverviewByScope(conn) {
  const InventoryItem = getInventoryItemModel(conn);
  const pipeline = [
    {
      $addFields: {
        availableStock: {
          $subtract: [
            { $ifNull: ["$currentStock", 0] },
            { $ifNull: ["$reservedStock", 0] },
          ],
        },
        resolvedScope: {
          $cond: [
            { $in: ["$stockGroup", STOCK_GROUP_VALUES] },
            "$stockGroup",
            "UNASSIGNED",
          ],
        },
        minThreshold: { $ifNull: ["$minimumStock", 0] },
        itemValue: {
          $multiply: [
            { $ifNull: ["$currentStock", 0] },
            { $ifNull: ["$cost", 0] },
          ],
        },
      },
    },
    {
      $group: {
        _id: "$resolvedScope",
        totalItems: { $sum: 1 },
        outOfStockCount: {
          $sum: { $cond: [{ $lte: ["$availableStock", 0] }, 1, 0] },
        },
        lowStockCount: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $gt: ["$availableStock", 0] },
                  { $lte: ["$availableStock", "$minThreshold"] },
                ],
              },
              1,
              0,
            ],
          },
        },
        inStockCount: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $gt: ["$availableStock", 0] },
                  { $gt: ["$availableStock", "$minThreshold"] },
                ],
              },
              1,
              0,
            ],
          },
        },
        inventoryValue: { $sum: "$itemValue" },
      },
    },
  ];
  const groupDocs = await InventoryItem.aggregate(pipeline);
  return formatOverviewByScope(groupDocs);
}

export function requireValidDashboardScope(stockGroup) {
  const parsed = parseDashboardStockGroupParam(stockGroup);
  if (!parsed.ok) {
    const err = new Error(parsed.error);
    err.status = 400;
    err.code = "INVALID_DASHBOARD_SCOPE";
    throw err;
  }
  return parsed.scope;
}

/**
 * Station-attributed consumption scope filter (applied after `$lookup` of `inv`
 * and before `$group`). Explicit `consumingStation` on StockMovement always
 * wins over owning `inv.stockGroup`, so shared stock consumed by JEBENA
 * appears in JEBENA usage without duplicating physical stock.
 */
export function buildConsumptionScopeMatch(scope = "ALL") {
  const validScope = requireValidDashboardScope(scope);
  if (validScope === "ALL") {
    return {
      $or: [
        { consumingStation: { $in: SUPPORTED_STATIONS } },
        { consumingStation: null, "inv.stockGroup": { $in: STOCK_GROUP_VALUES } },
      ],
    };
  }
  const station = stationForStockGroup(validScope);
  return {
    $or: [
      { consumingStation: station },
      { consumingStation: null, "inv.stockGroup": validScope },
    ],
  };
}

/**
 * Physical stock-area ownership scope filter (applied after `$lookup` of `inv`
 * and before `$group` for physical stock events such as Waste).
 */
export function buildOwnershipScopeMatch(scope = "ALL") {
  const validScope = requireValidDashboardScope(scope);
  if (validScope === "ALL") {
    return { "inv.stockGroup": { $in: STOCK_GROUP_VALUES } };
  }
  return { "inv.stockGroup": validScope };
}

/**
 * Inventory overview: totalItems, lowStockCount, outOfStockCount, inStockCount, inventoryValue.
 * Supports `stockGroup` scope ("ALL" | "KITCHEN" | "BARISTA" | "JEBENA").
 * @param {import("mongoose").Connection} conn
 * @param {{stockGroup?: string}} [options]
 */
export async function getInventoryOverview(conn, options = {}) {
  const scope = requireValidDashboardScope(options?.stockGroup);
  const byScope = await getInventoryOverviewByScope(conn);
  return byScope[scope] || emptyOverviewBucket();
}

/**
 * Consumption summary: OUT SaleDeduction grouped per item, scoped by consumingStation
 * (falling back to owning stockGroup only for legacy movements without consumingStation).
 */
export async function getConsumptionSummary(conn, { from = null, to = null, stockGroup = "ALL" } = {}) {
  const scope = requireValidDashboardScope(stockGroup);
  const StockMovement = getStockMovementModel(conn);
  const match = { type: "OUT", reason: "SaleDeduction" };
  if (from || to) {
    match.createdAt = {};
    if (from) match.createdAt.$gte = from;
    if (to) match.createdAt.$lt = to;
  }
  const pipeline = [
    { $match: match },
    {
      $lookup: {
        from: "inventoryitems",
        localField: "item",
        foreignField: "_id",
        as: "inv",
      },
    },
    { $unwind: { path: "$inv", preserveNullAndEmptyArrays: true } },
    { $match: buildConsumptionScopeMatch(scope) },
    {
      $group: {
        _id: "$item",
        quantityUsed: { $sum: "$quantity" },
        name: { $first: { $ifNull: ["$inv.name", "Unknown"] } },
        unit: { $first: { $ifNull: ["$inv.unit", ""] } },
      },
    },
    { $sort: { quantityUsed: -1 } },
    {
      $project: {
        itemId: { $toString: "$_id" },
        name: 1,
        unit: 1,
        quantityUsed: 1,
      },
    },
  ];
  const docs = await StockMovement.aggregate(pipeline);
  return docs.map((d) => ({
    itemId: String(d.itemId),
    name: String(d.name || ""),
    unit: String(d.unit || ""),
    quantityUsed: Number(d.quantityUsed) || 0,
  }));
}

/**
 * Waste summary: reason Waste, scoped by physical owning stockGroup.
 */
export async function getWasteSummary(conn, { from = null, to = null, stockGroup = "ALL" } = {}) {
  const scope = requireValidDashboardScope(stockGroup);
  const StockMovement = getStockMovementModel(conn);
  const match = { reason: "Waste" };
  if (from || to) {
    match.createdAt = {};
    if (from) match.createdAt.$gte = from;
    if (to) match.createdAt.$lt = to;
  }
  const pipeline = [
    { $match: match },
    {
      $lookup: {
        from: "inventoryitems",
        localField: "item",
        foreignField: "_id",
        as: "inv",
      },
    },
    { $unwind: { path: "$inv", preserveNullAndEmptyArrays: true } },
    { $match: buildOwnershipScopeMatch(scope) },
    {
      $group: {
        _id: "$item",
        quantity: { $sum: "$quantity" },
        cost: { $sum: { $ifNull: ["$totalCost", 0] } },
        name: { $first: { $ifNull: ["$inv.name", "Unknown"] } },
        unit: { $first: { $ifNull: ["$inv.unit", ""] } },
      },
    },
    { $sort: { quantity: -1 } },
    {
      $project: {
        itemId: { $toString: "$_id" },
        name: 1,
        unit: 1,
        quantity: 1,
        cost: 1,
      },
    },
  ];
  const docs = await StockMovement.aggregate(pipeline);
  const items = docs.map((d) => ({
    itemId: String(d.itemId),
    name: String(d.name || ""),
    unit: String(d.unit || ""),
    quantity: Number(d.quantity) || 0,
    cost: Math.round((Number(d.cost) || 0) * 100) / 100,
  }));
  const totalWasteQuantity = items.reduce((s, it) => s + (it.quantity || 0), 0);
  const totalWasteCost = Math.round(items.reduce((s, it) => s + (it.cost || 0), 0) * 100) / 100;
  return { totalWasteQuantity, totalWasteCost, items };
}

/**
 * Food cost summary: SaleDeduction totalCost (historical snapshot), scoped by consumingStation.
 */
export async function getFoodCostSummary(conn, { from = null, to = null, stockGroup = "ALL" } = {}) {
  const scope = requireValidDashboardScope(stockGroup);
  const StockMovement = getStockMovementModel(conn);
  const match = { reason: "SaleDeduction" };
  if (from || to) {
    match.createdAt = {};
    if (from) match.createdAt.$gte = from;
    if (to) match.createdAt.$lt = to;
  }
  const pipeline = [
    { $match: match },
    {
      $lookup: {
        from: "inventoryitems",
        localField: "item",
        foreignField: "_id",
        as: "inv",
      },
    },
    { $unwind: { path: "$inv", preserveNullAndEmptyArrays: true } },
    { $match: buildConsumptionScopeMatch(scope) },
    {
      $group: {
        _id: null,
        foodCost: { $sum: { $ifNull: ["$totalCost", 0] } },
      },
    },
  ];
  const [doc] = await StockMovement.aggregate(pipeline);
  return { foodCost: Math.round((Number(doc?.foodCost) || 0) * 100) / 100 };
}

/**
 * Top consumed ingredients: top 10 by quantityUsed, scoped by consumingStation.
 */
export async function getTopConsumedIngredients(conn, { from = null, to = null, stockGroup = "ALL" } = {}) {
  const scope = requireValidDashboardScope(stockGroup);
  const StockMovement = getStockMovementModel(conn);
  const match = { type: "OUT", reason: "SaleDeduction" };
  if (from || to) {
    match.createdAt = {};
    if (from) match.createdAt.$gte = from;
    if (to) match.createdAt.$lt = to;
  }
  const pipeline = [
    { $match: match },
    {
      $lookup: {
        from: "inventoryitems",
        localField: "item",
        foreignField: "_id",
        as: "inv",
      },
    },
    { $unwind: { path: "$inv", preserveNullAndEmptyArrays: true } },
    { $match: buildConsumptionScopeMatch(scope) },
    {
      $group: {
        _id: "$item",
        quantityUsed: { $sum: "$quantity" },
        name: { $first: { $ifNull: ["$inv.name", "Unknown"] } },
        unit: { $first: { $ifNull: ["$inv.unit", ""] } },
      },
    },
    { $sort: { quantityUsed: -1 } },
    { $limit: 10 },
    {
      $project: {
        itemId: { $toString: "$_id" },
        name: 1,
        unit: 1,
        quantityUsed: 1,
      },
    },
  ];
  const docs = await StockMovement.aggregate(pipeline);
  return docs.map((d) => ({
    itemId: String(d.itemId),
    name: String(d.name || ""),
    unit: String(d.unit || ""),
    quantityUsed: Number(d.quantityUsed) || 0,
  }));
}

/**
 * List StockMovements scoped by canonical linked InventoryItem ownership (`inv.stockGroup`).
 * Missing/deleted InventoryItem references and legacy EXTRA/UNASSIGNED items are excluded
 * from ALL, KITCHEN, BARISTA, and JEBENA so they never leak across areas.
 */
export async function listScopedMovements(
  conn,
  { query = {}, stockGroup = "ALL", limit = 200 } = {}
) {
  const scope = requireValidDashboardScope(stockGroup);
  const StockMovement = getStockMovementModel(conn);
  const baseMatch = { ...query };
  if (typeof baseMatch.item === "string" && mongoose.isValidObjectId(baseMatch.item)) {
    baseMatch.item = new mongoose.Types.ObjectId(baseMatch.item);
  }
  const pipeline = [
    { $match: baseMatch },
    {
      $lookup: {
        from: "inventoryitems",
        localField: "item",
        foreignField: "_id",
        as: "inv",
      },
    },
    { $unwind: { path: "$inv", preserveNullAndEmptyArrays: true } },
    { $match: buildOwnershipScopeMatch(scope) },
    { $sort: { createdAt: -1 } },
    { $limit: limit },
    { $project: { inv: 0 } },
  ];
  return StockMovement.aggregate(pipeline);
}
