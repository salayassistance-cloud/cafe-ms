import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { register } from "node:module";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  normalizeAndMergeRequirements,
  planReconciliation,
  mintAllocationId,
  makeReservationRequirementKey,
  solveMultiStationStoreAllocation,
  buildPolicyACandidateStores,
} = await import("../lib/inventoryReservationRules.js");
const {
  calculateRawRequirements,
  validateRequirements,
  ensureOrderInventoryReservation,
  reconcileOrderInventory,
  consumeOrderInventory,
  releaseOrderInventory,
} = await import("../lib/inventoryReservationService.js");
const { prepareInventoryDeduction } = await import("../lib/inventoryDeductionService.js");
const { buildSaleDeductionIdempotencyKey } = await import("../lib/menuStation.js");

const OID_ORDER = "675000000000000000000001";
const OID_MILK = "67500000000000000000000a";
const OID_MENU_K = "6750000000000000000000b1";
const OID_MENU_B = "6750000000000000000000b2";
const OID_MENU_J = "6750000000000000000000b3";

function makeSession() {
  return {
    startTransaction() {},
    async commitTransaction() {},
    async abortTransaction() {},
    async endSession() {},
  };
}

function makeMockConn({ items = [], reservation = null } = {}) {
  const itemMap = new Map(items.map((it) => [String(it._id), JSON.parse(JSON.stringify(it))]));
  let reservationDoc = reservation ? JSON.parse(JSON.stringify(reservation)) : null;
  const createdMovements = [];

  const InventoryItemModel = {
    find: (q) => {
      const ids = (q?._id?.$in || []).map(String);
      const found = ids.map((id) => itemMap.get(id)).filter(Boolean);
      return {
        select: () => ({
          lean: async () => found,
          session: () => ({ lean: async () => found }),
        }),
        session: () => ({ lean: async () => found }),
      };
    },
    findById: (id) => ({
      session: async () => itemMap.get(String(id)) || null,
    }),
    updateOne: async (filter, update) => {
      const doc = itemMap.get(String(filter._id));
      if (!doc) return { modifiedCount: 0 };
      if (update?.$inc) {
        for (const [pathKey, delta] of Object.entries(update.$inc)) {
          const parts = pathKey.split(".");
          if (parts.length === 1) {
            doc[parts[0]] = Math.round(((Number(doc[parts[0]]) || 0) + delta) * 1000) / 1000;
          } else if (parts.length === 3 && doc[parts[0]]?.[parts[1]]) {
            doc[parts[0]][parts[1]][parts[2]] =
              Math.round(((Number(doc[parts[0]][parts[1]][parts[2]]) || 0) + delta) * 1000) / 1000;
          }
        }
      }
      return { modifiedCount: 1 };
    },
  };

  const InventoryReservationModel = {
    findOne: () => ({
      lean: async () => (reservationDoc ? JSON.parse(JSON.stringify(reservationDoc)) : null),
      session: () => ({
        lean: async () => (reservationDoc ? JSON.parse(JSON.stringify(reservationDoc)) : null),
      }),
    }),
    create: async (arr) => {
      reservationDoc = JSON.parse(JSON.stringify(arr[0]));
      reservationDoc._id = reservationDoc._id || new mongoose.Types.ObjectId();
      return [reservationDoc];
    },
    findOneAndUpdate: (filter, update) => {
      let result = null;
      if (reservationDoc) {
        const revOk =
          filter.reservationRevision === undefined ||
          reservationDoc.reservationRevision === filter.reservationRevision;
        const statusOk =
          !filter.status?.$in || filter.status.$in.includes(reservationDoc.status);
        if (revOk && statusOk) {
          if (update?.$set) Object.assign(reservationDoc, JSON.parse(JSON.stringify(update.$set)));
          if (update?.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
              reservationDoc[k] = (Number(reservationDoc[k]) || 0) + v;
            }
          }
          if (update?.$push?.operations?.$each) {
            reservationDoc.operations = [
              ...(reservationDoc.operations || []),
              ...update.$push.operations.$each,
            ];
          }
          result = JSON.parse(JSON.stringify(reservationDoc));
        }
      }
      return {
        lean: async () => result,
      };
    },
  };

  const StockMovementModel = {
    exists: async () => null,
    create: async (docs) => {
      const m = { _id: new mongoose.Types.ObjectId(), ...docs[0] };
      createdMovements.push(m);
      return [m];
    },
  };

  return {
    models: {
      InventoryItem: InventoryItemModel,
      InventoryReservation: InventoryReservationModel,
      StockMovement: StockMovementModel,
    },
    model(name) {
      return this.models[name];
    },
    startSession: async () => makeSession(),
    getItem: (id) => itemMap.get(String(id)),
    getReservation: () => reservationDoc,
    createdMovements,
  };
}

test("WP-SHARED-STOCK-5 Phase 3: Requirement Identity & Eligibility", async (t) => {
  await t.test("1-5. Merges same item+unit+station, separates different stations, rejects incompatible units, keeps null distinct, rejects invalid station", () => {
    const merged = normalizeAndMergeRequirements([
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.3, station: "KITCHEN" },
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.2, station: "KITCHEN" },
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.4, station: "BARISTA" },
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.1, station: null },
    ]);
    assert.equal(merged.conflicts.length, 0);
    assert.equal(merged.items.length, 3);
    const byStation = new Map(merged.items.map((it) => [it.station || "NONE", it.requiredQuantity]));
    assert.equal(byStation.get("KITCHEN"), 0.5);
    assert.equal(byStation.get("BARISTA"), 0.4);
    assert.equal(byStation.get("NONE"), 0.1);

    // Incompatible units fail closed
    const badUnits = normalizeAndMergeRequirements([
      { inventoryItemId: OID_MILK, unit: "g", requiredQuantity: 100, station: "KITCHEN" },
      { inventoryItemId: OID_MILK, unit: "ml", requiredQuantity: 100, station: "BARISTA" },
    ]);
    assert.ok(badUnits.conflicts.length > 0);
    assert.ok(badUnits.unresolved.length > 0);

    // Invalid station fails closed
    const badStation = normalizeAndMergeRequirements([
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.5, station: "BOGUS" },
    ]);
    assert.ok(badStation.conflicts.length > 0);
  });

  await t.test("6-8. Enforces OWN_STATION vs SHARED and rejects EXTRA/null/UNASSIGNED/unknown stockGroup at reservation boundary", async () => {
    for (const badDoc of [
      { _id: OID_MILK, name: "X", unit: "l", stockGroup: "EXTRA", stockAccess: "SHARED", currentStock: 10, reservedStock: 0 },
      { _id: OID_MILK, name: "X", unit: "l", stockGroup: null, stockAccess: "SHARED", currentStock: 10, reservedStock: 0 },
      { _id: OID_MILK, name: "X", unit: "l", stockGroup: "UNASSIGNED", stockAccess: "SHARED", currentStock: 10, reservedStock: 0 },
      { _id: OID_MILK, name: "X", unit: "l", stockGroup: "KITCHEN", stockAccess: "OWN_STATION", currentStock: 10, reservedStock: 0 },
    ]) {
      const conn = makeMockConn({ items: [badDoc] });
      const res = await validateRequirements(conn, [
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 1, station: "BARISTA" },
      ]);
      assert.ok(res.unresolved.length > 0, `Must reject ${badDoc.stockGroup}/${badDoc.stockAccess} for BARISTA`);
      assert.equal(res.items.length, 0);
    }

    const sharedDoc = {
      _id: OID_MILK,
      name: "Milk",
      unit: "l",
      stockGroup: "KITCHEN",
      stockAccess: "SHARED",
      currentStock: 10,
      reservedStock: 0,
    };
    const conn = makeMockConn({ items: [sharedDoc] });
    const okRes = await validateRequirements(conn, [
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.4, station: "KITCHEN" },
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.3, station: "BARISTA" },
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.2, station: "HOT_DRINK" },
    ]);
    assert.equal(okRes.unresolved.length, 0);
    assert.equal(okRes.items.length, 3);
  });
});

test("WP-SHARED-STOCK-5 Phase 3: Cumulative Store Allocation (Policy A)", async (t) => {
  await t.test("All-or-nothing: 1.0 L MAIN / 0.6 L KITCHEN + 0.6 L BARISTA leaves zero partial holds", () => {
    const snapshots = {
      [OID_MILK]: {
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        stores: {
          MAIN: { onHand: 1.0, reserved: 0 },
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const reqs = [
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "KITCHEN" },
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "BARISTA" },
    ];
    const planA = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: reqs,
      inventorySnapshots: snapshots,
    });
    // Deterministic even if input order is reversed
    const planB = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: [...reqs].reverse(),
      inventorySnapshots: snapshots,
    });

    assert.equal(planA.status, "INSUFFICIENT_STOCK");
    assert.deepEqual(planA.items, planB.items);
    assert.equal(planA.mutations.length, 0, "All-or-nothing: zero RESERVE mutations on insufficient multi-station item");
    assert.equal(planA.items[0].reservedQuantity, 0);
    assert.equal(planA.items[0].shortageQuantity, 0.6);
    assert.equal(planA.items[1].reservedQuantity, 0);
    assert.equal(planA.items[1].shortageQuantity, 0.6);
  });

  await t.test("Current holds credited once; failed all-or-nothing addition preserves existing hold without partial new holds", () => {
    const snapshots = {
      [OID_MILK]: {
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        stores: {
          MAIN: { onHand: 1.0, reserved: 0.6 }, // 0.4 free + 0.6 held by this order's BARISTA
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: OID_MILK,
        allocationId: mintAllocationId(OID_ORDER, OID_MILK, 1, "BARISTA"),
        version: 1,
        storeId: "MAIN",
        consumingStation: "BARISTA",
        unit: "l",
        requiredQuantity: 0.6,
        reservedQuantity: 0.6,
        shortageQuantity: 0,
      },
    ];
    const plan = planReconciliation({
      orderId: OID_ORDER,
      currentItems,
      newRequirements: [
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "BARISTA" },
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "KITCHEN" },
      ],
      inventorySnapshots: snapshots,
    });
    // BARISTA's existing 0.6 hold is preserved untouched; KITCHEN gets 0; zero mutations emitted
    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.equal(plan.mutations.length, 0);
    assert.equal(plan.items[0].reservedQuantity, 0.6);
    assert.equal(plan.items[1].reservedQuantity, 0);
    assert.equal(plan.items[1].shortageQuantity, 0.6);
  });

  await t.test("Legacy stores:null enforces all-or-nothing across stations", () => {
    const snapshots = {
      [OID_MILK]: {
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        stores: null,
        currentStock: 1.0,
        reservedStock: 0,
      },
    };
    const plan = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "BARISTA" },
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "KITCHEN" },
      ],
      inventorySnapshots: snapshots,
    });
    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.equal(plan.mutations.length, 0);
    assert.equal(plan.items[0].reservedQuantity, 0);
    assert.equal(plan.items[1].reservedQuantity, 0);

    // When sufficient, legacy stores:null allocates both stations
    const okPlan = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.4, station: "BARISTA" },
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "KITCHEN" },
      ],
      inventorySnapshots: snapshots,
    });
    assert.equal(okPlan.status, "RESERVED");
    assert.equal(okPlan.items[0].reservedQuantity, 0.4);
    assert.equal(okPlan.items[1].reservedQuantity, 0.6);
  });

  await t.test("Unit-safe direct planReconciliation fails closed when old hold unit differs from required unit", () => {
    const snapshots = {
      [OID_MILK]: {
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        stores: {
          MAIN: { onHand: 10, reserved: 2 },
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: OID_MILK,
        allocationId: mintAllocationId(OID_ORDER, OID_MILK, 1, "KITCHEN"),
        version: 1,
        storeId: "MAIN",
        consumingStation: "KITCHEN",
        unit: "kg",
        requiredQuantity: 2,
        reservedQuantity: 2,
        shortageQuantity: 0,
      },
    ];
    const plan = planReconciliation({
      orderId: OID_ORDER,
      currentItems,
      newRequirements: [
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 1, station: "KITCHEN" },
      ],
      inventorySnapshots: snapshots,
    });
    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.equal(plan.unresolved, true);
    assert.equal(plan.mutations.length, 0);
    assert.ok(plan.conflicts.some((c) => c.includes("Unit mismatch")));

    // makeReservationRequirementKey includes unit when provided and keeps null station distinct
    assert.equal(
      makeReservationRequirementKey(OID_MILK, "KITCHEN", "l"),
      `${OID_MILK}::l::KITCHEN`
    );
    assert.equal(
      makeReservationRequirementKey(OID_MILK, null, "l"),
      `${OID_MILK}::l::NONE`
    );
  });

  await t.test("WP-5D Concrete Counterexample: bounded search finds feasible non-splitting assignment missed by greedy", () => {
    const snapshots = {
      [OID_MILK]: {
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        stores: {
          MAIN: { onHand: 0.8, reserved: 0 },
          KITCHEN: { onHand: 0.6, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const reqs = [
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "BARISTA" },
      { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.8, station: "KITCHEN" },
    ];
    const planA = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: reqs,
      inventorySnapshots: snapshots,
    });
    const planB = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: [...reqs].reverse(),
      inventorySnapshots: snapshots,
    });

    assert.equal(planA.status, "RESERVED");
    assert.deepEqual(planA.items, planB.items);
    const byStation = new Map(planA.items.map((it) => [it.consumingStation, it]));
    assert.equal(byStation.get("BARISTA").storeId, "KITCHEN");
    assert.equal(byStation.get("BARISTA").reservedQuantity, 0.6);
    assert.equal(byStation.get("KITCHEN").storeId, "MAIN");
    assert.equal(byStation.get("KITCHEN").reservedQuantity, 0.8);
  });

  await t.test("WP-5D Three-station bounded search & Store fragmentation refusal", () => {
    const snapshots = {
      [OID_MILK]: {
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        stores: {
          MAIN: { onHand: 0.8, reserved: 0 },
          KITCHEN: { onHand: 0.6, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0.5, reserved: 0 },
        },
      },
    };
    const plan = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "BARISTA" },
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.8, station: "KITCHEN" },
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.5, station: "HOT_DRINK" },
      ],
      inventorySnapshots: snapshots,
    });
    assert.equal(plan.status, "RESERVED");
    const byStation = new Map(plan.items.map((it) => [it.consumingStation, it]));
    assert.equal(byStation.get("BARISTA").storeId, "KITCHEN");
    assert.equal(byStation.get("KITCHEN").storeId, "MAIN");
    assert.equal(byStation.get("HOT_DRINK").storeId, "JEBENA");

    // Aggregate stock 1.5 >= 1.2, but no single store has >= 0.6 -> fails closed without splitting
    const fragmented = planReconciliation({
      orderId: OID_ORDER,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "BARISTA" },
        { inventoryItemId: OID_MILK, unit: "l", requiredQuantity: 0.6, station: "KITCHEN" },
      ],
      inventorySnapshots: {
        [OID_MILK]: {
          stockGroup: "KITCHEN",
          stockAccess: "SHARED",
          stores: {
            MAIN: { onHand: 0.5, reserved: 0 },
            KITCHEN: { onHand: 0.5, reserved: 0 },
            BARISTA: { onHand: 0.5, reserved: 0 },
            JEBENA: { onHand: 0, reserved: 0 },
          },
        },
      },
    });
    assert.equal(fragmented.status, "INSUFFICIENT_STOCK");
    assert.equal(fragmented.mutations.length, 0);
  });

  await t.test("WP-5D Mixed Order: Item A sufficient reserves while Item B insufficient multi-station emits zero mutations", async () => {
    const OID_SUGAR = "67500000000000000000000b";
    const sugar = {
      _id: OID_SUGAR,
      name: "Sugar",
      stockGroup: "KITCHEN",
      stockAccess: "OWN_STATION",
      unit: "kg",
      currentStock: 10,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };
    const milk = {
      _id: OID_MILK,
      name: "Milk",
      stockGroup: "KITCHEN",
      stockAccess: "SHARED",
      unit: "l",
      currentStock: 1.0,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 1.0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const order = {
      _id: OID_ORDER,
      items: [
        { itemId: OID_MENU_K, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: OID_MENU_B, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          {
            menuItemId: OID_MENU_K,
            ingredients: [
              { inventoryItemId: OID_SUGAR, unit: "kg", quantity: 2 },
              { inventoryItemId: OID_MILK, unit: "l", quantity: 0.6 },
            ],
          },
          {
            menuItemId: OID_MENU_B,
            ingredients: [{ inventoryItemId: OID_MILK, unit: "l", quantity: 0.6 }],
          },
        ],
      },
    };

    const conn = makeMockConn({ items: [sugar, milk] });
    const res = await ensureOrderInventoryReservation(conn, order);
    assert.equal(res.status, "INSUFFICIENT_STOCK");
    // Item A (Sugar) reserved 2 kg; Item B (Milk) reserved 0 across both stations
    assert.equal(conn.getItem(OID_SUGAR).reservedStock, 2);
    assert.equal(conn.getItem(OID_MILK).reservedStock, 0);
    const milkRows = res.items.filter((it) => String(it.inventoryItemId) === OID_MILK);
    assert.equal(milkRows.length, 2);
    assert.equal(milkRows.every((r) => r.reservedQuantity === 0 && r.shortageQuantity === 0.6), true);

    // Direct solver unit checks: currentHoldStore rank 0 & deterministic tie-break
    const cands = buildPolicyACandidateStores("KITCHEN", "BARISTA");
    assert.equal(cands[0].storeId, "BARISTA");
    assert.equal(cands[0].rank, 0);
    assert.equal(cands[1].storeId, "KITCHEN");
    assert.equal(cands[1].rank, 1);

    const tie = solveMultiStationStoreAllocation({
      requirements: [
        { station: "BARISTA", requiredQuantity: 1 },
        { station: "KITCHEN", requiredQuantity: 1 },
      ],
      storeAvailability: { MAIN: 2, KITCHEN: 0, BARISTA: 0, JEBENA: 0 },
    });
    assert.equal(tie.feasible, true);
    assert.deepEqual(tie.assignedStores, ["MAIN", "MAIN"]);
  });
});

test("WP-SHARED-STOCK-5 Phase 3: End-to-End Multi-Station Lifecycle & ExtraItem Preservation", async (t) => {
  await t.test("Reserve, Reconcile, Consume (station-scoped movements), and Release", async () => {
    const milk = {
      _id: OID_MILK,
      name: "Milk",
      stockGroup: "KITCHEN",
      stockAccess: "SHARED",
      unit: "l",
      cost: 50,
      currentStock: 5,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 2, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 1.5, reserved: 0, generation: 0 },
        BARISTA: { onHand: 1.5, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };
    const order = {
      _id: OID_ORDER,
      items: [
        { itemId: OID_MENU_K, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: OID_MENU_B, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: OID_MENU_K, ingredients: [{ inventoryItemId: OID_MILK, unit: "l", quantity: 0.5 }] },
          { menuItemId: OID_MENU_B, ingredients: [{ inventoryItemId: OID_MILK, unit: "l", quantity: 0.4 }] },
        ],
      },
    };

    const conn = makeMockConn({ items: [milk] });
    const res = await ensureOrderInventoryReservation(conn, order);
    assert.equal(res.status, "RESERVED");
    assert.equal(res.items.length, 2);
    assert.equal(conn.getItem(OID_MILK).reservedStock, 0.9);
    assert.equal(conn.getItem(OID_MILK).stores.KITCHEN.reserved, 0.5);
    assert.equal(conn.getItem(OID_MILK).stores.BARISTA.reserved, 0.4);

    // Reconcile adding HOT_DRINK (falls back to MAIN since JEBENA has 0)
    order.items.push({
      itemId: OID_MENU_J,
      name: "Spiced Milk Tea",
      quantity: 1,
      station: "HOT_DRINK",
      inventoryPolicySnapshot: "TRACKED",
    });
    order.inventoryRecipeSnapshot.recipes.push({
      menuItemId: OID_MENU_J,
      ingredients: [{ inventoryItemId: OID_MILK, unit: "l", quantity: 0.3 }],
    });
    const reconciled = await reconcileOrderInventory(conn, order);
    assert.equal(reconciled.status, "RESERVED");
    assert.equal(reconciled.items.length, 3);
    assert.equal(conn.getItem(OID_MILK).reservedStock, 1.2);
    assert.equal(conn.getItem(OID_MILK).stores.MAIN.reserved, 0.3);

    // Consume: 3 distinct station-scoped SaleDeduction movements, distinct idempotencyKeys
    const consumed = await consumeOrderInventory(conn, order, { trigger: "PREPARING" });
    assert.equal(consumed.success, true);
    assert.equal(consumed.movements, 3);
    assert.equal(conn.getItem(OID_MILK).currentStock, 3.8);
    assert.equal(conn.getItem(OID_MILK).reservedStock, 0);

    const stations = conn.createdMovements.map((m) => m.consumingStation).sort();
    assert.deepEqual(stations, ["BARISTA", "HOT_DRINK", "KITCHEN"]);
    const keys = new Set(conn.createdMovements.map((m) => m.idempotencyKey));
    assert.equal(keys.size, 3);
    assert.ok(keys.has(buildSaleDeductionIdempotencyKey({ orderId: OID_ORDER, itemId: OID_MILK, consumingStation: "KITCHEN" })));

    // Retry consume is idempotent
    const retry = await consumeOrderInventory(conn, order, { trigger: "PAYMENT" });
    assert.equal(retry.success, true);
    assert.equal(retry.skipped, true);
    assert.equal(conn.createdMovements.length, 3);
  });

  await t.test("Cancellation releases each station hold once", async () => {
    const milk = {
      _id: OID_MILK,
      name: "Milk",
      stockGroup: "KITCHEN",
      stockAccess: "SHARED",
      unit: "l",
      currentStock: 5,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 2, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 1.5, reserved: 0, generation: 0 },
        BARISTA: { onHand: 1.5, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };
    const order = {
      _id: OID_ORDER,
      items: [
        { itemId: OID_MENU_K, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: OID_MENU_B, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: OID_MENU_K, ingredients: [{ inventoryItemId: OID_MILK, unit: "l", quantity: 0.5 }] },
          { menuItemId: OID_MENU_B, ingredients: [{ inventoryItemId: OID_MILK, unit: "l", quantity: 0.4 }] },
        ],
      },
    };
    const conn = makeMockConn({ items: [milk] });
    await ensureOrderInventoryReservation(conn, order);
    assert.equal(conn.getItem(OID_MILK).reservedStock, 0.9);

    const released = await releaseOrderInventory(conn, order, { reason: "CANCELLED" });
    assert.equal(released.status, "RELEASED");
    assert.equal(conn.getItem(OID_MILK).reservedStock, 0);
    assert.equal(conn.getItem(OID_MILK).stores.KITCHEN.reserved, 0);
    assert.equal(conn.getItem(OID_MILK).stores.BARISTA.reserved, 0);
  });

  await t.test("ExtraItem deduction (no parent MenuItem quantity multiplication) remains unchanged", async () => {
    const order = {
      _id: OID_ORDER,
      items: [
        {
          itemId: OID_MENU_K,
          name: "Burger",
          quantity: 3, // parent qty = 3
          station: "KITCHEN",
          inventoryPolicySnapshot: "UNTRACKED",
          components: [
            {
              kind: "PRICED_COMPONENT",
              name: "Extra Cheese",
              quantity: 2, // waiter entered 2 extra units
              stockQuantity: 0.05, // 50g per extra unit
              stockUnit: "kg",
              inventoryItemId: OID_MILK,
            },
          ],
        },
      ],
    };
    const plan = await prepareInventoryDeduction(order, { connection: makeMockConn() });
    // 2 * 0.05 = 0.1 kg (NOT multiplied by parent qty 3)
    assert.equal(plan.ingredients[0].quantity, 0.1);
    assert.equal(plan.stationIngredients[0].quantity, 0.1);
    assert.equal(plan.stationIngredients[0].consumingStation, "KITCHEN");
  });
});
