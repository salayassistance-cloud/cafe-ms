import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  STOCK_GROUP,
  STOCK_GROUP_VALUES,
  STOCK_GROUP_READ_VALUES,
  normalizeStockGroup,
  stationForStockGroup,
} from "../lib/inventoryCategories.js";
import {
  MANAGER_WORKSPACE_SCOPES,
  filterItemsByWorkspaceScope,
  computeWorkspaceSummaryMetrics,
  eligibleExtraStockCandidates,
} from "../lib/managerInventoryContext.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

describe("WP-INVENTORY-AREA-REPORT-REALIGNMENT-1 (pure policy & UI)", () => {
  test("STOCK_GROUP_VALUES and MANAGER_WORKSPACE_SCOPES expose only KITCHEN, BARISTA, JEBENA (no EXTRA)", () => {
    assert.deepEqual(STOCK_GROUP_VALUES, ["KITCHEN", "BARISTA", "JEBENA"]);
    assert.equal(STOCK_GROUP_VALUES.includes("EXTRA"), false);
    assert.equal(STOCK_GROUP_VALUES.includes("ALL"), false);
    assert.equal(STOCK_GROUP_READ_VALUES.includes("EXTRA"), true);

    assert.equal(MANAGER_WORKSPACE_SCOPES.includes("EXTRA"), false);
    assert.deepEqual(MANAGER_WORKSPACE_SCOPES, [
      "ALL",
      "KITCHEN",
      "BARISTA",
      "JEBENA",
      "UNASSIGNED",
    ]);

    assert.equal(normalizeStockGroup("KITCHEN"), "KITCHEN");
    assert.equal(normalizeStockGroup("BARISTA"), "BARISTA");
    assert.equal(normalizeStockGroup("JEBENA"), "JEBENA");
    assert.equal(normalizeStockGroup("EXTRA"), null);
    assert.equal(normalizeStockGroup("ALL"), null);
    assert.equal(stationForStockGroup("JEBENA"), "HOT_DRINK");
  });

  test("InventoryUI exposes ALL, KITCHEN, BARISTA, JEBENA only and scopes dashboard, H6.1, alerts, and movements with race guards", () => {
    const uiSrc = read("app/components/InventoryUI.jsx");
    assert.equal(uiSrc.includes("stockGroupFilter === 'EXTRA'"), false);
    assert.ok(uiSrc.includes("...STOCK_GROUP_VALUES.map"));
    assert.ok(uiSrc.includes("effectiveDashboardScope"));
    assert.ok(uiSrc.includes("dashboardSeqRef"));
    assert.ok(uiSrc.includes("foodCostSeqRef"));
    assert.ok(uiSrc.includes("alertsSeqRef"));
    assert.ok(uiSrc.includes("movementSeqRef"));
    assert.ok(
      uiSrc.includes("/api/manager/inventory-dashboard?stockGroup=${encodeURIComponent(effectiveDashboardScope)}")
    );
    assert.ok(
      uiSrc.includes("/api/manager/food-cost-analytics?stockGroup=${encodeURIComponent(effectiveDashboardScope)}")
    );
    assert.ok(
      uiSrc.includes("/api/manager/inventory-alerts?stockGroup=${encodeURIComponent(effectiveDashboardScope)}")
    );
    assert.ok(uiSrc.includes("params.set('stockGroup', effectiveDashboardScope)"));
    assert.ok(uiSrc.includes("if (reqId !== dashboardSeqRef.current) return;"));
    assert.ok(uiSrc.includes("if (reqId !== foodCostSeqRef.current) return;"));
    assert.ok(uiSrc.includes("if (reqId !== alertsSeqRef.current) return;"));
    assert.ok(uiSrc.includes("setDashboard(null);"));
    assert.ok(uiSrc.includes("setFoodCostData(null);"));
    assert.ok(uiSrc.includes("setAlerts({ lowStock: [], outOfStock: [] });"));
    assert.ok(uiSrc.includes("setMovements([]);"));
  });

  test("food-cost-analytics, inventory-alerts, and movements routes validate stockGroup and pass scope to services", () => {
    const foodCostRoute = read("app/api/manager/food-cost-analytics/route.js");
    assert.ok(foodCostRoute.includes("parseDashboardStockGroupParam"));
    assert.ok(foodCostRoute.includes("getFoodCostSummary(conn, { from, to, stockGroup: scope })"));
    assert.ok(foodCostRoute.includes("getFoodCostTrend(conn, { from, to, stockGroup: scope })"));
    assert.ok(foodCostRoute.includes("getTopCostIngredients(conn, { from, to, stockGroup: scope })"));

    const alertsRoute = read("app/api/manager/inventory-alerts/route.js");
    assert.ok(alertsRoute.includes("parseDashboardStockGroupParam"));
    assert.ok(alertsRoute.includes("getInventoryAlerts(conn, { stockGroup: scopeCheck.scope })"));

    const movementsRoute = read("app/api/inventory/movements/route.js");
    assert.ok(movementsRoute.includes("parseDashboardStockGroupParam"));
    assert.ok(movementsRoute.includes("listScopedMovements(conn, {"));
    assert.ok(movementsRoute.includes("stockGroup: scopeCheck.scope"));
  });

  test("inventory-dashboard route passes scopeCheck.scope to every dashboard report section", () => {
    const routeSrc = read("app/api/manager/inventory-dashboard/route.js");
    assert.ok(routeSrc.includes("getConsumptionSummary(conn, { from, to, stockGroup: scope })"));
    assert.ok(routeSrc.includes("getWasteSummary(conn, { from, to, stockGroup: scope })"));
    assert.ok(routeSrc.includes("getFoodCostSummary(conn, { from, to, stockGroup: scope })"));
    assert.ok(routeSrc.includes("getTopConsumedIngredients(conn, { from, to, stockGroup: scope })"));
  });

  test("filterItemsByWorkspaceScope and computeWorkspaceSummaryMetrics isolate stations and exclude double-counting", () => {
    const items = [
      { _id: "1", name: "Flour", stockGroup: "KITCHEN", currentStock: 10, reservedStock: 0, minimumStock: 2, cost: 50 },
      { _id: "2", name: "Milk", stockGroup: "BARISTA", currentStock: 5, reservedStock: 0, minimumStock: 1, cost: 40 },
      { _id: "3", name: "Coffee", stockGroup: "JEBENA", currentStock: 8, reservedStock: 0, minimumStock: 2, cost: 100 },
      { _id: "4", name: "Legacy Extra", stockGroup: STOCK_GROUP.EXTRA, currentStock: 3, reservedStock: 0, minimumStock: 1, cost: 10 },
    ];
    assert.equal(filterItemsByWorkspaceScope(items, "KITCHEN").length, 1);
    assert.equal(filterItemsByWorkspaceScope(items, "BARISTA").length, 1);
    assert.equal(filterItemsByWorkspaceScope(items, "JEBENA").length, 1);

    const kMetrics = computeWorkspaceSummaryMetrics(items, "KITCHEN");
    assert.equal(kMetrics.totalItems, 1);
    assert.equal(kMetrics.inventoryValue, 500);
  });

  test("ExtraItem designation candidates derive from KITCHEN/BARISTA/JEBENA without EXTRA stockGroup", () => {
    const items = [
      { _id: "1", name: "Milk", stockGroup: "KITCHEN", isActive: true, isDeleted: false },
      { _id: "2", name: "Syrup", stockGroup: "BARISTA", isActive: true, isDeleted: false },
      { _id: "3", name: "Sugar", stockGroup: "JEBENA", isActive: true, isDeleted: false },
      { _id: "4", name: "Legacy Extra", stockGroup: "EXTRA", isActive: true, isDeleted: false },
    ];
    const eligible = eligibleExtraStockCandidates(items);
    assert.deepEqual(
      eligible.map((i) => i.name),
      ["Syrup", "Sugar", "Milk"]
    );
  });
});
