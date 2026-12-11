import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  evaluateInventoryReservationCompatibility,
  evaluateInventoryAccessAndGroupChange,
  buildInventoryItemCasFilter,
  ACTIVE_CROSS_STATION_RESERVATION_CODE,
  ACTIVE_RESERVATION_HOLD_STATUSES,
  STOCK_ACCESS_IN_USE_CODE,
  STOCK_GROUP_IN_USE_CODE,
} = await import("../lib/inventoryValidation.js");

const ITEM_ID = "507f1f77bcf86cd799439011";
const OTHER_ITEM_ID = "507f1f77bcf86cd799439022";

test("WP-SHARED-STOCK-3B: Active Reservation Downgrade Protection", async (t) => {
  await t.test("1. Active RESERVED cross-station hold blocks SHARED -> OWN_STATION downgrade", () => {
    const res = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "KITCHEN",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-1",
          status: "RESERVED",
          items: [
            {
              inventoryItemId: ITEM_ID,
              consumingStation: "BARISTA",
              reservedQuantity: 2,
            },
          ],
        },
      ],
    });
    assert.equal(res.blocked, true);
    assert.equal(res.code, ACTIVE_CROSS_STATION_RESERVATION_CODE);
    assert.equal(res.consumingStation, "BARISTA");
  });

  await t.test("2. Active CONSUMING cross-station hold blocks SHARED -> OWN_STATION downgrade", () => {
    const res = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "KITCHEN",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-2",
          status: "CONSUMING",
          items: [
            {
              inventoryItemId: ITEM_ID,
              consumingStation: "HOT_DRINK",
              reservedQuantity: 0.5,
            },
          ],
        },
      ],
    });
    assert.equal(res.blocked, true);
    assert.equal(res.code, ACTIVE_CROSS_STATION_RESERVATION_CODE);
    assert.equal(res.consumingStation, "HOT_DRINK");
  });

  await t.test("3. Zero reservedQuantity does not block downgrade", () => {
    const res = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "KITCHEN",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-3",
          status: "RESERVED",
          items: [
            {
              inventoryItemId: ITEM_ID,
              consumingStation: "BARISTA",
              reservedQuantity: 0,
            },
            {
              inventoryItemId: OTHER_ITEM_ID,
              consumingStation: "BARISTA",
              reservedQuantity: 5,
            },
          ],
        },
      ],
    });
    assert.equal(res.blocked, false);
  });

  await t.test("4. RELEASED and CONSUMED reservations do not block downgrade", () => {
    const res = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "KITCHEN",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-4a",
          status: "RELEASED",
          items: [{ inventoryItemId: ITEM_ID, consumingStation: "BARISTA", reservedQuantity: 3 }],
        },
        {
          _id: "res-4b",
          status: "CONSUMED",
          items: [{ inventoryItemId: ITEM_ID, consumingStation: "HOT_DRINK", reservedQuantity: 1 }],
        },
      ],
    });
    assert.equal(res.blocked, false);
  });

  await t.test("5. Owner-station hold does not block SHARED -> OWN_STATION downgrade if otherwise safe", () => {
    const res = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "KITCHEN",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-5",
          status: "RESERVED",
          items: [{ inventoryItemId: ITEM_ID, consumingStation: "KITCHEN", reservedQuantity: 4 }],
        },
      ],
    });
    assert.equal(res.blocked, false);
  });

  await t.test("6. Legacy null/missing/unknown consumingStation fails closed and blocks", () => {
    for (const station of [null, undefined, "", "UNKNOWN_STATION"]) {
      const res = evaluateInventoryReservationCompatibility({
        itemId: ITEM_ID,
        nextStockGroup: "KITCHEN",
        nextStockAccess: "OWN_STATION",
        activeReservations: [
          {
            _id: "res-6",
            status: "RESERVED",
            items: [{ inventoryItemId: ITEM_ID, consumingStation: station, reservedQuantity: 1 }],
          },
        ],
      });
      assert.equal(res.blocked, true);
      assert.equal(res.code, ACTIVE_CROSS_STATION_RESERVATION_CODE);
      assert.equal(res.reason, "UNKNOWN_CONSUMING_STATION");
    }
  });

  await t.test("7. Safe SHARED owner reassignment (KITCHEN -> BARISTA) remains allowed with active cross-station holds", () => {
    const res = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "BARISTA",
      nextStockAccess: "SHARED",
      activeReservations: [
        {
          _id: "res-7",
          status: "RESERVED",
          items: [
            { inventoryItemId: ITEM_ID, consumingStation: "KITCHEN", reservedQuantity: 2 },
            { inventoryItemId: ITEM_ID, consumingStation: "HOT_DRINK", reservedQuantity: 1 },
          ],
        },
      ],
    });
    assert.equal(res.blocked, false);
  });

  await t.test("8. Unsafe owner reassignment (OWN_STATION KITCHEN -> BARISTA) is blocked by active KITCHEN hold", () => {
    const res = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "BARISTA",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-8",
          status: "RESERVED",
          items: [{ inventoryItemId: ITEM_ID, consumingStation: "KITCHEN", reservedQuantity: 2 }],
        },
      ],
    });
    assert.equal(res.blocked, true);
    assert.equal(res.code, ACTIVE_CROSS_STATION_RESERVATION_CODE);
    assert.equal(res.consumingStation, "KITCHEN");
  });

  await t.test("9. Recipe guard continues to work alongside reservation guard", () => {
    const recipeRes = evaluateInventoryAccessAndGroupChange({
      currentStockGroup: "KITCHEN",
      nextStockGroup: undefined,
      currentStockAccess: "SHARED",
      nextStockAccess: "OWN_STATION",
      activeRecipes: [{ menuItem: { name: "Latte", station: "BARISTA" } }],
    });
    assert.equal(recipeRes.blocked, true);
    assert.equal(recipeRes.code, STOCK_ACCESS_IN_USE_CODE);

    const groupRes = evaluateInventoryAccessAndGroupChange({
      currentStockGroup: "KITCHEN",
      nextStockGroup: "EXTRA",
      currentStockAccess: "OWN_STATION",
      nextStockAccess: undefined,
      activeRecipes: [{ menuItem: { name: "Soup", station: "KITCHEN" } }],
    });
    assert.equal(groupRes.blocked, true);
    assert.equal(groupRes.code, STOCK_GROUP_IN_USE_CODE);
  });

  await t.test("10. Reservation guard evaluates proposed state, not only previous state", () => {
    // Previously SHARED under KITCHEN; now proposed OWN_STATION under BARISTA:
    // BARISTA hold is allowed, KITCHEN hold is blocked.
    const baristaHoldAllowed = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "BARISTA",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-10a",
          status: "RESERVED",
          items: [{ inventoryItemId: ITEM_ID, consumingStation: "BARISTA", reservedQuantity: 1 }],
        },
      ],
    });
    assert.equal(baristaHoldAllowed.blocked, false);

    const kitchenHoldBlocked = evaluateInventoryReservationCompatibility({
      itemId: ITEM_ID,
      nextStockGroup: "BARISTA",
      nextStockAccess: "OWN_STATION",
      activeReservations: [
        {
          _id: "res-10b",
          status: "RESERVED",
          items: [{ inventoryItemId: ITEM_ID, consumingStation: "KITCHEN", reservedQuantity: 1 }],
        },
      ],
    });
    assert.equal(kitchenHoldBlocked.blocked, true);
  });

  await t.test("11. CAS filter helper and write service enforce reservedStock predicate for concurrency safety", () => {
    const cas = buildInventoryItemCasFilter({
      itemId: ITEM_ID,
      beforeDoc: {
        unit: "liter",
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        reservedStock: 2,
      },
      isStockAccessChanged: true,
    });
    assert.equal(cas._id, ITEM_ID);
    assert.equal(cas.stockAccess, "SHARED");
    assert.equal(cas.reservedStock, 2);

    const casLegacy = buildInventoryItemCasFilter({
      itemId: ITEM_ID,
      beforeDoc: { unit: "liter", stockGroup: "KITCHEN" },
      isStockAccessChanged: true,
    });
    assert.ok(Array.isArray(casLegacy.$and), "Legacy null stockAccess + null reservedStock uses $and without $or collision");

    const writeSvc = fs.readFileSync(
      path.join(process.cwd(), "lib", "inventoryItemWriteService.js"),
      "utf8"
    );
    assert.ok(writeSvc.includes("evaluateInventoryReservationCompatibility"));
    assert.ok(writeSvc.includes("ACTIVE_RESERVATION_HOLD_STATUSES"));
    assert.ok(writeSvc.includes("filter.reservedStock = beforeDoc.reservedStock"));
  });
});
