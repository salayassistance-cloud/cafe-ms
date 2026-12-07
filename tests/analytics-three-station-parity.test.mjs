// tests/analytics-three-station-parity.test.mjs
//
// DB-free unit test suite for WP-3.9.2R Phase 2:
// Three-Station Analytics & Manager Reporting Parity (KITCHEN, BARISTA, HOT_DRINK / JEBENA BUNA).
//
// Verifies:
// 1. HOT_DRINK single-station duration calculation
// 2. HOT_DRINK multi-station duration with explicit timestamps
// 3. HOT_DRINK missing station timestamps on a mixed order returns null
// 4. Kitchen fallback excludes orders containing HOT_DRINK
// 5. Barista fallback excludes orders containing HOT_DRINK
// 6. HOT_DRINK fallback excludes orders containing FOOD or DRINK
// 7. Concurrent three-station preparation is not summed into customer fulfillment time
// 8. commonAvgSec is weighted by actual valid station observations
// 9. HOT_DRINK cancelled line items do not create duration observations
// 10. Missing timestamps are safely excluded
// 11. Zero and negative durations are excluded and do not fall back
// 12. hotDrinkPerf aggregation
// 13. HOT_DRINK staff attribution
// 14. HOT_DRINK revenue convention parity with existing station aggregates
// 15. hotDrinkAvgSec
// 16. hotDrinkMeasured
// 17. hotDrinkPerf staff-name enrichment
// 18. Existing Kitchen and Barista analytics behavior remains compatible
// 19. Existing analytics response fields remain present
// 20. Mixed orders do not cause double-counting or false fallback attribution
// 21. Legacy single-station fallback functions when station timestamps are genuinely missing

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { buildReport } = await import("../lib/analytics.js");
const { enrichWithStaffNames } = await import("../lib/reportService.js");

const from = new Date("2026-11-01T00:00:00.000Z");
const to = new Date("2026-11-02T00:00:00.000Z");

function makeOrder(overrides = {}) {
  return {
    _id: "ord-" + Math.random().toString(36).slice(2, 8),
    orderNumber: "101",
    status: "PAID",
    createdAt: new Date("2026-11-01T10:00:00.000Z"),
    preparingAt: new Date("2026-11-01T10:02:00.000Z"),
    readyAt: new Date("2026-11-01T10:17:00.000Z"), // 15 min = 900 sec
    items: [],
    ...overrides,
  };
}

describe("WP-3.9.2R Phase 2: Three-Station Analytics & Reporting Parity", () => {
  test("1. HOT_DRINK single-station duration calculation with explicit timestamps", () => {
    const o = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:05:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:15:00.000Z"), // 10 min = 600 sec
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.hotDrinkAvgSec, 600);
    assert.equal(report.kitchen.hotDrinkMeasured, 1);
  });

  test("2. HOT_DRINK multi-station duration with explicit timestamps calculates independently", () => {
    const o = makeOrder({
      items: [
        { type: "FOOD", price: 100, quantity: 1 },
        { type: "DRINK", price: 40, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
      kitchenPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      kitchenReadyAt: new Date("2026-11-01T10:20:00.000Z"), // 20 min = 1200 sec
      baristaPreparingAt: new Date("2026-11-01T10:02:00.000Z"),
      baristaReadyAt: new Date("2026-11-01T10:07:00.000Z"), // 5 min = 300 sec
      hotDrinkPreparingAt: new Date("2026-11-01T10:03:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:13:00.000Z"), // 10 min = 600 sec
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.kitchenAvgSec, 1200);
    assert.equal(report.kitchen.baristaAvgSec, 300);
    assert.equal(report.kitchen.hotDrinkAvgSec, 600);
    assert.equal(report.kitchen.kitchenMeasured, 1);
    assert.equal(report.kitchen.baristaMeasured, 1);
    assert.equal(report.kitchen.hotDrinkMeasured, 1);
  });

  test("3. HOT_DRINK missing station timestamps on a mixed order returns null rather than polluting", () => {
    const o = makeOrder({
      items: [
        { type: "FOOD", price: 100, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
      // No station timestamps, only order-level
      preparingAt: new Date("2026-11-01T10:00:00.000Z"),
      readyAt: new Date("2026-11-01T10:25:00.000Z"),
    });
    const report = buildReport([o], from, to, "daily");
    // Because it is a mixed order without station timestamps, neither kitchen nor hotDrink should guess
    assert.equal(report.kitchen.kitchenAvgSec, 0);
    assert.equal(report.kitchen.kitchenMeasured, 0);
    assert.equal(report.kitchen.hotDrinkAvgSec, 0);
    assert.equal(report.kitchen.hotDrinkMeasured, 0);
  });

  test("4. Kitchen fallback excludes orders containing HOT_DRINK", () => {
    const o = makeOrder({
      items: [
        { type: "FOOD", price: 100, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
      // Missing kitchen station timestamps
      kitchenPreparingAt: null,
      kitchenReadyAt: null,
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.kitchenMeasured, 0, "Kitchen fallback must NOT trigger when HOT_DRINK is present");
  });

  test("5. Barista fallback excludes orders containing HOT_DRINK", () => {
    const o = makeOrder({
      items: [
        { type: "DRINK", price: 50, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
      // Missing barista station timestamps
      baristaPreparingAt: null,
      baristaReadyAt: null,
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.baristaMeasured, 0, "Barista fallback must NOT trigger when HOT_DRINK is present");
  });

  test("6. HOT_DRINK fallback excludes orders containing FOOD or DRINK", () => {
    const o1 = makeOrder({
      items: [
        { type: "FOOD", price: 50, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
    });
    const report1 = buildReport([o1], from, to, "daily");
    assert.equal(report1.kitchen.hotDrinkMeasured, 0, "HOT_DRINK fallback must NOT trigger when FOOD is present");

    const o2 = makeOrder({
      items: [
        { type: "DRINK", price: 50, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
    });
    const report2 = buildReport([o2], from, to, "daily");
    assert.equal(report2.kitchen.hotDrinkMeasured, 0, "HOT_DRINK fallback must NOT trigger when DRINK is present");
  });

  test("7. Concurrent three-station preparation is not summed into customer fulfillment time", () => {
    const o = makeOrder({
      preparingAt: new Date("2026-11-01T10:00:00.000Z"),
      readyAt: new Date("2026-11-01T10:15:00.000Z"), // 15 min = 900 sec overall
      items: [
        { type: "FOOD", price: 100, quantity: 1 },
        { type: "DRINK", price: 40, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
      kitchenPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      kitchenReadyAt: new Date("2026-11-01T10:15:00.000Z"), // 900 sec
      baristaPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      baristaReadyAt: new Date("2026-11-01T10:05:00.000Z"), // 300 sec
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:10:00.000Z"), // 600 sec
    });
    const report = buildReport([o], from, to, "daily");
    // Overall fulfillment must remain 900 sec (not 900 + 300 + 600 = 1800 sec!)
    assert.equal(report.kitchen.avgFulfillmentSec, 900);
  });

  test("8. commonAvgSec is weighted by actual valid station observations across all three stations", () => {
    const o1 = makeOrder({
      items: [{ type: "FOOD", price: 100, quantity: 1 }],
      kitchenPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      kitchenReadyAt: new Date("2026-11-01T10:10:00.000Z"), // 600 sec
    });
    const o2 = makeOrder({
      items: [{ type: "DRINK", price: 50, quantity: 1 }],
      baristaPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      baristaReadyAt: new Date("2026-11-01T10:05:00.000Z"), // 300 sec
    });
    const o3 = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:15:00.000Z"), // 900 sec
    });
    const report = buildReport([o1, o2, o3], from, to, "daily");
    // Observations: [600, 300, 900] -> avg = 600 sec
    assert.equal(report.kitchen.commonAvgSec, 600);
    assert.equal(report.kitchen.commonMeasured, 3);
  });

  test("9. HOT_DRINK cancelled line items do not create duration observations", () => {
    const o = makeOrder({
      items: [
        { type: "HOT_DRINK", price: 50, quantity: 1, cancelled: true },
      ],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:10:00.000Z"),
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.hotDrinkMeasured, 0);
  });

  test("10. Missing timestamps on order with no timestamps are safely excluded from hotDrinkMeasured", () => {
    const o = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: null, // Still preparing, not ready
      preparingAt: null,
      readyAt: null,
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.hotDrinkMeasured, 0);
  });

  test("11. Zero and negative explicit station durations are excluded and do not fall back", () => {
    // Both orders have valid order-level timestamps, proving explicit invalid station durations do NOT fall back!
    const oZero = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:00:00.000Z"), // 0 sec
      preparingAt: new Date("2026-11-01T10:00:00.000Z"),
      readyAt: new Date("2026-11-01T10:15:00.000Z"), // 900 sec order level
    });
    const oNegative = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:05:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:00:00.000Z"), // negative
      preparingAt: new Date("2026-11-01T10:00:00.000Z"),
      readyAt: new Date("2026-11-01T10:15:00.000Z"), // 900 sec order level
    });
    const report = buildReport([oZero, oNegative], from, to, "daily");
    assert.equal(report.kitchen.hotDrinkMeasured, 0, "Invalid explicit station durations must return null immediately");
  });

  test("12. hotDrinkPerf aggregation groups correctly by hotDrinkStaffId", () => {
    const staff1 = "507f1f77bcf86cd799439011";
    const staff2 = "507f1f77bcf86cd799439012";
    const o1 = makeOrder({
      hotDrinkStaffId: staff1,
      totalAmount: 100,
      items: [{ type: "HOT_DRINK", price: 100, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:06:00.000Z"), // 360 sec
    });
    const o2 = makeOrder({
      hotDrinkStaffId: staff1,
      totalAmount: 150,
      items: [{ type: "HOT_DRINK", price: 150, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:10:00.000Z"), // 600 sec
    });
    const o3 = makeOrder({
      hotDrinkStaffId: staff2,
      totalAmount: 80,
      items: [{ type: "HOT_DRINK", price: 80, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:05:00.000Z"), // 300 sec
    });
    const report = buildReport([o1, o2, o3], from, to, "daily");
    assert.ok(Array.isArray(report.hotDrinkPerf));
    assert.equal(report.hotDrinkPerf.length, 2);

    const p1 = report.hotDrinkPerf.find((p) => p.staffId === staff1);
    assert.equal(p1.orders, 2);
    assert.equal(p1.revenue, 250);
    assert.equal(p1.avgFulfillmentSec, 480); // (360 + 600) / 2

    const p2 = report.hotDrinkPerf.find((p) => p.staffId === staff2);
    assert.equal(p2.orders, 1);
    assert.equal(p2.revenue, 80);
    assert.equal(p2.avgFulfillmentSec, 300);
  });

  test("13. HOT_DRINK staff attribution sorts by revenue descending", () => {
    const staffLow = "507f1f77bcf86cd799439011";
    const staffHigh = "507f1f77bcf86cd799439012";
    const o1 = makeOrder({
      hotDrinkStaffId: staffLow,
      totalAmount: 50,
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
    });
    const o2 = makeOrder({
      hotDrinkStaffId: staffHigh,
      totalAmount: 500,
      items: [{ type: "HOT_DRINK", price: 500, quantity: 1 }],
    });
    const report = buildReport([o1, o2], from, to, "daily");
    assert.equal(report.hotDrinkPerf[0].staffId, staffHigh);
    assert.equal(report.hotDrinkPerf[1].staffId, staffLow);
  });

  test("14. HOT_DRINK revenue convention parity: unpaid orders do not increment perf revenue", () => {
    const staff = "507f1f77bcf86cd799439011";
    const oPending = makeOrder({
      status: "READY", // not PAID
      hotDrinkStaffId: staff,
      totalAmount: 200,
      items: [{ type: "HOT_DRINK", price: 200, quantity: 1 }],
    });
    const report = buildReport([oPending], from, to, "daily");
    const p = report.hotDrinkPerf.find((entry) => entry.staffId === staff);
    assert.equal(p.orders, 1);
    assert.equal(p.revenue, 0, "Unpaid orders must not count towards performance revenue");
  });

  test("15. hotDrinkAvgSec correctly calculates station average across multiple tickets", () => {
    const o1 = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:04:00.000Z"), // 240 sec
    });
    const o2 = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:08:00.000Z"), // 480 sec
    });
    const report = buildReport([o1, o2], from, to, "daily");
    assert.equal(report.kitchen.hotDrinkAvgSec, 360); // (240 + 480) / 2
  });

  test("16. hotDrinkMeasured accurately counts observations", () => {
    const o1 = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      hotDrinkReadyAt: new Date("2026-11-01T10:04:00.000Z"),
    });
    const o2 = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: null,
      hotDrinkReadyAt: null,
      preparingAt: null,
      readyAt: null,
    });
    const report = buildReport([o1, o2], from, to, "daily");
    assert.equal(report.kitchen.hotDrinkMeasured, 1);
  });

  test("17. hotDrinkPerf staff-name enrichment adds staff name using getStaffModel contract", async () => {
    const staffId = "507f1f77bcf86cd799439011";
    const report = {
      kitchenPerf: [],
      baristaPerf: [],
      hotDrinkPerf: [{ staffId, orders: 3, revenue: 150, avgFulfillmentSec: 320 }],
    };
    const mockStaffDoc = { _id: staffId, name: "Chaltu Buna", role: "HOT_DRINK" };
    const mockConn = {
      models: {
        Staff: {
          find: (query) => {
            assert.deepEqual(query, { _id: { $in: [staffId] } });
            return {
              select: (fields) => {
                assert.equal(fields, "name role");
                return {
                  lean: async () => [mockStaffDoc],
                };
              },
            };
          },
        },
      },
    };
    const enriched = await enrichWithStaffNames(mockConn, report);
    assert.equal(enriched.hotDrinkPerf[0].name, "Chaltu Buna");
  });

  test("18. Existing Kitchen and Barista analytics behavior remains compatible", () => {
    const o = makeOrder({
      items: [
        { type: "FOOD", price: 120, quantity: 1 },
        { type: "DRINK", price: 60, quantity: 1 },
      ],
      kitchenPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      kitchenReadyAt: new Date("2026-11-01T10:10:00.000Z"), // 600 sec
      baristaPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      baristaReadyAt: new Date("2026-11-01T10:04:00.000Z"), // 240 sec
      kitchenStaffId: "k-1",
      baristaStaffId: "b-1",
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.kitchenAvgSec, 600);
    assert.equal(report.kitchen.baristaAvgSec, 240);
    assert.equal(report.kitchenPerf[0].staffId, "k-1");
    assert.equal(report.baristaPerf[0].staffId, "b-1");
  });

  test("19. Existing analytics response fields remain present", () => {
    const o = makeOrder({
      items: [{ type: "FOOD", price: 100, quantity: 1 }],
    });
    const report = buildReport([o], from, to, "daily");
    const requiredKeys = [
      "interval", "range", "kpis", "hourly", "shifts", "daily", "weekly",
      "topItems", "slowItems", "waiterPerf", "kitchenPerf", "baristaPerf",
      "hotDrinkPerf", "kitchen", "paymentBreakdown", "transferByAccount"
    ];
    for (const key of requiredKeys) {
      assert.ok(key in report, `Report missing expected key: ${key}`);
    }
  });

  test("20. Mixed orders do not cause double-counting or false fallback attribution", () => {
    const o = makeOrder({
      items: [
        { type: "FOOD", price: 100, quantity: 1 },
        { type: "HOT_DRINK", price: 50, quantity: 1 },
      ],
      kitchenPreparingAt: new Date("2026-11-01T10:00:00.000Z"),
      kitchenReadyAt: new Date("2026-11-01T10:08:00.000Z"), // 480 sec
      // hotDrink station timestamps missing
      hotDrinkPreparingAt: null,
      hotDrinkReadyAt: null,
      preparingAt: new Date("2026-11-01T10:00:00.000Z"),
      readyAt: new Date("2026-11-01T10:20:00.000Z"), // 1200 sec order level
    });
    const report = buildReport([o], from, to, "daily");
    assert.equal(report.kitchen.kitchenAvgSec, 480, "Kitchen must use its explicit timestamp");
    assert.equal(report.kitchen.kitchenMeasured, 1);
    assert.equal(report.kitchen.hotDrinkMeasured, 0, "Hot drink must NOT fall back to 1200 sec on mixed order");
    assert.equal(report.kitchen.commonMeasured, 1, "Only kitchen observation should be present in common pool");
    assert.equal(report.kitchen.commonAvgSec, 480);
  });

  test("21. Legacy single-station fallback functions when station timestamps are genuinely missing", () => {
    const oLegacy = makeOrder({
      items: [{ type: "HOT_DRINK", price: 50, quantity: 1 }],
      hotDrinkPreparingAt: null,
      hotDrinkReadyAt: null,
      preparingAt: new Date("2026-11-01T10:00:00.000Z"),
      readyAt: new Date("2026-11-01T10:10:00.000Z"), // 600 sec order level
    });
    const report = buildReport([oLegacy], from, to, "daily");
    assert.equal(report.kitchen.hotDrinkMeasured, 1, "Legacy pure single-station order must fall back to order duration");
    assert.equal(report.kitchen.hotDrinkAvgSec, 600);
  });
});
