// tests/wp3-5-reservation-reconcile.test.mjs — WP-3.5.2 DB-Free Reconciliation Integration Test Suite
//
// 1. Same-store sticky allocation
// 2. Same-store quantity increase through reserveStock()
// 3. Same-store quantity decrease through releaseStock()
// 4. Unchanged requirements produce no writes when all identity evidence is valid
// 5. Full alternative-store reallocation under OD-3.3-01
// 6. Reallocation increments epoch and mints a new allocationId
// 7. No store splitting
// 8. Preferred-store partial shortage
// 9. Item removal releases its exact old hold
// 10. New item addition creates a valid allocation
// 11. Multiple items execute in deterministic mutation order
// 12. Stale reservation revision causes 409 and transaction abort
// 13. Concurrent cancellation is not overwritten
// 14. Concurrent consumption is not overwritten
// 15. Cross-station conflict produces unresolved shortage and zero gateway calls (OD-3.3-02)
// 16. Canonical unit conversion occurs before planning
// 17. Incompatible or unconverted units fail closed
// 18. Legacy stores: null uses exact legacy gateway contract
// 19. Missing/invalid store classification fails closed
// 20. Mirror drift fails closed
// 21. Operation IDs and fingerprints are correct
// 22. Both at and createdAt are recorded
// 23. Existing operation ID with matching evidence is handled idempotently
// 24. Existing operation ID with conflicting evidence fails closed
// 25. Gateway failure after an earlier successful mutation aborts the whole transaction
// 26. No direct root-only inventory mutation occurs
// 27. Consumed stock is never returned to available inventory
// 28. Invalid or contradictory planner output aborts
// 29. Missing allocation identity cannot silently overwrite a valid existing allocation
// 30. Reconciliation error is never swallowed and returned as success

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

describe("WP-3.5.2 Store-Aware Reservation Reconciliation Integration", () => {
  function makeOrderItem(menuItemId, { station = "MAIN", quantity = 1 } = {}) {
    return {
      itemId: new mongoose.Types.ObjectId(menuItemId),
      quantity,
      station,
      inventoryPolicySnapshot: "TRACKED",
    };
  }

  function makeRecipeSnapshot(menuItemId, ingredients) {
    return {
      recipes: [
        {
          menuItemId: new mongoose.Types.ObjectId(menuItemId),
          isActive: true,
          ingredients: ingredients.map((ing) => ({
            inventoryItemId: new mongoose.Types.ObjectId(ing.inventoryItemId),
            quantity: ing.quantity,
            unit: ing.unit,
          })),
        },
      ],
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
          findOne: (filter) => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
            lean: async () => reservationDoc,
          }),
          findOneAndUpdate: (filter, update) => {
            if (!reservationDoc) return { lean: async () => null };

            // Check CAS filter
            if (filter.reservationRevision !== undefined && filter.reservationRevision !== reservationDoc.reservationRevision) {
              return { lean: async () => null };
            }
            if (filter.status?.$nin && filter.status.$nin.includes(reservationDoc.status)) {
              return { lean: async () => null };
            }

            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: (reservationDoc.reservationRevision || 1) + (update.$inc?.reservationRevision || 0),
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

  test("1. Same-store sticky allocation: keeps hold in existing store when demand increases and store has capacity", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
          storeId: "BARISTA",
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 2,
        },
      ],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Espresso",
      unit: "kg",
      currentStock: 10,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 10, reserved: 2, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Edited order increases demand from 2 to 5
    const menuId = new mongoose.Types.ObjectId();
    const order = {
      _id: orderId,
      station: "BARISTA",
      items: [makeOrderItem(menuId, { station: "BARISTA" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 5 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(res.allocationEpoch, 1);
    assert.equal(res.items[0].storeId, "BARISTA");
    assert.equal(res.items[0].reservedQuantity, 5);
    assert.equal(res.items[0].version, 2);
    assert.equal(mockConn.gatewayCalls.length, 1);
    assert.equal(mockConn.gatewayCalls[0].update.$inc["stores.BARISTA.reserved"], 3);
  });

  test("2. Same-store quantity increase through reserveStock() gateway", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "MAIN", unit: "kg", requiredQuantity: 1, reservedQuantity: 1 }],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 20,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 20, reserved: 1, generation: 1 },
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
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 4 }]),
    };

    await reconcileOrderInventory(mockConn, order);

    assert.equal(mockConn.gatewayCalls.length, 1);
    const call = mockConn.gatewayCalls[0];
    assert.equal(call.filter["stores.MAIN.onHand"].$gte, 3); // reserveStock filter
    assert.equal(call.update.$inc["stores.MAIN.reserved"], 3);
    assert.equal(call.update.$inc.reservedStock, 3);
  });

  test("3. Same-store quantity decrease through releaseStock() gateway", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "MAIN", unit: "kg", requiredQuantity: 6, reservedQuantity: 6 }],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 20,
      reservedStock: 6,
      stores: {
        MAIN: { onHand: 20, reserved: 6, generation: 1 },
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
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 2 }]),
    };

    await reconcileOrderInventory(mockConn, order);

    assert.equal(mockConn.gatewayCalls.length, 1);
    const call = mockConn.gatewayCalls[0];
    assert.equal(call.filter["stores.MAIN.reserved"].$gte, 4); // releaseStock filter
    assert.equal(call.update.$inc["stores.MAIN.reserved"], -4);
    assert.equal(call.update.$inc.reservedStock, -4);
  });

  test("4. Unchanged requirements produce no writes when all identity evidence is valid", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "MAIN", unit: "kg", requiredQuantity: 3, reservedQuantity: 3 }],
      requirementFingerprint: null, // Will match below
      allocationFingerprint: "valid_alloc_fp",
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 20,
      reservedStock: 3,
      stores: {
        MAIN: { onHand: 20, reserved: 3, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }]),
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Run first time to synchronize fingerprint
    const firstRun = await reconcileOrderInventory(mockConn, order);
    assert.ok(firstRun.requirementFingerprint);

    mockConn.gatewayCalls.length = 0; // Clear calls

    // Second run with identical unchanged demand
    const secondRun = await reconcileOrderInventory(mockConn, order);
    assert.equal(mockConn.gatewayCalls.length, 0); // Fast path short-circuit
    assert.equal(secondRun._id.toString(), reservation._id.toString());
  });

  test("5. Full alternative-store reallocation under OD-3.3-01", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    // Currently in KITCHEN with 2 kg. New demand: 5 kg.
    // KITCHEN only has 2 kg total onHand. Alternative BARISTA has 10 kg onHand.
    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "KITCHEN", unit: "kg", requiredQuantity: 2, reservedQuantity: 2 }],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Milk",
      unit: "kg",
      currentStock: 12,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 2, reserved: 2, generation: 1 },
        BARISTA: { onHand: 10, reserved: 0, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "KITCHEN",
      items: [makeOrderItem(menuId, { station: "KITCHEN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 5 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(res.allocationEpoch, 2);
    assert.equal(res.items[0].storeId, "BARISTA");
    assert.equal(res.items[0].allocationId, `ALC:${orderId}:${itemId}:KITCHEN:2`);
    assert.equal(res.items[0].version, 1);

    // Two mutations executed: RELEASE from KITCHEN (2), RESERVE in BARISTA (5)
    assert.equal(mockConn.gatewayCalls.length, 2);
    const releaseCall = mockConn.gatewayCalls.find((c) => c.update.$inc["stores.KITCHEN.reserved"] === -2);
    const reserveCall = mockConn.gatewayCalls.find((c) => c.update.$inc["stores.BARISTA.reserved"] === 5);
    assert.ok(releaseCall);
    assert.ok(reserveCall);
  });

  test("6. Reallocation increments epoch and mints a new allocationId", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 4,
      allocationEpoch: 2,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:2`, version: 3, storeId: "MAIN", unit: "kg", requiredQuantity: 1, reservedQuantity: 1 }],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Sugar",
      unit: "kg",
      currentStock: 10,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 1, reserved: 1, generation: 1 },
        KITCHEN: { onHand: 9, reserved: 0, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 6 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.allocationEpoch, 3);
    assert.equal(res.items[0].allocationId, `ALC:${orderId}:${itemId}:MAIN:3`);
    assert.equal(res.items[0].version, 1);
  });

  test("7. No store splitting: does not split demand when no single store covers full", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "KITCHEN", unit: "kg", requiredQuantity: 1, reservedQuantity: 1 }],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Beans",
      unit: "kg",
      currentStock: 8,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 3, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 2, reserved: 1, generation: 1 }, // 2 available
        BARISTA: { onHand: 3, reserved: 0, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Request 5 kg. No store has 5. Preferred KITCHEN has 2.
    const order = {
      _id: orderId,
      station: "KITCHEN",
      items: [makeOrderItem(menuId, { station: "KITCHEN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 5 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "INSUFFICIENT_STOCK");
    assert.equal(res.items[0].storeId, "KITCHEN");
    assert.equal(res.items[0].reservedQuantity, 2);
    assert.equal(res.items[0].shortageQuantity, 3);
  });

  test("8. Preferred-store partial shortage sets status INSUFFICIENT_STOCK", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Water",
      unit: "L",
      currentStock: 2,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 2, reserved: 0, generation: 1 },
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
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "L", quantity: 5 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "INSUFFICIENT_STOCK");
    assert.equal(res.items[0].shortageQuantity, 3);
  });

  test("9. Item removal releases its exact old hold", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "BARISTA", unit: "kg", requiredQuantity: 4, reservedQuantity: 4 }],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Coffee",
      unit: "kg",
      currentStock: 10,
      reservedStock: 4,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 10, reserved: 4, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Order with 0 items (all removed)
    const order = {
      _id: orderId,
      station: "BARISTA",
      inventoryRecipeSnapshot: { recipes: [] },
      items: [],
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "NO_INVENTORY");
    assert.equal(res.items[0].reservedQuantity, 0);
    assert.equal(mockConn.gatewayCalls.length, 1);
    assert.equal(mockConn.gatewayCalls[0].update.$inc["stores.BARISTA.reserved"], -4);
  });

  test("10. New item addition creates a valid allocation", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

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
      name: "Tea",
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
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(res.items[0].allocationId, `ALC:${orderId}:${itemId}:MAIN:1`);
    assert.equal(res.items[0].version, 1);
    assert.equal(res.items[0].reservedQuantity, 3);
  });

  test("11. Multiple items execute in deterministic mutation order (itemId:storeId)", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const idZ = new mongoose.Types.ObjectId("ffffffffffffffffffffffff");
    const idA = new mongoose.Types.ObjectId("111111111111111111111111");
    const menuZ = new mongoose.Types.ObjectId();
    const menuA = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [],
      operations: [],
    };

    const itemZ = {
      _id: idZ,
      name: "Z Item",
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
    const itemA = {
      _id: idA,
      name: "A Item",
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

    const mockConn = setupMockConnection({ reservation, items: [itemZ, itemA] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuZ, { station: "MAIN" }), makeOrderItem(menuA, { station: "MAIN" })],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: menuZ, isActive: true, ingredients: [{ inventoryItemId: idZ, unit: "kg", quantity: 1 }] },
          { menuItemId: menuA, isActive: true, ingredients: [{ inventoryItemId: idA, unit: "kg", quantity: 1 }] },
        ],
      },
    };

    await reconcileOrderInventory(mockConn, order);

    assert.equal(mockConn.gatewayCalls.length, 2);
    // idA must be executed before idZ
    assert.equal(mockConn.gatewayCalls[0].filter._id.toString(), idA.toString());
    assert.equal(mockConn.gatewayCalls[1].filter._id.toString(), idZ.toString());
  });

  test("12. Stale reservation revision causes 409 and transaction abort", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1, // Stale snapshot
      allocationEpoch: 1,
      items: [],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Flour",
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

    // Simulate CAS failure by overriding findOneAndUpdate to return null
    mockConn.models.InventoryReservation.findOneAndUpdate = () => ({
      lean: async () => null,
    });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }]),
    };

    await assert.rejects(
      async () => {
        await reconcileOrderInventory(mockConn, order);
      },
      (err) => {
        assert.ok(err instanceof InventoryReservationError);
        assert.equal(err.code, "RESERVATION_CONFLICT");
        assert.equal(err.status, 409);
        return true;
      }
    );

    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("13. Concurrent cancellation is not overwritten", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RELEASED", // Already cancelled
      reservationRevision: 2,
      items: [],
      operations: [],
    };

    const mockConn = setupMockConnection({ reservation, items: [] });

    const order = {
      _id: orderId,
      items: [],
    };

    const res = await reconcileOrderInventory(mockConn, order);
    assert.equal(res.status, "RELEASED");
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("14. Concurrent consumption is not overwritten", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "CONSUMED", // In preparation / consumed
      reservationRevision: 2,
      items: [],
      operations: [],
    };

    const mockConn = setupMockConnection({ reservation, items: [] });

    const order = {
      _id: orderId,
      items: [],
    };

    const res = await reconcileOrderInventory(mockConn, order);
    assert.equal(res.status, "CONSUMED");
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("15. Cross-station conflict produces unresolved shortage and zero gateway calls (OD-3.3-02)", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menu1 = new mongoose.Types.ObjectId();
    const menu2 = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Sugar",
      stockGroup: "KITCHEN",
      stockAccess: "OWN_STATION",
      unit: "kg",
      currentStock: 100,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 100, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Same item required by both KITCHEN line and BARISTA line
    const order = {
      _id: orderId,
      items: [
        makeOrderItem(menu1, { station: "KITCHEN" }),
        makeOrderItem(menu2, { station: "BARISTA" }),
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: menu1, isActive: true, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 2 }] },
          { menuItemId: menu2, isActive: true, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }] },
        ],
      },
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "INSUFFICIENT_STOCK");
    assert.equal(res.unresolved, true);
    assert.equal(mockConn.gatewayCalls.length, 0); // Zero balance mutations
  });

  test("16. Canonical unit conversion occurs before planning", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    // Item canonical stock unit is g
    const item = {
      _id: itemId,
      name: "Spices",
      unit: "g",
      currentStock: 5000,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 5000, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Recipe requests 2 kg -> converts to 2000 g
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 2 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(res.items[0].unit, "g");
    assert.equal(res.items[0].reservedQuantity, 2000);
  });

  test("17. Incompatible or unconverted units fail closed", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    // Stock unit is kg, but recipe uses pcs (dimensional mismatch)
    const item = {
      _id: itemId,
      name: "Meat",
      unit: "kg",
      currentStock: 50,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 50, reserved: 0, generation: 1 },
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
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "pcs", quantity: 2 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "INSUFFICIENT_STOCK");
    assert.equal(res.unresolved, true);
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("18. Legacy stores: null uses exact legacy gateway contract", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Legacy Napkins",
      unit: "pcs",
      currentStock: 100,
      reservedStock: 0,
      stores: null, // Legacy unmigrated
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "pcs", quantity: 10 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.status, "RESERVED");
    assert.equal(res.items[0].storeId, null);
    assert.equal(mockConn.gatewayCalls.length, 1);
    assert.equal(mockConn.gatewayCalls[0].filter.stores, null);
    assert.equal(mockConn.gatewayCalls[0].update.$inc.reservedStock, 10);
  });

  test("19. Missing/invalid store classification fails closed", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    // Corrupt stores: non-null string instead of object
    const item = {
      _id: itemId,
      name: "Corrupt Item",
      unit: "pcs",
      currentStock: 10,
      reservedStock: 0,
      stores: "not_a_valid_store_object",
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "pcs", quantity: 2 }]),
    };

    await assert.rejects(async () => {
      await reconcileOrderInventory(mockConn, order);
    });

    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("20. Mirror drift fails closed", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    // Drift: store sum (6) != root currentStock (10)
    const item = {
      _id: itemId,
      name: "Drifting Item",
      unit: "pcs",
      currentStock: 10,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 6, reserved: 0, generation: 1 },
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
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "pcs", quantity: 2 }]),
    };

    await assert.rejects(
      async () => {
        await reconcileOrderInventory(mockConn, order);
      },
      /Mirror drift detected/
    );

    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("21. Operation IDs and fingerprints are correct", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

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
      name: "Item",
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
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 4 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);

    assert.equal(res.operations.length, 1);
    const op = res.operations[0];
    assert.equal(op.type, "RESERVE");
    assert.equal(op.opId, `OP:RESERVE:${orderId}:${res.items[0].allocationId}:1`);
    assert.equal(op.quantity, 4);

    const expectedFp = buildOperationFingerprint({
      opId: op.opId,
      type: "RESERVE",
      orderId,
      allocationId: res.items[0].allocationId,
      version: 1,
      inventoryItemId: itemId,
      storeId: "MAIN",
      quantity: 4,
    });
    assert.equal(op.fingerprint, expectedFp);
  });

  test("22. Both at and createdAt are recorded (WP-3.4.1 F-01 compatibility)", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Item",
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
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);
    const op = res.operations[0];
    assert.ok(op.at);
    assert.ok(op.createdAt);
  });

  test("23. Existing operation ID with matching evidence is handled idempotently", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();
    const allocId = `ALC:${orderId}:${itemId}:1`;
    const opId = `OP:RESERVE:${orderId}:${allocId}:2`;

    const fp = buildOperationFingerprint({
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
      items: [{ inventoryItemId: itemId, allocationId: allocId, version: 1, storeId: "MAIN", unit: "kg", requiredQuantity: 1, reservedQuantity: 1 }],
      operations: [
        { opId, fingerprint: fp, type: "RESERVE", quantity: 2 },
      ],
    };

    const item = {
      _id: itemId,
      name: "Item",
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

    // Request 3 kg (delta is 2)
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);
    // Did not duplicate opId in operations
    assert.equal(res.operations.filter((o) => o.opId === opId).length, 1);
  });

  test("24. Existing operation ID with conflicting evidence fails closed", async () => {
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
      items: [{ inventoryItemId: itemId, allocationId: allocId, version: 1, storeId: "MAIN", unit: "kg", requiredQuantity: 1, reservedQuantity: 1 }],
      operations: [
        { opId, fingerprint: "contradictory_fingerprint_hash", type: "RESERVE", quantity: 999 },
      ],
    };

    const item = {
      _id: itemId,
      name: "Item",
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
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }]),
    };

    await assert.rejects(
      async () => {
        await reconcileOrderInventory(mockConn, order);
      },
      (err) => {
        assert.equal(err.code, "OPERATION_EVIDENCE_CONFLICT");
        return true;
      }
    );

    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("25. Gateway failure after an earlier successful mutation aborts the whole transaction", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const idA = new mongoose.Types.ObjectId("111111111111111111111111");
    const idB = new mongoose.Types.ObjectId("222222222222222222222222");
    const menuA = new mongoose.Types.ObjectId();
    const menuB = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    const itemA = {
      _id: idA,
      name: "A",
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
    const itemB = {
      _id: idB,
      name: "B",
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

    const mockConn = setupMockConnection({
      reservation,
      items: [itemA, itemB],
      customItemUpdate: (filter) => {
        // Second item update fails
        if (filter._id.toString() === idB.toString()) {
          return Promise.resolve({ modifiedCount: 0 });
        }
        return Promise.resolve({ modifiedCount: 1 });
      },
    });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuA, { station: "MAIN" }), makeOrderItem(menuB, { station: "MAIN" })],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: menuA, isActive: true, ingredients: [{ inventoryItemId: idA, unit: "kg", quantity: 1 }] },
          { menuItemId: menuB, isActive: true, ingredients: [{ inventoryItemId: idB, unit: "kg", quantity: 1 }] },
        ],
      },
    };

    await assert.rejects(async () => {
      await reconcileOrderInventory(mockConn, order);
    });

    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("26. No direct root-only inventory mutation occurs (all calls pass through gateway filter)", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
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
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }]),
    };

    await reconcileOrderInventory(mockConn, order);

    assert.equal(mockConn.gatewayCalls.length, 1);
    const call = mockConn.gatewayCalls[0];
    // Check that store generation increment and store reserved were targeted (canonical gateway format)
    assert.ok(call.update.$inc["stores.MAIN.generation"]);
    assert.ok(call.update.$inc["stores.MAIN.reserved"]);
  });

  test("27. Consumed stock is never returned to available inventory", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();

    // In CONSUMED state with consumedQuantity > 0
    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "MAIN", unit: "kg", requiredQuantity: 2, reservedQuantity: 0, consumedQuantity: 2 }],
      operations: [],
    };

    const mockConn = setupMockConnection({ reservation, items: [] });

    // Order edited to cancel line
    const order = {
      _id: orderId,
      station: "MAIN",
      inventoryRecipeSnapshot: { recipes: [] },
      items: [],
    };

    const res = await reconcileOrderInventory(mockConn, order);
    assert.equal(res.status, "CONSUMED");
    assert.equal(mockConn.gatewayCalls.length, 0); // No hold release of consumed stock
  });

  test("28. Invalid or contradictory planner output aborts", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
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

    // Pass invalid zero or negative quantity in recipe that somehow escaped normalization
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: {
        recipes: [{ menuItemId: menuId, isActive: true, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: -5 }] }],
      },
    };

    const res = await reconcileOrderInventory(mockConn, order);
    // Normalized to unresolved; status is INSUFFICIENT_STOCK with 0 mutations
    assert.equal(res.status, "INSUFFICIENT_STOCK");
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("29. Missing allocation identity cannot silently overwrite a valid existing allocation", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 2, storeId: "MAIN", unit: "kg", requiredQuantity: 2, reservedQuantity: 2 }],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Flour",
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

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 3 }]),
    };

    const res = await reconcileOrderInventory(mockConn, order);
    // Preserves allocationId
    assert.equal(res.items[0].allocationId, `ALC:${orderId}:${itemId}:1`);
    assert.equal(res.items[0].version, 3);
  });

  test("30. Reconciliation error is never swallowed and returned as success", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      items: [{ inventoryItemId: itemId, allocationId: `ALC:${orderId}:${itemId}:1`, version: 1, storeId: "MAIN", unit: "kg", requiredQuantity: 1, reservedQuantity: 1 }],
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

    // Inject gateway failure
    mockConn.models.InventoryItem.updateOne = () => Promise.resolve({ modifiedCount: 0 });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN" })],
      inventoryRecipeSnapshot: makeRecipeSnapshot(menuId, [{ inventoryItemId: itemId, unit: "kg", quantity: 5 }]),
    };

    await assert.rejects(
      async () => {
        await reconcileOrderInventory(mockConn, order);
      },
      /Insufficient available stock/
    );

    assert.equal(mockConn.getSession().isAborted, true);
  });
});
