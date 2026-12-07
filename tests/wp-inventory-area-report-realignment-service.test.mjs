import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  parseDashboardStockGroupParam,
  formatOverviewByScope,
  buildConsumptionScopeMatch,
  buildOwnershipScopeMatch,
  getConsumptionSummary,
  getWasteSummary,
  getFoodCostSummary,
  getTopConsumedIngredients,
  listScopedMovements,
} = await import("../lib/inventoryDashboardService.js");
const {
  getFoodCostSummary: getH61FoodCostSummary,
  getFoodCostTrend: getH61FoodCostTrend,
  getTopCostIngredients: getH61TopCostIngredients,
} = await import("../lib/foodCostAnalyticsService.js");
const { getInventoryAlerts } = await import("../lib/inventoryAlertService.js");
const {
  validateInventoryItemCreate,
  validateInventoryItemUpdate,
} = await import("../lib/inventoryValidation.js");

function makeDashboardConn() {
  const pipelines = [];
  const itemPipelines = [];
  const StockMovement = {
    async aggregate(pipeline) {
      pipelines.push(pipeline);
      return [];
    },
  };
  const InventoryItem = {
    async aggregate(pipeline) {
      itemPipelines.push(pipeline);
      return [];
    },
  };
  return {
    pipelines,
    itemPipelines,
    conn: {
      models: { StockMovement, InventoryItem },
    },
  };
}

describe("WP-INVENTORY-AREA-REPORT-REALIGNMENT-1 (service & validation)", () => {
  test("validateInventoryItemCreate and Update reject EXTRA and ALL, and accept KITCHEN/BARISTA/JEBENA", () => {
    for (const invalid of ["EXTRA", "ALL", "INVALID"]) {
      const createRes = validateInventoryItemCreate({
        name: "Milk",
        category: "Dairy",
        stockGroup: invalid,
        unit: "ml",
      });
      assert.equal(Boolean(createRes.ok), false);

      const updateRes = validateInventoryItemUpdate({ stockGroup: invalid });
      assert.equal(Boolean(updateRes.ok), false);
    }

    for (const valid of ["KITCHEN", "BARISTA", "JEBENA"]) {
      const createRes = validateInventoryItemCreate({
        name: "Milk",
        category: "Dairy",
        stockGroup: valid,
        unit: "ml",
      });
      assert.equal(createRes.ok, true);
      assert.equal(createRes.data.stockGroup, valid);
    }
  });

  test("parseDashboardStockGroupParam accepts ALL/KITCHEN/BARISTA/JEBENA and fails closed on EXTRA/UNASSIGNED/INVALID", () => {
    assert.deepEqual(parseDashboardStockGroupParam(null), { ok: true, scope: "ALL" });
    assert.deepEqual(parseDashboardStockGroupParam(""), { ok: true, scope: "ALL" });
    assert.deepEqual(parseDashboardStockGroupParam("kitchen"), { ok: true, scope: "KITCHEN" });
    assert.deepEqual(parseDashboardStockGroupParam("BARISTA"), { ok: true, scope: "BARISTA" });
    assert.deepEqual(parseDashboardStockGroupParam("JEBENA"), { ok: true, scope: "JEBENA" });
    assert.equal(parseDashboardStockGroupParam("EXTRA").ok, false);
    assert.equal(parseDashboardStockGroupParam("UNASSIGNED").ok, false);
    assert.equal(parseDashboardStockGroupParam("DROP TABLE").ok, false);
  });

  test("formatOverviewByScope counts ALL across KITCHEN+BARISTA+JEBENA once without double counting", () => {
    const out = formatOverviewByScope([
      { _id: "KITCHEN", totalItems: 2, lowStockCount: 1, outOfStockCount: 0, inStockCount: 1, inventoryValue: 100 },
      { _id: "BARISTA", totalItems: 3, lowStockCount: 0, outOfStockCount: 1, inStockCount: 2, inventoryValue: 200 },
      { _id: "JEBENA", totalItems: 1, lowStockCount: 0, outOfStockCount: 0, inStockCount: 1, inventoryValue: 50 },
      { _id: "UNASSIGNED", totalItems: 4, lowStockCount: 0, outOfStockCount: 0, inStockCount: 4, inventoryValue: 999 },
    ]);
    assert.equal(out.ALL.totalItems, 6);
    assert.equal(out.ALL.inventoryValue, 350);
    assert.equal(out.UNASSIGNED.totalItems, 4);
  });

  test("buildConsumptionScopeMatch attributes shared stock by consumingStation while buildOwnershipScopeMatch uses owning stockGroup", () => {
    assert.deepEqual(buildConsumptionScopeMatch("JEBENA"), {
      $or: [
        { consumingStation: "HOT_DRINK" },
        { consumingStation: null, "inv.stockGroup": "JEBENA" },
      ],
    });
    assert.deepEqual(buildOwnershipScopeMatch("KITCHEN"), {
      "inv.stockGroup": "KITCHEN",
    });
  });

  test("dashboard summary queries pass scope match stage before $group and reject invalid scope", async () => {
    const { conn, pipelines } = makeDashboardConn();
    await getConsumptionSummary(conn, { stockGroup: "JEBENA" });
    await getWasteSummary(conn, { stockGroup: "BARISTA" });
    await getFoodCostSummary(conn, { stockGroup: "KITCHEN" });
    await getTopConsumedIngredients(conn, { stockGroup: "ALL" });

    assert.equal(pipelines.length, 4);
    for (const p of pipelines) {
      const matchStages = p.filter((s) => "$match" in s);
      const groupIdx = p.findIndex((s) => "$group" in s);
      assert.ok(matchStages.length >= 2);
      assert.ok(groupIdx > 1);
    }

    await assert.rejects(() => getConsumptionSummary(conn, { stockGroup: "EXTRA" }));
  });

  test("H6.1 foodCostAnalyticsService applies identical consumingStation scope before $group and rejects invalid scopes", async () => {
    const { conn, pipelines } = makeDashboardConn();
    await getH61FoodCostSummary(conn, { stockGroup: "JEBENA" });
    await getH61FoodCostTrend(conn, { stockGroup: "JEBENA" });
    await getH61TopCostIngredients(conn, { stockGroup: "JEBENA" });

    assert.equal(pipelines.length, 3);
    for (const p of pipelines) {
      const scopeMatch = p.find((s) => s.$match?.$or);
      assert.deepEqual(scopeMatch.$match, {
        $or: [
          { consumingStation: "HOT_DRINK" },
          { consumingStation: null, "inv.stockGroup": "JEBENA" },
        ],
      });
      const scopeIdx = p.indexOf(scopeMatch);
      const groupIdx = p.findIndex((s) => "$group" in s);
      assert.ok(scopeIdx > 0 && groupIdx > scopeIdx);
    }

    const { conn: allConn, pipelines: allPipelines } = makeDashboardConn();
    await getH61FoodCostSummary(allConn, { stockGroup: "ALL" });
    assert.deepEqual(allPipelines[0].find((s) => s.$match?.$or).$match, {
      $or: [
        { consumingStation: { $in: ["KITCHEN", "BARISTA", "HOT_DRINK"] } },
        { consumingStation: null, "inv.stockGroup": { $in: ["KITCHEN", "BARISTA", "JEBENA"] } },
      ],
    });

    await assert.rejects(() => getH61FoodCostSummary(conn, { stockGroup: "EXTRA" }));
    await assert.rejects(() => getH61FoodCostTrend(conn, { stockGroup: "UNASSIGNED" }));
    await assert.rejects(() => getH61TopCostIngredients(conn, { stockGroup: "BOGUS" }));
  });

  test("getInventoryAlerts filters by owning stockGroup on ALL (excluding EXTRA/UNASSIGNED) and station scopes", async () => {
    const { conn, itemPipelines } = makeDashboardConn();
    await getInventoryAlerts(conn, { stockGroup: "ALL" });
    assert.equal(itemPipelines.length, 2);
    for (const p of itemPipelines) {
      assert.deepEqual(p[0].$match, { stockGroup: { $in: ["KITCHEN", "BARISTA", "JEBENA"] } });
    }

    const { conn: kConn, itemPipelines: kPipelines } = makeDashboardConn();
    await getInventoryAlerts(kConn, { stockGroup: "KITCHEN" });
    for (const p of kPipelines) {
      assert.deepEqual(p[0].$match, { stockGroup: "KITCHEN" });
    }

    await assert.rejects(() => getInventoryAlerts(conn, { stockGroup: "EXTRA" }));
    await assert.rejects(() => getInventoryAlerts(conn, { stockGroup: "UNASSIGNED" }));
  });

  test("listScopedMovements filters by linked InventoryItem ownership, excludes missing/EXTRA/UNASSIGNED, and rejects invalid scopes", async () => {
    const { conn, pipelines } = makeDashboardConn();
    await listScopedMovements(conn, { query: { type: "IN" }, stockGroup: "ALL", limit: 200 });
    await listScopedMovements(conn, { query: {}, stockGroup: "BARISTA", limit: 200 });

    assert.equal(pipelines.length, 2);
    assert.deepEqual(pipelines[0][3].$match, {
      "inv.stockGroup": { $in: ["KITCHEN", "BARISTA", "JEBENA"] },
    });
    assert.deepEqual(pipelines[1][3].$match, { "inv.stockGroup": "BARISTA" });

    await assert.rejects(() => listScopedMovements(conn, { stockGroup: "EXTRA" }));
    await assert.rejects(() => listScopedMovements(conn, { stockGroup: "UNASSIGNED" }));
  });
});
