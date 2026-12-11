// tests/wp3-5-2-1-reconciliation-fixes.test.mjs — WP-3.5.2.1 Reconciliation Integrity Remediation Test Suite
//
// Verifies fixes for:
// - F-01 (P1): Cross-station conflict hold preservation without balance leakage
// - F-02 (P2): Idempotent operation dispatch without duplicate gateway mutations

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  reconcileOrderInventory,
  InventoryReservationError,
} = await import("../lib/inventoryReservationService.js");

const {
  buildOperationFingerprint,
} = await import("../lib/inventoryReservationRules.js");

describe("WP-3.5.2.1 Reconciliation Integrity Remediation (F-01 & F-02)", () => {
  function makeOrderItem(menuItemId, { station = "MAIN", quantity = 1 } = {}) {
    return {
      itemId: new mongoose.Types.ObjectId(menuItemId),
      quantity,
      station,
      inventoryPolicySnapshot: "TRACKED",
    };
  }

  function makeRecipeSnapshot(recipes) {
    return {
      recipes: recipes.map((r) => ({
        menuItemId: new mongoose.Types.ObjectId(r.menuItemId),
        isActive: true,
        ingredients: r.ingredients.map((ing) => ({
          inventoryItemId: new mongoose.Types.ObjectId(ing.inventoryItemId),
          quantity: ing.quantity,
          unit: ing.unit,
        })),
      })),
    };
  }

  function makeMockSession() {
    let aborted = false;
    let committed = false;
    return {
      startTransaction: () => {},
      commitTransaction: async () => {
        committed = true;
      },
      abortTransaction: async () => {
        aborted = true;
      },
      endSession: async () => {},
      get isAborted() {
        return aborted;
      },
      get isCommitted() {
        return committed;
      },
    };
  }

  function setupMockConnection({ reservation, items = [], customItemUpdate = null }) {
    const session = makeMockSession();
    let reservationDoc = reservation ? JSON.parse(JSON.stringify(reservation)) : null;
    const itemMap = new Map();
    for (const it of items) {
      itemMap.set(String(it._id), JSON.parse(JSON.stringify(it)));
    }

    const gatewayCalls = [];

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
            lean: async () => reservationDoc,
          }),
          findOneAndUpdate: (filter, update) => {
            if (!reservationDoc) return { lean: async () => null };

            // Check CAS filter
            if (
              filter.reservationRevision !== undefined &&
              filter.reservationRevision !== reservationDoc.reservationRevision
            ) {
              return { lean: async () => null };
            }
            if (filter.status?.$nin && filter.status.$nin.includes(reservationDoc.status)) {
              return { lean: async () => null };
            }

            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision:
                (reservationDoc.reservationRevision || 1) + (update.$inc?.reservationRevision || 0),
              operations: [
                ...(reservationDoc.operations || []),
                ...(update.$push?.operations?.$each || []),
              ],
            };
            return {
              lean: async () => reservationDoc,
            };
          },
        },
        InventoryItem: {
          find: (filter) => {
            const chain = {
              select: () => chain,
              session: () => chain,
              lean: async () => {
                const ids = (filter._id?.$in || []).map((id) => String(id));
                return ids.map((id) => itemMap.get(id)).filter(Boolean);
              },
            };
            return chain;
          },
          findById: (id) => ({
            session: async () => itemMap.get(String(id)) || null,
          }),
          updateOne: (filter, update, opts) => {
            gatewayCalls.push({ filter, update, opts });
            if (customItemUpdate) {
              return customItemUpdate(filter, update, opts);
            }
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      model: function (name) {
        return this.models[name];
      },
      startSession: async () => session,
      gatewayCalls,
      getReservation: () => reservationDoc,
      getSession: () => session,
    };

    return mockConn;
  }

  // --- F-01: Cross-Station Conflict Hold Preservation ---

  test("F-01.1: Bounded cross-station allocation reserves both station demands from capable stores without splitting", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menu1 = new mongoose.Types.ObjectId();
    const menu2 = new mongoose.Types.ObjectId();
    const allocId = `ALC:${orderId}:${itemId}:1`;

    // Existing reservation holds 2 kg Flour in KITCHEN store
    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: allocId,
          version: 1,
          storeId: "KITCHEN",
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 2,
          shortageQuantity: 0,
          availableAtDecision: 10,
          consumedQuantity: 0,
        },
      ],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 10,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 10, reserved: 2, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Order edit demands Flour from two conflicting stations: KITCHEN and BARISTA
    const order = {
      _id: orderId,
      items: [
        makeOrderItem(menu1, { station: "KITCHEN" }),
        makeOrderItem(menu2, { station: "BARISTA" }),
      ],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menu1, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 2 }] },
        { menuItemId: menu2, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }] },
      ]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    // Policy A allows bounded cross-station allocation when a capable store can
    // cover each station's full demand. It must never split one requirement.
    assert.equal(res.status, "RESERVED");
    assert.equal(res.unresolved, false);
    assert.equal(res.items.length, 2);

    const byStation = new Map(res.items.map((it) => [it.consumingStation, it]));
    assert.deepEqual([...byStation.keys()].sort(), ["BARISTA", "KITCHEN"]);
    for (const it of res.items) {
      assert.equal(String(it.inventoryItemId), String(itemId));
      assert.ok(it.reservedQuantity > 0);
      assert.equal(it.shortageQuantity, 0);
    }
    assert.equal(
      res.items.reduce((n, it) => n + it.reservedQuantity, 0),
      5,
      "all 5 kg of cross-station demand is held"
    );
    assert.ok(
      res.items.every((it) => it.storeId === "KITCHEN"),
      "the bounded allocation uses the capable KITCHEN store"
    );
    // Each station requirement has exactly one allocation row (no splitting).
    assert.equal(new Set(res.items.map((it) => it.allocationId)).size, 2);
    assert.ok(res.items.every((it) => it.allocationId.startsWith("ALC:")));

    // Only the net additional 3 kg is written; the existing 2 kg hold is retained.
    const reservedDelta = mockConn.gatewayCalls.reduce(
      (n, c) => n + (c.update?.$inc?.["stores.KITCHEN.reserved"] || 0),
      0
    );
    assert.equal(reservedDelta, 3);
    assert.equal(mockConn.getSession().isCommitted, true);
  });

  test("F-01.2: Multi-item reservation preserves all existing holds while covering a bounded cross-station demand", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const idA = new mongoose.Types.ObjectId("111111111111111111111111");
    const idB = new mongoose.Types.ObjectId("222222222222222222222222");
    const menu1 = new mongoose.Types.ObjectId();
    const menu2 = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 2,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: idA,
          allocationId: `ALC:${orderId}:${idA}:1`,
          version: 2,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 5,
          reservedQuantity: 5,
          shortageQuantity: 0,
          availableAtDecision: 20,
          consumedQuantity: 0,
        },
        {
          inventoryItemId: idB,
          allocationId: `ALC:${orderId}:${idB}:1`,
          version: 1,
          storeId: "BARISTA",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
          shortageQuantity: 0,
          availableAtDecision: 5,
          consumedQuantity: 0,
        },
      ],
      operations: [],
    };

    const itemA = {
      _id: idA,
      name: "Sugar",
      unit: "kg",
      currentStock: 20,
      reservedStock: 5,
      stores: {
        MAIN: { onHand: 20, reserved: 5, generation: 2 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const itemB = {
      _id: idB,
      name: "Coffee",
      unit: "kg",
      currentStock: 5,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 5, reserved: 1, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [itemA, itemB] });

    // Item B is requested by both BARISTA and KITCHEN stations in the edited order
    const order = {
      _id: orderId,
      items: [
        makeOrderItem(menu1, { station: "BARISTA" }),
        makeOrderItem(menu2, { station: "KITCHEN" }),
      ],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menu1, ingredients: [{ inventoryItemId: idA, unit: "kg", quantity: 5 }, { inventoryItemId: idB, unit: "kg", quantity: 1 }] },
        { menuItemId: menu2, ingredients: [{ inventoryItemId: idB, unit: "kg", quantity: 1 }] },
      ]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(res.unresolved, false);

    // Both Item A and Item B keep their prior holds while the new station
    // demand for Item B is added through bounded allocation.
    const holdA = res.items.filter((i) => String(i.inventoryItemId) === String(idA));
    const holdB = res.items.filter((i) => String(i.inventoryItemId) === String(idB));

    assert.equal(holdA.length, 1);
    assert.equal(holdA[0].storeId, "MAIN");
    assert.equal(holdA[0].reservedQuantity, 5);

    assert.equal(holdB.length, 2, "each station demand keeps its own allocation row");
    assert.deepEqual(
      holdB.map((i) => i.consumingStation).sort(),
      ["BARISTA", "KITCHEN"]
    );
    assert.ok(holdB.every((i) => i.storeId === "BARISTA"));
    assert.equal(
      holdB.reduce((n, i) => n + i.reservedQuantity, 0),
      2,
      "the existing 1 kg hold plus the 1 kg Kitchen demand are both held"
    );

    const reservedDelta = mockConn.gatewayCalls.reduce(
      (n, c) => n + (c.update?.$inc?.["stores.BARISTA.reserved"] || 0),
      0
    );
    assert.equal(reservedDelta, 1, "only the net new Kitchen demand is written");
  });

  test("F-01.3: A fresh order with two station demands is allocated from the capable fallback store", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menu1 = new mongoose.Types.ObjectId();
    const menu2 = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Sugar",
      unit: "kg",
      currentStock: 10,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      items: [
        makeOrderItem(menu1, { station: "KITCHEN" }),
        makeOrderItem(menu2, { station: "BARISTA" }),
      ],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menu1, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
        { menuItemId: menu2, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    // Both station demands are covered from the only store with capacity (MAIN).
    assert.equal(res.status, "RESERVED");
    assert.equal(res.unresolved, false);
    assert.equal(res.items.length, 2);
    assert.deepEqual(
      res.items.map((i) => i.consumingStation).sort(),
      ["BARISTA", "KITCHEN"]
    );
    assert.ok(res.items.every((i) => i.storeId === "MAIN"));
    assert.equal(
      res.items.reduce((n, i) => n + i.reservedQuantity, 0),
      2,
      "both 1 kg demands are held"
    );
    assert.equal(mockConn.gatewayCalls.length, 2);
  });

  // --- F-02: Idempotent Operation Dispatch ---

  test("F-02.1: Matching existing operation ID and fingerprint executes zero duplicate gateway calls and appends zero duplicate ops", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();
    const allocId = `ALC:${orderId}:${itemId}:1`;
    const opId = `OP:RESERVE:${orderId}:${allocId}:2`;

    // Existing operation recorded for version 2 (+2 kg delta)
    const existingFp = buildOperationFingerprint({
      opId,
      type: "RESERVE",
      orderId,
      allocationId: allocId,
      version: 2,
      inventoryItemId: itemId,
      storeId: "MAIN",
      quantity: 2,
    });

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: allocId,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
          shortageQuantity: 0,
          availableAtDecision: 10,
          consumedQuantity: 0,
        },
      ],
      operations: [
        {
          opId,
          type: "RESERVE",
          allocationId: allocId,
          version: 2,
          inventoryItemId: itemId,
          storeId: "MAIN",
          quantity: 2,
          fingerprint: existingFp,
          at: new Date(),
          createdAt: new Date(),
        },
      ],
    };

    const item = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 10,
      reservedStock: 3,
      stores: {
        MAIN: { onHand: 10, reserved: 3, generation: 2 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Request total 3 kg (planned mutation is RESERVE 2 kg with version 2)
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }] },
      ]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    // 1. Gateway was NOT called again for this already-recorded mutation
    assert.equal(mockConn.gatewayCalls.length, 0, "must not execute duplicate gateway call for existing op");

    // 2. Operation was NOT appended a second time
    const matchingOps = res.operations.filter((o) => o.opId === opId);
    assert.equal(matchingOps.length, 1, "must not append duplicate operation record");
  });

  test("F-02.2: Existing operation ID with conflicting fingerprint fails closed with OPERATION_EVIDENCE_CONFLICT", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();
    const allocId = `ALC:${orderId}:${itemId}:1`;
    const opId = `OP:RESERVE:${orderId}:${allocId}:2`;

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: allocId,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
          shortageQuantity: 0,
          availableAtDecision: 10,
          consumedQuantity: 0,
        },
      ],
      operations: [
        {
          opId,
          fingerprint: "contradictory_sha256_hash_value",
          type: "RESERVE",
          quantity: 999,
        },
      ],
    };

    const item = {
      _id: itemId,
      name: "Sugar",
      unit: "kg",
      currentStock: 10,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 10, reserved: 1, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }] },
      ]),
    };

    await assert.rejects(
      async () => {
        await reconcileOrderInventory(mockConn, order);
      },
      (err) => {
        assert.equal(err.code, "OPERATION_EVIDENCE_CONFLICT");
        assert.equal(err.status, 409);
        return true;
      }
    );

    // Aborted cleanly with zero gateway calls
    assert.equal(mockConn.getSession().isAborted, true);
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("F-02.3: Multiple mutations correctly execute and append only newly staged mutations", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const idA = new mongoose.Types.ObjectId("111111111111111111111111");
    const idB = new mongoose.Types.ObjectId("222222222222222222222222");
    const menuId = new mongoose.Types.ObjectId();

    const allocA = `ALC:${orderId}:${idA}:1`;
    const allocB = `ALC:${orderId}:${idB}:1`;
    const opA = `OP:RESERVE:${orderId}:${allocA}:2`;

    // Item A already has matching operation evidence for +1 kg in MAIN
    const existingFpA = buildOperationFingerprint({
      opId: opA,
      type: "RESERVE",
      orderId,
      allocationId: allocA,
      version: 2,
      inventoryItemId: idA,
      storeId: "MAIN",
      quantity: 1,
    });

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: idA,
          allocationId: allocA,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
          shortageQuantity: 0,
          availableAtDecision: 10,
          consumedQuantity: 0,
        },
        {
          inventoryItemId: idB,
          allocationId: allocB,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
          shortageQuantity: 0,
          availableAtDecision: 10,
          consumedQuantity: 0,
        },
      ],
      operations: [
        {
          opId: opA,
          type: "RESERVE",
          allocationId: allocA,
          version: 2,
          inventoryItemId: idA,
          storeId: "MAIN",
          quantity: 1,
          fingerprint: existingFpA,
          at: new Date(),
          createdAt: new Date(),
        },
      ],
    };

    const itemA = {
      _id: idA,
      name: "Item A",
      unit: "kg",
      currentStock: 10,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 10, reserved: 2, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const itemB = {
      _id: idB,
      name: "Item B",
      unit: "kg",
      currentStock: 10,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 10, reserved: 1, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [itemA, itemB] });

    // Request total 2 kg of A (+1 delta, matches existing opA) and 3 kg of B (+2 delta, brand new opB)
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        {
          menuItemId: menuId,
          ingredients: [
            { inventoryItemId: idA, unit: "kg", quantity: 2 },
            { inventoryItemId: idB, unit: "kg", quantity: 3 },
          ],
        },
      ]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    // Exactly 1 gateway call was dispatched (for Item B only!)
    assert.equal(mockConn.gatewayCalls.length, 1, "only the new mutation should call gateway");
    assert.equal(String(mockConn.gatewayCalls[0].filter._id), String(idB));

    // Operations contains opA (existing) and opB (newly appended)
    assert.equal(res.operations.length, 2);
    assert.ok(res.operations.some((o) => o.opId === opA));
    assert.ok(res.operations.some((o) => o.inventoryItemId.toString() === idB.toString()));
  });

  // --- Concurrency & Regression Contracts ---

  test("Regression: Stale reservation revision aborts transaction and dispatches zero balance mutations", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Salt",
      unit: "kg",
      currentStock: 10,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Simulate CAS collision by returning null from findOneAndUpdate
    mockConn.models.InventoryReservation.findOneAndUpdate = () => ({
      lean: async () => null,
    });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    await assert.rejects(
      async () => {
        await reconcileOrderInventory(mockConn, order);
      },
      (err) => {
        assert.equal(err.code, "RESERVATION_CONFLICT");
        assert.equal(err.status, 409);
        return true;
      }
    );

    assert.equal(mockConn.getSession().isAborted, true);
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("Regression: Same-store increase dispatches reserveStock and bumps version", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();
    const allocId = `ALC:${orderId}:${itemId}:1`;

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: allocId,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
          shortageQuantity: 0,
          availableAtDecision: 10,
          consumedQuantity: 0,
        },
      ],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Sugar",
      unit: "kg",
      currentStock: 10,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 10, reserved: 1, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }] },
      ]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(mockConn.gatewayCalls.length, 1);
    assert.equal(mockConn.gatewayCalls[0].update.$inc["stores.MAIN.reserved"], 2);
    assert.equal(res.items[0].allocationId, allocId);
    assert.equal(res.items[0].version, 2);
    assert.equal(res.items[0].reservedQuantity, 3);
  });

  test("Regression: Alternative-store reallocation under OD-3.3-01 releases old store, reserves new store, and bumps epoch", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();
    const oldAllocId = `ALC:${orderId}:${itemId}:1`;

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: oldAllocId,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 2,
          shortageQuantity: 0,
          availableAtDecision: 2,
          consumedQuantity: 0,
        },
      ],
      operations: [],
    };

    // MAIN has only 2 onHand (2 reserved -> 0 available for new demand of 5)
    // KITCHEN has 10 onHand (0 reserved -> 10 available)
    const item = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 12,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 2, reserved: 2, generation: 1 },
        KITCHEN: { onHand: 10, reserved: 0, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Request 5 kg -> triggers reallocation to KITCHEN
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 5 }] },
      ]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(res.allocationEpoch, 2);

    // Two gateway calls: RELEASE 2 kg from MAIN, RESERVE 5 kg in KITCHEN
    assert.equal(mockConn.gatewayCalls.length, 2);
    const releaseCall = mockConn.gatewayCalls.find((c) => c.update?.$inc?.["stores.MAIN.reserved"] === -2);
    const reserveCall = mockConn.gatewayCalls.find((c) => c.update?.$inc?.["stores.KITCHEN.reserved"] === 5);
    assert.ok(releaseCall, "must execute release gateway call from MAIN for -2 kg");
    assert.ok(reserveCall, "must execute reserve gateway call in KITCHEN for 5 kg");

    assert.equal(res.items[0].storeId, "KITCHEN");
    assert.equal(res.items[0].reservedQuantity, 5);
    assert.equal(res.items[0].allocationId, `ALC:${orderId}:${itemId}:MAIN:2`);
    assert.equal(res.items[0].version, 1);
  });
});
