// tests/wp2i-station-inventory-projection.test.mjs — WP-2I operational projection
//
// DB-free. Proves the station InventoryItem payload is an explicit allowlist:
// no cost, supplier, valuation, root aggregate quantities, CAS token, or
// unknown nested field can leak. Available stock and store balances reuse the
// canonical serializers.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import mongoose from "mongoose";

const {
  serializeStationInventoryItem,
  projectStationStoreBalances,
  STATION_INVENTORY_FIELDS,
  STATION_STORE_BALANCE_FIELDS,
} = await import("../lib/stationProjection.js");
const { INVENTORY_STORE_VALUES } = await import("../lib/inventoryStores.js");

function baseDoc(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    name: "Tomato",
    category: "Vegetables",
    stockGroup: "KITCHEN",
    unit: "kg",
    currentStock: 40,
    reservedStock: 10,
    minimumStock: 15,
    cost: 120,
    supplier: new mongoose.Types.ObjectId(),
    status: "In Stock",
    unitRevision: 7,
    generation: 99,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-02-01T00:00:00Z"),
    stores: {
      MAIN: { onHand: 30, reserved: 5, generation: 4 },
      KITCHEN: { onHand: 10, reserved: 5, generation: 2 },
      BARISTA: { onHand: 0, reserved: 0, generation: 0 },
      JEBENA: { onHand: 0, reserved: 0, generation: 0 },
    },
    ...overrides,
  };
}

describe("WP-2I station InventoryItem projection", () => {
  test("emits exactly the approved operational allowlist", () => {
    const out = serializeStationInventoryItem(baseDoc());
    assert.deepEqual(Object.keys(out).sort(), [...STATION_INVENTORY_FIELDS].sort());
  });

  test("excludes cost, supplier, valuation, root aggregates, CAS and timestamps", () => {
    const out = serializeStationInventoryItem(baseDoc());
    for (const forbidden of [
      "cost",
      "supplier",
      "currentStock",
      "reservedStock",
      "unitRevision",
      "generation",
      "__v",
      "createdAt",
      "updatedAt",
      "price",
      "value",
      "margin",
    ]) {
      assert.equal(forbidden in out, false, `must not expose ${forbidden}`);
    }
  });

  test("does not return the raw document (no prototype/payload identity)", () => {
    const doc = baseDoc();
    const out = serializeStationInventoryItem(doc);
    assert.notEqual(out, doc);
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.equal(Object.keys(out).includes("_doc"), false);
  });

  test("available stock uses canonical currentStock - reservedStock", () => {
    const out = serializeStationInventoryItem(baseDoc());
    assert.equal(out.availableStock, 30);
  });

  test("available stock is never negative", () => {
    const out = serializeStationInventoryItem(
      baseDoc({ currentStock: 5, reservedStock: 9 })
    );
    assert.equal(out.availableStock, 0);
    assert.equal(out.status, "Out Of Stock");
  });

  test("status is derived from available stock, not the persisted field", () => {
    const stale = serializeStationInventoryItem(
      baseDoc({ currentStock: 20, reservedStock: 0, minimumStock: 10, status: "Out Of Stock" })
    );
    assert.equal(stale.status, "In Stock");

    const low = serializeStationInventoryItem(
      baseDoc({ currentStock: 12, reservedStock: 0, minimumStock: 15 })
    );
    assert.equal(low.status, "Low Stock");

    const out = serializeStationInventoryItem(
      baseDoc({ currentStock: 10, reservedStock: 10, minimumStock: 0 })
    );
    assert.equal(out.status, "Out Of Stock");
  });

  test("store balances expose only onHand/reserved/available for the four canonical stores", () => {
    const out = serializeStationInventoryItem(baseDoc());
    assert.deepEqual(
      Object.keys(out.stores).sort(),
      [...INVENTORY_STORE_VALUES].sort()
    );
    for (const store of INVENTORY_STORE_VALUES) {
      assert.deepEqual(
        Object.keys(out.stores[store]).sort(),
        [...STATION_STORE_BALANCE_FIELDS].sort()
      );
      assert.equal("generation" in out.stores[store], false);
    }
    assert.deepEqual(out.stores.MAIN, {
      onHand: 30,
      reserved: 5,
      available: 25,
    });
    assert.deepEqual(out.stores.KITCHEN, {
      onHand: 10,
      reserved: 5,
      available: 5,
    });
  });

  test("there is no EXTRA store", () => {
    const out = serializeStationInventoryItem(baseDoc());
    assert.equal("EXTRA" in out.stores, false);
  });

  test("legacy stores:null stays null and is not fabricated", () => {
    const out = serializeStationInventoryItem(baseDoc({ stores: null }));
    assert.equal(out.stores, null);
  });

  test("partial/malformed store entries degrade to null per store", () => {
    const stores = projectStationStoreBalances({
      MAIN: { onHand: "12", reserved: 2, available: "10", generation: 9 },
      KITCHEN: null,
      BARISTA: undefined,
      JEBENA: { onHand: 0, reserved: 0, available: 0 },
    });
    assert.deepEqual(stores.MAIN, { onHand: 12, reserved: 2, available: 10 });
    assert.equal(stores.KITCHEN, null);
    assert.equal(stores.BARISTA, null);
    assert.deepEqual(stores.JEBENA, { onHand: 0, reserved: 0, available: 0 });
  });

  test("null / unknown stockGroup is preserved, never inferred", () => {
    assert.equal(
      serializeStationInventoryItem(baseDoc({ stockGroup: null })).stockGroup,
      null
    );
    assert.equal(
      serializeStationInventoryItem(baseDoc({ stockGroup: undefined })).stockGroup,
      null
    );
  });

  test("EXTRA stockGroup is never reclassified by the projection", () => {
    const out = serializeStationInventoryItem(baseDoc({ stockGroup: "EXTRA" }));
    assert.equal(out.stockGroup, "EXTRA");
  });

  test("stable legacy item (no stores, missing optional numbers) serializes safely", () => {
    const out = serializeStationInventoryItem({
      _id: new mongoose.Types.ObjectId(),
      name: "Legacy Spice",
      category: "Spices",
      unit: "g",
    });
    assert.equal(out.availableStock, 0);
    assert.equal(out.minimumStock, 0);
    assert.equal(out.stockGroup, null);
    assert.equal(out.stores, null);
    assert.equal(out.status, "Out Of Stock");
  });
});
