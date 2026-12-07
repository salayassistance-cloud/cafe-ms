// tests/wp3-6-reservation-consumption.test.mjs — WP-3.6 Store-Aware Reservation Consumption Integration
//
// Verifies:
// 1. Successful consumption from the exact recorded store
// 2. Multiple reservation items across multiple stores
// 3. Correct reserved and consumed quantity accounting
// 4. No root-only direct decrement path (verifies store balances and mirrors update through gateway)
// 5. No cross-store fallback when allocation evidence is missing
// 6. Missing allocation / invalid storeId fails closed
// 7. Duplicate invocation is idempotent and does not consume twice
// 8. Conflicting operation evidence fails closed with OPERATION_EVIDENCE_CONFLICT
// 9. Stale reservation revision rejects without consuming stock
// 10. Gateway failure aborts transaction and rolls back earlier item consumption
// 11. Terminal reservation states (CONSUMED, RELEASED) cannot be consumed
// 12. Caller trigger compatibility (PREPARING vs PAYMENT)
// 13. Untracked orders (NO_INVENTORY) transition to CONSUMED without touching inventory

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  consumeOrderInventory,
  InventoryReservationError,
} = await import("../lib/inventoryReservationService.js");

const {
  buildOperationFingerprint,
} = await import("../lib/inventoryReservationRules.js");

describe("WP-3.6 Store-Aware Reservation Consumption Integration", () => {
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
    const createdMovements = [];

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: (filter) => {
            const chain = {
              session: () => chain,
              select: () => chain,
              lean: async () => reservationDoc,
            };
            return chain;
          },
          findOneAndUpdate: (filter, update) => {
            if (!reservationDoc) return { lean: async () => null };

            // Check CAS revision filter
            if (
              filter.reservationRevision !== undefined &&
              filter.reservationRevision !== reservationDoc.reservationRevision
            ) {
              return { lean: async () => null };
            }
            if (filter.status?.$in && !filter.status.$in.includes(reservationDoc.status)) {
              return { lean: async () => null };
            }
            if (filter.status?.$nin && filter.status.$nin.includes(reservationDoc.status)) {
              return { lean: async () => null };
            }
            if (filter.status && typeof filter.status === "string" && filter.status !== reservationDoc.status) {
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
            // Apply mock balance update to in-memory item
            const it = itemMap.get(String(filter._id));
            if (it && update.$inc) {
              for (const [key, inc] of Object.entries(update.$inc)) {
                if (key.startsWith("stores.")) {
                  const parts = key.split(".");
                  const store = parts[1];
                  const field = parts[2];
                  if (it.stores && it.stores[store]) {
                    it.stores[store][field] = (it.stores[store][field] || 0) + inc;
                  }
                } else {
                  it[key] = (it[key] || 0) + inc;
                }
              }
            }
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
        StockMovement: {
          exists: async () => false,
          create: async (docs, opts) => {
            for (const doc of docs) {
              const created = {
                _id: new mongoose.Types.ObjectId(),
                ...doc,
              };
              createdMovements.push(created);
            }
            return createdMovements.slice(-docs.length);
          },
          insertMany: async (docs) => {
            createdMovements.push(...docs);
            return docs;
          },
        },
      },
      model: function (name) {
        return this.models[name];
      },
      startSession: async () => session,
      gatewayCalls,
      createdMovements,
      getReservation: () => reservationDoc,
      getItem: (id) => itemMap.get(String(id)),
      getSession: () => session,
    };

    return mockConn;
  }

  test("1. Successful consumption consumes from the exact recorded store using consumeReservedStock()", async () => {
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
      cost: 50,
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

    const order = {
      _id: orderId,
      station: "KITCHEN",
      items: [makeOrderItem(menuId, { station: "KITCHEN", quantity: 2 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order, { trigger: "PREPARING" });

    assert.equal(result.success, true);
    assert.equal(result.consumed, 2);
    assert.equal(result.movements, 1);

    // 1. Gateway called once for KITCHEN
    assert.equal(mockConn.gatewayCalls.length, 1);
    const call = mockConn.gatewayCalls[0];
    assert.equal(call.filter["stores.KITCHEN.onHand"].$gte, 2);
    assert.equal(call.filter["stores.KITCHEN.reserved"].$gte, 2);
    assert.equal(call.update.$inc["stores.KITCHEN.onHand"], -2);
    assert.equal(call.update.$inc["stores.KITCHEN.reserved"], -2);
    assert.equal(call.update.$inc.currentStock, -2);
    assert.equal(call.update.$inc.reservedStock, -2);

    // 2. Stock movement was created with storeId KITCHEN
    assert.equal(mockConn.createdMovements.length, 1);
    const m = mockConn.createdMovements[0];
    assert.equal(m.storeId, "KITCHEN");
    assert.equal(m.quantity, 2);
    assert.equal(m.reason, "SaleDeduction");
    assert.equal(m.type, "OUT");

    // 3. Reservation status is CONSUMED
    const resDoc = mockConn.getReservation();
    assert.equal(resDoc.status, "CONSUMED");
    assert.equal(resDoc.items[0].consumedQuantity, 2);
    assert.equal(resDoc.items[0].reservedQuantity, 0);

    // 4. Operation OP:CONSUME appended with fingerprint
    assert.equal(resDoc.operations.length, 1);
    assert.equal(resDoc.operations[0].type, "CONSUME");
    assert.equal(resDoc.operations[0].storeId, "KITCHEN");
    assert.equal(resDoc.operations[0].quantity, 2);
    assert.ok(resDoc.operations[0].fingerprint);
  });

  test("2. Multiple items across multiple stores consume from their respective stores", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const idA = new mongoose.Types.ObjectId("111111111111111111111111");
    const idB = new mongoose.Types.ObjectId("222222222222222222222222");
    const menuA = new mongoose.Types.ObjectId();
    const menuB = new mongoose.Types.ObjectId();

    const allocA = `ALC:${orderId}:${idA}:1`;
    const allocB = `ALC:${orderId}:${idB}:1`;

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
          storeId: "KITCHEN",
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 2,
          shortageQuantity: 0,
          availableAtDecision: 10,
          consumedQuantity: 0,
        },
        {
          inventoryItemId: idB,
          allocationId: allocB,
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
      name: "Flour",
      unit: "kg",
      cost: 40,
      currentStock: 10,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 10, reserved: 2, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const itemB = {
      _id: idB,
      name: "Coffee",
      unit: "kg",
      cost: 100,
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

    const order = {
      _id: orderId,
      items: [
        makeOrderItem(menuA, { station: "KITCHEN", quantity: 2 }),
        makeOrderItem(menuB, { station: "BARISTA", quantity: 1 }),
      ],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuA, ingredients: [{ inventoryItemId: idA, unit: "kg", quantity: 1 }] },
        { menuItemId: menuB, ingredients: [{ inventoryItemId: idB, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order, { trigger: "PREPARING" });

    assert.equal(result.success, true);
    assert.equal(result.consumed, 3);
    assert.equal(result.movements, 2);

    // Two gateway calls executed in deterministic order (idA:KITCHEN then idB:BARISTA)
    assert.equal(mockConn.gatewayCalls.length, 2);
    const callA = mockConn.gatewayCalls.find((c) => String(c.filter._id) === String(idA));
    const callB = mockConn.gatewayCalls.find((c) => String(c.filter._id) === String(idB));

    assert.equal(callA.update.$inc["stores.KITCHEN.onHand"], -2);
    assert.equal(callB.update.$inc["stores.BARISTA.onHand"], -1);

    // Two stock movements recorded with respective stores
    const moveA = mockConn.createdMovements.find((m) => String(m.item) === String(idA));
    const moveB = mockConn.createdMovements.find((m) => String(m.item) === String(idB));

    assert.equal(moveA.storeId, "KITCHEN");
    assert.equal(moveB.storeId, "BARISTA");
  });

  test("3. Residual hold is released through releaseStock() when consumed quantity is less than reserved", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();
    const allocId = `ALC:${orderId}:${itemId}:1`;

    // 3 kg reserved in MAIN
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
          requiredQuantity: 3,
          reservedQuantity: 3,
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
      cost: 20,
      currentStock: 10,
      reservedStock: 3,
      stores: {
        MAIN: { onHand: 10, reserved: 3, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    // Order recipe now only requires 2 kg (1 kg residual hold to release)
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 2 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order, { trigger: "PREPARING" });

    assert.equal(result.success, true);
    assert.equal(result.consumed, 2);

    // Two gateway calls: 1 to consume 2 kg from MAIN, 1 to release 1 kg from MAIN
    assert.equal(mockConn.gatewayCalls.length, 2);
    const consumeCall = mockConn.gatewayCalls.find((c) => c.update.$inc["stores.MAIN.onHand"] === -2);
    const releaseCall = mockConn.gatewayCalls.find((c) => c.update.$inc["stores.MAIN.reserved"] === -1 && !c.update.$inc["stores.MAIN.onHand"]);

    assert.ok(consumeCall, "must consume 2 kg from MAIN");
    assert.ok(releaseCall, "must release 1 kg from MAIN");
  });

  test("4. Missing or invalid storeId on a stores-enabled item fails closed with INVALID_STORE", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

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
          storeId: null, // Invalid: null on stores-enabled item!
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
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 2 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, false);
    assert.equal(result.code, "INVALID_STORE");
    assert.equal(mockConn.gatewayCalls.length, 0);
    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("5. Missing allocationId on a stores-enabled item fails closed with MISSING_ALLOCATION_ID", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: null, // Missing allocationId!
          version: 1,
          storeId: "MAIN",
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
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 2 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, false);
    assert.equal(result.code, "MISSING_ALLOCATION_ID");
    assert.equal(mockConn.gatewayCalls.length, 0);
    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("6. Duplicate invocation is idempotent and does not consume twice", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    // Already CONSUMED reservation
    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "CONSUMED",
      reservationRevision: 2,
      consumedAt: new Date(),
      items: [
        {
          inventoryItemId: itemId,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 0,
          consumedQuantity: 2,
        },
      ],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 8,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 8, reserved: 0, generation: 2 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 2 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    // Second call (e.g. from payment fallback after preparation started)
    const result = await consumeOrderInventory(mockConn, order, { trigger: "PAYMENT" });

    assert.equal(result.success, true);
    assert.equal(result.skipped, true);
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("7. Terminal RELEASED state cannot be consumed and returns skipped", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RELEASED",
      reservationRevision: 2,
      releasedAt: new Date(),
      items: [],
      operations: [],
    };

    const mockConn = setupMockConnection({ reservation, items: [] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 1 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, true);
    assert.equal(result.skipped, true);
    assert.equal(mockConn.gatewayCalls.length, 0);
  });

  test("8. Stale reservation revision rejects without consuming stock (CAS revision protection)", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1, // Stale snapshot
      items: [
        {
          inventoryItemId: itemId,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
          consumedQuantity: 0,
        },
      ],
      operations: [],
    };

    const item = {
      _id: itemId,
      name: "Salt",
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

    // Simulate CAS revision mismatch by returning null from findOneAndUpdate
    mockConn.models.InventoryReservation.findOneAndUpdate = () => ({
      lean: async () => null,
    });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 1 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, false);
    assert.equal(result.code, "RESERVATION_CONFLICT");
    assert.equal(mockConn.gatewayCalls.length, 0);
    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("9. Gateway failure aborts the transaction and rolls back earlier item consumption", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const idA = new mongoose.Types.ObjectId("111111111111111111111111");
    const idB = new mongoose.Types.ObjectId("222222222222222222222222");
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: idA,
          allocationId: `ALC:${orderId}:${idA}:1`,
          version: 1,
          storeId: "KITCHEN",
          unit: "kg",
          requiredQuantity: 1,
          reservedQuantity: 1,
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
          consumedQuantity: 0,
        },
      ],
      operations: [],
    };

    const itemA = {
      _id: idA,
      name: "Item A",
      unit: "kg",
      cost: 10,
      currentStock: 10,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 10, reserved: 1, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const itemB = {
      _id: idB,
      name: "Item B",
      unit: "kg",
      cost: 20,
      currentStock: 10,
      reservedStock: 1,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 10, reserved: 1, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    // Item B gateway call fails with modifiedCount 0 (simulates concurrent depletion or failure)
    const customItemUpdate = (filter) => {
      if (String(filter._id) === String(idB)) {
        return Promise.resolve({ modifiedCount: 0 });
      }
      return Promise.resolve({ modifiedCount: 1 });
    };

    const mockConn = setupMockConnection({ reservation, items: [itemA, itemB], customItemUpdate });

    const order = {
      _id: orderId,
      items: [
        makeOrderItem(menuId, { station: "MAIN", quantity: 1 }),
      ],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        {
          menuItemId: menuId,
          ingredients: [
            { inventoryItemId: idA, unit: "kg", quantity: 1 },
            { inventoryItemId: idB, unit: "kg", quantity: 1 },
          ],
        },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, false);
    assert.equal(result.code, "CONSUMPTION_CONFLICT");
    // Entire transaction was aborted
    assert.equal(mockConn.getSession().isAborted, true);
  });

  test("10. Legacy storeless items consume through legacy gateway contract without storeId", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    // Legacy item: storeId is null
    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: null,
          version: 1,
          storeId: null,
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 2,
          consumedQuantity: 0,
        },
      ],
      operations: [],
    };

    // Legacy item in DB: stores is null
    const item = {
      _id: itemId,
      name: "Legacy Flour",
      unit: "kg",
      cost: 30,
      currentStock: 10,
      reservedStock: 2,
      stores: null,
    };

    const mockConn = setupMockConnection({ reservation, items: [item] });

    const order = {
      _id: orderId,
      station: "MAIN",
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 2 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, true);
    assert.equal(result.consumed, 2);

    // Gateway was called with legacy filter (stores: null)
    assert.equal(mockConn.gatewayCalls.length, 1);
    const call = mockConn.gatewayCalls[0];
    assert.equal(call.filter.stores, null);
    assert.equal(call.update.$inc.currentStock, -2);
    assert.equal(call.update.$inc.reservedStock, -2);
  });

  test("11. Untracked order (NO_INVENTORY) transitions to CONSUMED with zero gateway calls", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "NO_INVENTORY",
      reservationRevision: 1,
      items: [],
      operations: [],
    };

    const mockConn = setupMockConnection({ reservation, items: [] });

    // Untracked line item with no recipes
    const order = {
      _id: orderId,
      station: "MAIN",
      items: [
        {
          itemId: menuId,
          quantity: 1,
          inventoryPolicySnapshot: "UNTRACKED",
        },
      ],
      inventoryRecipeSnapshot: null,
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, true);
    assert.equal(result.consumed, 0);
    assert.equal(result.movements, 0);
    assert.equal(mockConn.gatewayCalls.length, 0);

    const resDoc = mockConn.getReservation();
    assert.equal(resDoc.status, "CONSUMED");
  });

  test("12. Conflicting operation evidence fails closed with OPERATION_EVIDENCE_CONFLICT", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId = new mongoose.Types.ObjectId();
    const allocId = `ALC:${orderId}:${itemId}:1`;
    const opId = `OP:CONSUME:${orderId}:${allocId}:1`;

    const reservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RESERVED",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: allocId,
          version: 1,
          storeId: "MAIN",
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 2,
          consumedQuantity: 0,
        },
      ],
      operations: [
        {
          opId,
          fingerprint: "contradictory_fingerprint_value",
          type: "CONSUME",
          quantity: 999,
        },
      ],
    };

    const item = {
      _id: itemId,
      name: "Sugar",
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
      items: [makeOrderItem(menuId, { station: "MAIN", quantity: 2 })],
      inventoryRecipeSnapshot: makeRecipeSnapshot([
        { menuItemId: menuId, ingredients: [{ inventoryItemId: itemId, unit: "kg", quantity: 1 }] },
      ]),
    };

    const result = await consumeOrderInventory(mockConn, order);

    assert.equal(result.success, false);
    assert.equal(result.code, "OPERATION_EVIDENCE_CONFLICT");
    assert.equal(mockConn.getSession().isAborted, true);
  });
});
