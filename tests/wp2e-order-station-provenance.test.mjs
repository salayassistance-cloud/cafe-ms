// WP-2E — order station provenance + physical store sourcing integrity (DB-FREE).
// No MongoDB, no environment file, no network.

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";
import { addPolicyVersionSupport } from "./helpers/policy-version-fakes.mjs";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  STATIONS,
  STATION_VALUES,
  normalizeStation,
  isKnownStation,
  stationFromOrderLineType,
  resolveMenuItemStation,
  resolveOrderLineStation,
} = await import("../lib/menuStation.js");

const { calculateRawRequirements } = await import("../lib/inventoryReservationService.js");
const { preferredStoreForStation, normalizeAndMergeRequirements } = await import(
  "../lib/inventoryReservationRules.js"
);

const { createOrder, editOrderItems } = await import("../lib/orderService.js");

const ORDER_ID = "507f1f77bcf86cd799439011";
const MENU_ID = "507f1f77bcf86cd799439012";
const INVENTORY_ID = "507f1f77bcf86cd799439013";

function chain(docs) {
  const q = { select() { return q; }, session() { return q; }, lean: async () => docs };
  return q;
}

function fakeConn(recipes) {
  return {
    models: {
      Recipe: { find: () => ({ lean: async () => recipes }) },
      MenuItem: { find: () => chain([]) },
      InventoryItem: { find: () => chain([]) },
    },
  };
}

function recipe(ingredients, overrides = {}) {
  return { menuItemId: MENU_ID, ingredients, isActive: true, ...overrides };
}

function trackedOrder(line, rest = {}) {
  return {
    _id: ORDER_ID,
    items: [{ itemId: MENU_ID, name: "Dish", quantity: 1, inventoryPolicySnapshot: "TRACKED", ...line }],
    inventoryRecipeSnapshot: {
      capturedAt: new Date(),
      recipes: [{ menuItemId: MENU_ID, recipeId: null, ingredients: [{ inventoryItemId: INVENTORY_ID, quantity: 1, unit: "g" }] }],
    },
    ...rest,
  };
}

// ---------- canonical station resolution (pure) ----------

describe("WP-2E canonical station snapshot resolution", () => {
  test("resolveOrderLineStation uses authoritative catalog fields, not client input", () => {
    assert.equal(resolveOrderLineStation({ targetStation: "BARISTA", station: "KITCHEN", categoryType: "FOOD", station_client: "HOT_DRINK" }), "BARISTA");
    assert.equal(resolveOrderLineStation({ station: "HOT_DRINK" }), "HOT_DRINK");
    assert.equal(resolveOrderLineStation({ targetStation: "KITCHEN" }), "KITCHEN");
    assert.equal(resolveOrderLineStation({ categoryType: "DRINK" }), "BARISTA");
    assert.equal(resolveOrderLineStation({ categoryType: "HOT_DRINK" }), "HOT_DRINK");
    assert.equal(resolveOrderLineStation({}), "KITCHEN");
  });

  test("resolveOrderLineStation output is always a canonical station", () => {
    for (const s of STATION_VALUES) {
      assert.equal(resolveOrderLineStation({ station: s }), s);
    }
  });

  test("normalizeStation rejects unknown/empty/non-string", () => {
    assert.equal(normalizeStation("KITCHEN"), "KITCHEN");
    assert.equal(normalizeStation("kitchen"), "KITCHEN");
    assert.equal(normalizeStation(""), null);
    assert.equal(normalizeStation("MAIN"), null);
    assert.equal(normalizeStation("FOO"), null);
    assert.equal(normalizeStation(123), null);
    assert.equal(normalizeStation(null), null);
  });

  test("supported legacy type->station mapping", () => {
    assert.equal(stationFromOrderLineType("FOOD"), "KITCHEN");
    assert.equal(stationFromOrderLineType("DRINK"), "BARISTA");
    assert.equal(stationFromOrderLineType("HOT_DRINK"), "HOT_DRINK");
    assert.equal(stationFromOrderLineType("food"), "KITCHEN");
    assert.equal(stationFromOrderLineType("FOO"), null);
    assert.equal(stationFromOrderLineType(""), null);
    assert.equal(stationFromOrderLineType(undefined), null);
  });

  test("isKnownStation distinguishes known from invalid", () => {
    assert.equal(isKnownStation("KITCHEN"), true);
    assert.equal(isKnownStation("BARISTA"), true);
    assert.equal(isKnownStation("HOT_DRINK"), true);
    assert.equal(isKnownStation("MAIN"), true);
    assert.equal(isKnownStation("FOO"), false);
    assert.equal(isKnownStation(""), false);
    assert.equal(isKnownStation(null), false);
  });

  test("resolveMenuItemStation precedence unchanged", () => {
    assert.equal(resolveMenuItemStation({ targetStation: "BARISTA", station: "KITCHEN" }), "BARISTA");
    assert.equal(resolveMenuItemStation({ station: "KITCHEN", categoryType: "DRINK" }), "KITCHEN");
  });
});

// ---------- reservation station extraction ----------

describe("WP-2E reservation station extraction", () => {
  test("extraction consumes persisted line-level station provenance", async () => {
    const conn = fakeConn([]);
    const raw = await calculateRawRequirements(conn, trackedOrder({ station: "BARISTA" }));
    assert.equal(raw.requirements.length, 1);
    assert.equal(raw.requirements[0].station, "BARISTA");
    assert.equal(raw.unresolved.length, 0);
  });

  test("line-level station precedence is deterministic", async () => {
    const conn = fakeConn([]);
    const order = trackedOrder({ station: "BARISTA" }, { station: "KITCHEN" });
    const raw = await calculateRawRequirements(conn, order);
    // explicit line station wins over order-level
    assert.equal(raw.requirements[0].station, "BARISTA");
  });

  test("supported legacy type->station mapping for lines without explicit station", async () => {
    const conn = fakeConn([]);
    for (const [type, station] of [["FOOD", "KITCHEN"], ["DRINK", "BARISTA"], ["HOT_DRINK", "HOT_DRINK"]]) {
      const order = {
        _id: ORDER_ID,
        items: [{ itemId: MENU_ID, name: "Dish", quantity: 1, type, inventoryPolicySnapshot: "TRACKED" }],
        inventoryRecipeSnapshot: { capturedAt: new Date(), recipes: [{ menuItemId: MENU_ID, recipeId: null, ingredients: [{ inventoryItemId: INVENTORY_ID, quantity: 1, unit: "g" }] }] },
      };
      const raw = await calculateRawRequirements(conn, order);
      assert.equal(raw.requirements[0]?.station, station, `${type}->${station}`);
      assert.equal(raw.unresolved.length, 0);
    }
  });

  test("mixed-station orders produce correct per-line station mapping", async () => {
    const conn = fakeConn([]);
    const menuA = "507f1f77bcf86cd7994390a1";
    const menuB = "507f1f77bcf86cd7994390a2";
    const invA = "507f1f77bcf86cd7994390b1";
    const invB = "507f1f77bcf86cd7994390b2";
    const order = {
      _id: ORDER_ID,
      items: [
        { itemId: menuA, quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: menuB, quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: { capturedAt: new Date(), recipes: [
        { menuItemId: menuA, recipeId: null, ingredients: [{ inventoryItemId: invA, quantity: 1, unit: "g" }] },
        { menuItemId: menuB, recipeId: null, ingredients: [{ inventoryItemId: invB, quantity: 1, unit: "g" }] },
      ] },
    };
    const raw = await calculateRawRequirements(conn, order);
    const a = raw.requirements.find((r) => r.inventoryItemId === invA);
    const b = raw.requirements.find((r) => r.inventoryItemId === invB);
    assert.equal(a.station, "KITCHEN");
    assert.equal(b.station, "BARISTA");
  });

  test("multi-station provenance stays station-scoped instead of collapsing", async () => {
    const conn = fakeConn([]);
    const order = {
      _id: ORDER_ID,
      items: [
        { itemId: "507f1f77bcf86cd7994390a1", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: "507f1f77bcf86cd7994390a2", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: { capturedAt: new Date(), recipes: [
        { menuItemId: "507f1f77bcf86cd7994390a1", recipeId: null, ingredients: [{ inventoryItemId: INVENTORY_ID, quantity: 1, unit: "g" }] },
        { menuItemId: "507f1f77bcf86cd7994390a2", recipeId: null, ingredients: [{ inventoryItemId: INVENTORY_ID, quantity: 1, unit: "g" }] },
      ] },
    };
    const raw = await calculateRawRequirements(conn, order);
    // Policy A: each station keeps its own bounded requirement. The two rows are
    // never silently merged into one station, and provenance is never dropped.
    const rows = raw.requirements.filter((r) => r.inventoryItemId === INVENTORY_ID);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.station).sort(), ["BARISTA", "KITCHEN"]);
    assert.equal(rows.every((r) => r.station != null), true);
  });

  test("invalid provenance fails closed", async () => {
    const conn = fakeConn([]);
    const raw = await calculateRawRequirements(conn, trackedOrder({ station: "NOT_A_STATION" }));
    assert.ok(raw.unresolved.length > 0);
    assert.equal(raw.requirements.some((r) => r.station == null), false);
  });

  test("missing station data does not silently source MAIN for tracked requirements", async () => {
    const conn = fakeConn([]);
    const order = {
      _id: ORDER_ID,
      items: [{ itemId: MENU_ID, quantity: 1, inventoryPolicySnapshot: "TRACKED" }], // no station, no type
      inventoryRecipeSnapshot: { capturedAt: new Date(), recipes: [{ menuItemId: MENU_ID, recipeId: null, ingredients: [{ inventoryItemId: INVENTORY_ID, quantity: 1, unit: "g" }] }] },
    };
    const raw = await calculateRawRequirements(conn, order);
    assert.ok(raw.unresolved.some((w) => /No station provenance/.test(w) || /station provenance/.test(w) || /station/.test(w)));
    assert.equal(raw.requirements.some((r) => !r.station), false);
  });
});

// ---------- physical store sourcing ----------

describe("WP-2E physical store sourcing preserves canonical preferred-store mappings", () => {
  test("KITCHEN->KITCHEN, BARISTA->BARISTA, HOT_DRINK->JEBENA", () => {
    assert.equal(preferredStoreForStation("KITCHEN"), "KITCHEN");
    assert.equal(preferredStoreForStation("BARISTA"), "BARISTA");
    assert.equal(preferredStoreForStation("HOT_DRINK"), "JEBENA");
  });

  test("normalizeAndMergeRequirements preserves station for correct physical store", () => {
    const res = normalizeAndMergeRequirements([{ inventoryItemId: INVENTORY_ID, unit: "g", requiredQuantity: 1, station: "HOT_DRINK" }]);
    assert.equal(res.items[0].station, "HOT_DRINK");
    assert.equal(preferredStoreForStation(res.items[0].station), "JEBENA");
  });
});

// ---------- order creation snapshot ----------

const TRACKED_ID = "507f1f77bcf86cd7994390d1";
const STAFF_ID = "507f1f77bcf86cd7994390d8";

function menuItem(id, station, categoryType = "FOOD") {
  return {
    _id: id,
    name: { en: `Item ${id.slice(-2)}` },
    price: 10,
    categoryType,
    station,
    targetStation: station,
    inventoryPolicy: "UNTRACKED",
    isAvailable: true,
    inStock: true,
  };
}

function makeCreateConn(menuItems) {
  const saved = [];
  const conn = {
    models: {
      Order: class {
        constructor(data) { Object.assign(this, data); this._id = new mongoose.Types.ObjectId(); }
        async save() { saved.push(this); return this; }
      },
      MenuItem: { find: (filter) => { const ids = (filter?._id?.$in || []).map(String); return chain(menuItems.filter((m) => ids.includes(String(m._id)))); } },
      Recipe: { find: () => chain([]) },
      InventoryItem: { find: () => chain([]) },
      InventoryReservation: { findOne: () => chain(null), findOneAndUpdate: async () => null, create: async (d) => d },
      OrderCounter: { findOneAndUpdate: async () => ({ seq: saved.length + 1 }) },
    },
  };
  addPolicyVersionSupport(conn);
  return { conn, saved };
}

async function createWith(station, categoryType = "FOOD") {
  const { conn, saved } = makeCreateConn([menuItem(TRACKED_ID, station, categoryType)]);
  await createOrder(conn, { tableNumber: 1, items: [{ itemId: TRACKED_ID, name: "client", price: 1, quantity: 1, type: "FOOD" }] });
  return saved[0].items[0];
}

describe("WP-2E order creation snapshots authoritative station", () => {
  test("new KITCHEN orders persist KITCHEN station", async () => {
    const line = await createWith("KITCHEN", "FOOD");
    assert.equal(line.station, "KITCHEN");
  });

  test("new BARISTA orders persist BARISTA station", async () => {
    const line = await createWith("BARISTA", "DRINK");
    assert.equal(line.station, "BARISTA");
  });

  test("new HOT_DRINK orders persist HOT_DRINK station", async () => {
    const line = await createWith("HOT_DRINK", "HOT_DRINK");
    assert.equal(line.station, "HOT_DRINK");
  });

  test("client-supplied station overrides are ignored in favor of catalog resolution", async () => {
    const { conn, saved } = makeCreateConn([menuItem(TRACKED_ID, "KITCHEN", "FOOD")]);
    await createOrder(conn, {
      tableNumber: 1,
      items: [{ itemId: TRACKED_ID, name: "client", price: 1, quantity: 1, type: "FOOD", station: "BARISTA", targetStation: "HOT_DRINK" }],
    });
    assert.equal(saved[0].items[0].station, "KITCHEN");
  });
});

// ---------- order editing ----------

function makeEditConn(menuItems) {
  const existing = {
    _id: new mongoose.Types.ObjectId(),
    status: "PENDING",
    waiterId: new mongoose.Types.ObjectId(STAFF_ID),
    items: [{ lineId: new mongoose.Types.ObjectId(), name: "Legacy", price: 5, quantity: 1, type: "FOOD", itemId: new mongoose.Types.ObjectId(TRACKED_ID), components: [], cancelled: false, station: "KITCHEN" }],
    totalAmount: 5,
    inventoryRecipeSnapshot: null,
  };
  const writes = [];
  const conn = {
    models: {
      Order: {
        findOne: () => chain(existing),
        findOneAndUpdate(filter, update) { writes.push({ filter, update }); return { ...existing, ...(update?.$set || {}) }; },
      },
      MenuItem: { find: (filter) => { const ids = (filter?._id?.$in || []).map(String); return chain(menuItems.filter((m) => ids.includes(String(m._id)))); } },
      Recipe: { find: () => chain([]) },
      ExtraItem: { find: () => chain([]), findOne: () => chain(null) },
      InventoryItem: { find: () => chain([]) },
      InventoryReservation: { findOne: () => chain(null), findOneAndUpdate: async () => ({ lean: async () => ({}) }), create: async (d) => d },
    },
  };
  addPolicyVersionSupport(conn);
  return { conn, writes, existing };
}

describe("WP-2E order editing provenance", () => {
  test("added lines snapshot authoritative station", async () => {
    const menu = [menuItem(TRACKED_ID, "BARISTA", "DRINK")];
    menu[0].inventoryPolicy = "UNTRACKED";
    const { conn, writes } = makeEditConn(menu);
    await editOrderItems(conn, "507f1f77bcf86cd7994390f9", [{ op: "add", menuItemId: TRACKED_ID, quantity: 1 }], { staffRole: "MANAGER", staffId: STAFF_ID });
    const added = writes[0].update.$set.items.find((it) => it.station === "BARISTA");
    assert.ok(added, "added line carries authoritative station");
  });

  test("unrelated edits preserve existing station snapshots", async () => {
    const { conn, writes, existing } = makeEditConn([]);
    const lineId = String(existing.items[0].lineId);
    await editOrderItems(conn, String(existing._id), [{ op: "setQty", lineId, quantity: 3 }], { staffRole: "MANAGER", staffId: STAFF_ID });
    const item = writes[0].update.$set.items[0];
    assert.equal(item.station, "KITCHEN", "existing station preserved verbatim");
    assert.equal(item.quantity, 3);
  });
});
