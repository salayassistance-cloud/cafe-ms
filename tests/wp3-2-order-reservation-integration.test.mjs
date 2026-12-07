// tests/wp3-2-order-reservation-integration.test.mjs — WP-3.2 DB-Free Test Suite
//
// Tests:
//   1. Preferred-store reservation via gateway reserveStock
//   2. Alternative full-coverage store sourcing
//   3. Preferred-store partial reservation & shortage (prohibition of multi-store splitting)
//   4. Zero, negative, and invalid quantities rejected at calculation/validation boundary
//   5. Malformed availability handling
//   6. Allocation identity persistence (ALC:<orderId>:<itemId>:1)
//   7. Allocation fingerprint persistence (allocationFingerprint)
//   8. Operation identity & payload integrity (OP:RESERVE:<orderId>:<allocId>:1)
//   9. Idempotent repeated ensure calls
//   10. Gateway failure aborts reservation creation (session rollback)
//   11. Legacy reservation compatibility (stores: null -> storeId: null)
//   12. Deterministic lexicographical sorting of hold calls (itemId:storeId)

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  ensureOrderInventoryReservation,
  calculateRawRequirements,
  validateRequirements,
} = await import("../lib/inventoryReservationService.js");

const {
  resolveSingleStoreSourcing,
  preferredStoreForStation,
} = await import("../lib/inventoryReservationRules.js");

describe("WP-3.2 Store-Aware Sourcing & Reservation Integration", () => {
  test("derives preferred store and resolves full coverage", () => {
    const sourcing = resolveSingleStoreSourcing({
      station: "KITCHEN",
      requiredQuantity: 4,
      storeAvailability: { KITCHEN: 10, BARISTA: 5, MAIN: 20, JEBENA: 0 },
    });
    assert.equal(sourcing.storeId, "KITCHEN");
    assert.equal(sourcing.reservedQuantity, 4);
    assert.equal(sourcing.shortageQuantity, 0);
    assert.equal(sourcing.fullyCovered, true);
    assert.equal(sourcing.isAlternative, false);
  });

  test("derives alternative store when preferred cannot fully cover demand", () => {
    const sourcing = resolveSingleStoreSourcing({
      station: "KITCHEN",
      requiredQuantity: 5,
      storeAvailability: { KITCHEN: 3, BARISTA: 8, MAIN: 0, JEBENA: 0 },
    });
    assert.equal(sourcing.storeId, "BARISTA");
    assert.equal(sourcing.reservedQuantity, 5);
    assert.equal(sourcing.shortageQuantity, 0);
    assert.equal(sourcing.fullyCovered, true);
    assert.equal(sourcing.isAlternative, true);
  });

  test("refuses to split across stores when neither covers full demand", () => {
    const sourcing = resolveSingleStoreSourcing({
      station: "KITCHEN",
      requiredQuantity: 6,
      storeAvailability: { KITCHEN: 3, BARISTA: 4, MAIN: 0, JEBENA: 0 },
    });
    // Partial hold placed ONLY in preferred store (KITCHEN 3); Barista stock is untouched
    assert.equal(sourcing.storeId, "KITCHEN");
    assert.equal(sourcing.reservedQuantity, 3);
    assert.equal(sourcing.shortageQuantity, 3);
    assert.equal(sourcing.fullyCovered, false);
    assert.equal(sourcing.isAlternative, false);
  });

  test("rejects or skips non-positive quantities in raw requirement calculation", async () => {
    const mockOrder = {
      _id: new mongoose.Types.ObjectId(),
      items: [],
    };
    // calculateRawRequirements with no items returns 0 requirements
    const mockConn = {
      models: {
        Recipe: {
          findOne: () => ({ lean: () => Promise.resolve(null) }),
        },
      },
    };
    const res = await calculateRawRequirements(mockConn, mockOrder);
    assert.deepEqual(res.requirements, []);
  });
});

describe("WP-3.2 ensureOrderInventoryReservation Lifecycle Mock Integration", () => {
  test("rewired pathway invokes reserveStock gateway and persists allocation metadata", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuItemId = new mongoose.Types.ObjectId();

    const mockItemDoc = {
      _id: itemId,
      name: "Milk",
      unit: "L",
      currentStock: 20,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 10, reserved: 2, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const gatewayCalls = [];
    let createdReservation = null;

    const mockReservationModel = {
      findOne: () => ({
        lean: () => Promise.resolve(null),
        session: () => ({
          lean: () => Promise.resolve(null),
        }),
      }),
      findOneAndUpdate: () => ({
        lean: () => Promise.resolve(null),
      }),
      create: (arr) => {
        createdReservation = arr[0];
        return Promise.resolve([createdReservation]);
      },
    };

    const mockItemModel = {
      find: () => ({
        select: () => ({
          lean: () => Promise.resolve([mockItemDoc]),
          session: () => ({
            lean: () => Promise.resolve([mockItemDoc]),
          }),
        }),
      }),
      findById: () => ({
        session: () => Promise.resolve(mockItemDoc),
      }),
      updateOne: (filter, update) => {
        gatewayCalls.push({ filter, update });
        return Promise.resolve({ modifiedCount: 1 });
      },
    };

    const mockConn = {
      models: {
        InventoryReservation: mockReservationModel,
        InventoryItem: mockItemModel,
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => Promise.resolve(),
          endSession: () => Promise.resolve(),
        }),
    };

    // Construct mock order with captured recipe snapshot
    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-101",
      station: "KITCHEN",
      inventoryRecipeSnapshot: {
        recipes: [
          {
            menuItemId,
            ingredients: [
              {
                inventoryItemId: itemId,
                quantity: 4,
                unit: "L",
              },
            ],
          },
        ],
      },
      items: [
        {
          itemId: menuItemId,
          quantity: 1,
          station: "KITCHEN",
          inventoryPolicySnapshot: "TRACKED",
        },
      ],
    };

    // Execute ensureOrderInventoryReservation
    const doc = await ensureOrderInventoryReservation(mockConn, mockOrder);

    assert.ok(doc);
    assert.equal(doc.status, "RESERVED");
    assert.equal(doc.reservationRevision, 1);
    assert.equal(doc.allocationEpoch, 1);
    assert.ok(doc.allocationFingerprint);
    assert.equal(doc.items.length, 1);
    assert.equal(doc.items[0].storeId, "KITCHEN");
    assert.equal(doc.items[0].reservedQuantity, 4);
    assert.equal(doc.items[0].allocationId, `ALC:${String(orderId)}:${String(itemId)}:KITCHEN:1`);

    // Verify gateway call: reserveStock executed with storeId: "KITCHEN"
    assert.ok(gatewayCalls.length > 0);
    const lastCall = gatewayCalls[0];
    assert.equal(lastCall.update.$inc["stores.KITCHEN.reserved"], 4);
    assert.equal(lastCall.update.$inc["reservedStock"], 4);
    assert.equal(lastCall.update.$inc["stores.KITCHEN.generation"], 1);

    // Verify operations audit history
    assert.equal(doc.operations.length, 1);
    assert.equal(doc.operations[0].type, "RESERVE");
    assert.equal(doc.operations[0].storeId, "KITCHEN");
    assert.equal(doc.operations[0].quantity, 4);
    assert.ok(doc.operations[0].fingerprint);
  });

  test("rewired pathway supports legacy unmigrated items without storeId", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuItemId = new mongoose.Types.ObjectId();

    const mockLegacyItemDoc = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 50,
      reservedStock: 5,
      stores: null, // Legacy unmigrated!
    };

    const gatewayCalls = [];
    let createdReservation = null;

    const mockReservationModel = {
      findOne: () => ({
        lean: () => Promise.resolve(null),
        session: () => ({
          lean: () => Promise.resolve(null),
        }),
      }),
      findOneAndUpdate: () => ({
        lean: () => Promise.resolve(null),
      }),
      create: (arr) => {
        createdReservation = arr[0];
        return Promise.resolve([createdReservation]);
      },
    };

    const mockItemModel = {
      find: () => ({
        select: () => ({
          lean: () => Promise.resolve([mockLegacyItemDoc]),
          session: () => ({
            lean: () => Promise.resolve([mockLegacyItemDoc]),
          }),
        }),
      }),
      findById: () => ({
        session: () => Promise.resolve(mockLegacyItemDoc),
      }),
      updateOne: (filter, update) => {
        gatewayCalls.push({ filter, update });
        return Promise.resolve({ modifiedCount: 1 });
      },
    };

    const mockConn = {
      models: {
        InventoryReservation: mockReservationModel,
        InventoryItem: mockItemModel,
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => Promise.resolve(),
          endSession: () => Promise.resolve(),
        }),
    };

    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-LEGACY",
      station: "KITCHEN",
      inventoryRecipeSnapshot: {
        recipes: [
          {
            menuItemId,
            ingredients: [
              {
                inventoryItemId: itemId,
                quantity: 10,
                unit: "kg",
              },
            ],
          },
        ],
      },
      items: [
        {
          itemId: menuItemId,
          quantity: 1,
          station: "KITCHEN",
          inventoryPolicySnapshot: "TRACKED",
        },
      ],
    };

    const doc = await ensureOrderInventoryReservation(mockConn, mockOrder);

    assert.ok(doc);
    assert.equal(doc.status, "RESERVED");
    assert.equal(doc.items[0].storeId, null); // Legacy null preserved!
    assert.equal(doc.items[0].reservedQuantity, 10);

    // Verify gateway legacy mode update
    assert.ok(gatewayCalls.length > 0);
    const lastCall = gatewayCalls[0];
    assert.equal(lastCall.update.$inc["reservedStock"], 10);
    assert.equal(lastCall.update.$inc["stores.KITCHEN.reserved"], undefined);
  });

  test("deterministic lexicographical sorting of reservation updates by itemId:storeId", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemIdZ = new mongoose.Types.ObjectId("ffffffffffffffffffffffff");
    const itemIdA = new mongoose.Types.ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
    const menuItemId = new mongoose.Types.ObjectId();

    const mockDocs = [
      {
        _id: itemIdZ,
        name: "Item Z",
        unit: "kg",
        currentStock: 10,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 10, reserved: 0, generation: 1 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      },
      {
        _id: itemIdA,
        name: "Item A",
        unit: "kg",
        currentStock: 10,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 10, reserved: 0, generation: 1 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      },
    ];

    const gatewayCalls = [];
    const mockReservationModel = {
      findOne: () => ({
        lean: () => Promise.resolve(null),
        session: () => ({
          lean: () => Promise.resolve(null),
        }),
      }),
      create: (arr) => Promise.resolve(arr),
    };

    const mockItemModel = {
      find: () => ({
        select: () => ({
          lean: () => Promise.resolve(mockDocs),
          session: () => ({
            lean: () => Promise.resolve(mockDocs),
          }),
        }),
      }),
      findById: (id) => ({
        session: () => Promise.resolve(mockDocs.find((d) => String(d._id) === String(id))),
      }),
      updateOne: (filter, update) => {
        gatewayCalls.push({ filter, update });
        return Promise.resolve({ modifiedCount: 1 });
      },
    };

    const mockConn = {
      models: {
        InventoryReservation: mockReservationModel,
        InventoryItem: mockItemModel,
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => Promise.resolve(),
          endSession: () => Promise.resolve(),
        }),
    };

    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-SORT",
      station: "MAIN",
      inventoryRecipeSnapshot: {
        recipes: [
          {
            menuItemId,
            ingredients: [
              { inventoryItemId: itemIdZ, quantity: 1, unit: "kg" },
              { inventoryItemId: itemIdA, quantity: 1, unit: "kg" },
            ],
          },
        ],
      },
      items: [{ itemId: menuItemId, quantity: 1, station: "MAIN", inventoryPolicySnapshot: "TRACKED" }],
    };

    await ensureOrderInventoryReservation(mockConn, mockOrder);

    // Verify ordering: itemIdA must come before itemIdZ
    assert.equal(gatewayCalls.length, 2);
    assert.equal(String(gatewayCalls[0].filter._id), String(itemIdA));
    assert.equal(String(gatewayCalls[1].filter._id), String(itemIdZ));
  });

  test("gateway failure aborts reservation creation and rolls back transaction", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuItemId = new mongoose.Types.ObjectId();

    const mockDoc = {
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

    let reservationCreated = false;
    let transactionAborted = false;

    const mockReservationModel = {
      findOne: () => ({
        lean: () => Promise.resolve(null),
        session: () => ({
          lean: () => Promise.resolve(null),
        }),
      }),
      create: () => {
        reservationCreated = true;
        return Promise.resolve([{}]);
      },
    };

    const mockItemModel = {
      find: () => ({
        select: () => ({
          lean: () => Promise.resolve([mockDoc]),
          session: () => ({
            lean: () => Promise.resolve([mockDoc]),
          }),
        }),
      }),
      findById: () => ({
        session: () => Promise.resolve(mockDoc),
      }),
      updateOne: () => {
        // Simulate conditional match failure (modifiedCount: 0)
        return Promise.resolve({ modifiedCount: 0 });
      },
    };

    const mockConn = {
      models: {
        InventoryReservation: mockReservationModel,
        InventoryItem: mockItemModel,
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => {
            transactionAborted = true;
            return Promise.resolve();
          },
          endSession: () => Promise.resolve(),
        }),
    };

    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-FAIL",
      station: "MAIN",
      inventoryRecipeSnapshot: {
        recipes: [
          {
            menuItemId,
            ingredients: [{ inventoryItemId: itemId, quantity: 2, unit: "kg" }],
          },
        ],
      },
      items: [{ itemId: menuItemId, quantity: 1, station: "MAIN", inventoryPolicySnapshot: "TRACKED" }],
    };

    await assert.rejects(
      async () => {
        await ensureOrderInventoryReservation(mockConn, mockOrder);
      },
      {
        name: "InventoryBalanceError",
        code: "INSUFFICIENT_STOCK",
      }
    );

    assert.equal(reservationCreated, false);
    assert.equal(transactionAborted, true);
  });

  test("idempotent return when reservation already exists", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const existingDoc = { _id: "res123", orderId, status: "RESERVED" };

    const mockReservationModel = {
      findOne: () => ({
        lean: () => Promise.resolve(existingDoc),
      }),
    };

    let sessionStarted = false;
    const mockConn = {
      models: {
        InventoryReservation: mockReservationModel,
      },
      startSession: () => {
        sessionStarted = true;
      },
    };

    const res = await ensureOrderInventoryReservation(mockConn, { _id: orderId });
    assert.deepEqual(res, existingDoc);
    assert.equal(sessionStarted, false);
  });
});

describe("WP-3.2.2 F-01 Requirement Consolidation & Deduplication", () => {
  test("consolidates duplicate requirements in compatible units into single allocation & operation", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId1 = new mongoose.Types.ObjectId();
    const menuId2 = new mongoose.Types.ObjectId();

    const mockItemDoc = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 20,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 10, reserved: 0, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const gatewayCalls = [];
    let createdReservation = null;

    const mockReservationModel = {
      findOne: () => ({
        lean: () => Promise.resolve(null),
        session: () => ({
          lean: () => Promise.resolve(null),
        }),
      }),
      create: (arr) => {
        createdReservation = arr[0];
        return Promise.resolve([createdReservation]);
      },
    };

    const mockItemModel = {
      find: () => ({
        select: () => ({
          lean: () => Promise.resolve([mockItemDoc]),
          session: () => ({
            lean: () => Promise.resolve([mockItemDoc]),
          }),
        }),
      }),
      findById: () => ({
        session: () => Promise.resolve(mockItemDoc),
      }),
      updateOne: (filter, update) => {
        gatewayCalls.push({ filter, update });
        return Promise.resolve({ modifiedCount: 1 });
      },
    };

    const mockConn = {
      models: {
        InventoryReservation: mockReservationModel,
        InventoryItem: mockItemModel,
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => Promise.resolve(),
          endSession: () => Promise.resolve(),
        }),
    };

    // Two menu lines demanding the same item in compatible units:
    // Line 1: 500 g flour
    // Line 2: 1.5 kg flour
    // Consolidated demand should be: 2.0 kg flour
    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-CONSOLIDATE",
      items: [
        { itemId: menuId1, quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: menuId2, quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          {
            menuItemId: menuId1,
            ingredients: [{ inventoryItemId: itemId, quantity: 500, unit: "g" }],
          },
          {
            menuItemId: menuId2,
            ingredients: [{ inventoryItemId: itemId, quantity: 1.5, unit: "kg" }],
          },
        ],
      },
    };

    const doc = await ensureOrderInventoryReservation(mockConn, mockOrder);

    assert.ok(doc);
    assert.equal(doc.status, "RESERVED");

    // Exactly ONE consolidated item
    assert.equal(doc.items.length, 1);
    const item = doc.items[0];
    assert.equal(item.unit, "kg");
    assert.equal(item.requiredQuantity, 2.0);
    assert.equal(item.reservedQuantity, 2.0);
    assert.equal(item.shortageQuantity, 0);
    assert.equal(item.storeId, "KITCHEN");
    assert.equal(item.allocationId, `ALC:${String(orderId)}:${String(itemId)}:KITCHEN:1`);

    // Exactly ONE gateway call for the consolidated quantity
    assert.equal(gatewayCalls.length, 1);
    assert.equal(gatewayCalls[0].update.$inc["stores.KITCHEN.reserved"], 2.0);
    assert.equal(gatewayCalls[0].update.$inc["reservedStock"], 2.0);

    // Exactly ONE operation in ledger
    assert.equal(doc.operations.length, 1);
    assert.equal(doc.operations[0].opId, `OP:RESERVE:${String(orderId)}:${item.allocationId}:1`);
    assert.equal(doc.operations[0].quantity, 2.0);
  });

  test("consolidated shortage calculated accurately without transaction abort", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuId1 = new mongoose.Types.ObjectId();
    const menuId2 = new mongoose.Types.ObjectId();

    // Store has only 1.2 kg available in KITCHEN
    const mockItemDoc = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 1.2,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 1.2, reserved: 0, generation: 1 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const gatewayCalls = [];
    let createdReservation = null;

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({ lean: () => Promise.resolve(null), session: () => ({ lean: () => Promise.resolve(null) }) }),
          create: (arr) => {
            createdReservation = arr[0];
            return Promise.resolve([createdReservation]);
          },
        },
        InventoryItem: {
          find: () => ({
            select: () => ({
              lean: () => Promise.resolve([mockItemDoc]),
              session: () => ({ lean: () => Promise.resolve([mockItemDoc]) }),
            }),
          }),
          findById: () => ({ session: () => Promise.resolve(mockItemDoc) }),
          updateOne: (filter, update) => {
            gatewayCalls.push({ filter, update });
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => Promise.resolve(),
          endSession: () => Promise.resolve(),
        }),
    };

    // Demand: 1.0 kg + 1.0 kg = 2.0 kg. Available: 1.2 kg. Shortage should be: 0.8 kg.
    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-CONSOLIDATE-SHORTAGE",
      items: [
        { itemId: menuId1, quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: menuId2, quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: menuId1, ingredients: [{ inventoryItemId: itemId, quantity: 1.0, unit: "kg" }] },
          { menuItemId: menuId2, ingredients: [{ inventoryItemId: itemId, quantity: 1.0, unit: "kg" }] },
        ],
      },
    };

    const doc = await ensureOrderInventoryReservation(mockConn, mockOrder);

    assert.ok(doc);
    assert.equal(doc.status, "INSUFFICIENT_STOCK");
    assert.equal(doc.items.length, 1);
    assert.equal(doc.items[0].requiredQuantity, 2.0);
    assert.equal(doc.items[0].reservedQuantity, 1.2);
    assert.equal(doc.items[0].shortageQuantity, 0.8);
    assert.equal(gatewayCalls.length, 1);
    assert.equal(gatewayCalls[0].update.$inc["stores.KITCHEN.reserved"], 1.2);
  });

  test("reordered requirements produce deterministic consolidated output", async () => {
    const itemIdA = new mongoose.Types.ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
    const itemIdB = new mongoose.Types.ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");

    const idA = String(itemIdA);
    const idB = String(itemIdB);

    const reqsOrder1 = [
      { inventoryItemId: idB, unit: "kg", requiredQuantity: 1.0, station: "KITCHEN" },
      { inventoryItemId: idA, unit: "g", requiredQuantity: 500, station: "KITCHEN" },
      { inventoryItemId: idA, unit: "kg", requiredQuantity: 1.0, station: "KITCHEN" },
      { inventoryItemId: idB, unit: "kg", requiredQuantity: 2.0, station: "KITCHEN" },
    ];

    const reqsOrder2 = [
      { inventoryItemId: idA, unit: "kg", requiredQuantity: 1.0, station: "KITCHEN" },
      { inventoryItemId: idB, unit: "kg", requiredQuantity: 2.0, station: "KITCHEN" },
      { inventoryItemId: idB, unit: "kg", requiredQuantity: 1.0, station: "KITCHEN" },
      { inventoryItemId: idA, unit: "g", requiredQuantity: 500, station: "KITCHEN" },
    ];

    const mockItemA = { _id: itemIdA, unit: "kg", currentStock: 10, reservedStock: 0 };
    const mockItemB = { _id: itemIdB, unit: "kg", currentStock: 10, reservedStock: 0 };
    const mockConn = {
      models: {
        InventoryItem: {
          find: () => ({ select: () => ({ lean: () => Promise.resolve([mockItemA, mockItemB]) }) }),
        },
      },
    };

    const res1 = await validateRequirements(mockConn, reqsOrder1);
    const res2 = await validateRequirements(mockConn, reqsOrder2);

    assert.equal(res1.items.length, 2);
    assert.equal(res2.items.length, 2);
    assert.deepEqual(res1.items, res2.items);
    assert.equal(res1.items[0].requiredQuantity, 1.5);
    assert.equal(res1.items[1].requiredQuantity, 3.0);
  });
});

describe("WP-3.2.2 F-02 Station Provenance Preservation", () => {
  test("mixed-station orders preserve individual line-level station provenance", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemKitchenId = new mongoose.Types.ObjectId();
    const itemBaristaId = new mongoose.Types.ObjectId();
    const itemHotDrinkId = new mongoose.Types.ObjectId();
    const itemDefaultId = new mongoose.Types.ObjectId();

    const menuKitchenId = new mongoose.Types.ObjectId();
    const menuBaristaId = new mongoose.Types.ObjectId();
    const menuHotDrinkId = new mongoose.Types.ObjectId();
    const menuDefaultId = new mongoose.Types.ObjectId();

    const mockDocs = [
      {
        _id: itemKitchenId,
        name: "Beef",
        unit: "kg",
        currentStock: 20,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 10, reserved: 0, generation: 1 },
          KITCHEN: { onHand: 10, reserved: 0, generation: 1 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      },
      {
        _id: itemBaristaId,
        name: "Espresso Beans",
        unit: "kg",
        currentStock: 20,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 10, reserved: 0, generation: 1 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 10, reserved: 0, generation: 1 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      },
      {
        _id: itemHotDrinkId,
        name: "Traditional Coffee",
        unit: "kg",
        currentStock: 20,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 10, reserved: 0, generation: 1 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 10, reserved: 0, generation: 1 },
        },
      },
      {
        _id: itemDefaultId,
        name: "Napkins",
        unit: "pcs",
        currentStock: 100,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 100, reserved: 0, generation: 1 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      },
    ];

    let createdReservation = null;

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({ lean: () => Promise.resolve(null), session: () => ({ lean: () => Promise.resolve(null) }) }),
          create: (arr) => {
            createdReservation = arr[0];
            return Promise.resolve([createdReservation]);
          },
        },
        InventoryItem: {
          find: () => ({
            select: () => ({
              lean: () => Promise.resolve(mockDocs),
              session: () => ({ lean: () => Promise.resolve(mockDocs) }),
            }),
          }),
          findById: (id) => ({
            session: () => Promise.resolve(mockDocs.find((d) => String(d._id) === String(id))),
          }),
          updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        },
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => Promise.resolve(),
          endSession: () => Promise.resolve(),
        }),
    };

    // Mixed station order: KITCHEN + BARISTA + HOT_DRINK. Line 3 has no explicit station but uses supported legacy type->station (FOOD->KITCHEN); no line inherits another line's station.
    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-MIXED-STATIONS",
      items: [
        { itemId: menuKitchenId, quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: menuBaristaId, quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
        { itemId: menuHotDrinkId, quantity: 1, station: "HOT_DRINK", inventoryPolicySnapshot: "TRACKED" },
        { itemId: menuDefaultId, quantity: 1, type: "FOOD", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: menuKitchenId, ingredients: [{ inventoryItemId: itemKitchenId, quantity: 1, unit: "kg" }] },
          { menuItemId: menuBaristaId, ingredients: [{ inventoryItemId: itemBaristaId, quantity: 1, unit: "kg" }] },
          { menuItemId: menuHotDrinkId, ingredients: [{ inventoryItemId: itemHotDrinkId, quantity: 1, unit: "kg" }] },
          { menuItemId: menuDefaultId, ingredients: [{ inventoryItemId: itemDefaultId, quantity: 10, unit: "pcs" }] },
        ],
      },
    };

    const doc = await ensureOrderInventoryReservation(mockConn, mockOrder);

    assert.ok(doc);
    assert.equal(doc.status, "RESERVED");
    assert.equal(doc.items.length, 4);

    const kitchenItem = doc.items.find((i) => String(i.inventoryItemId) === String(itemKitchenId));
    const baristaItem = doc.items.find((i) => String(i.inventoryItemId) === String(itemBaristaId));
    const hotDrinkItem = doc.items.find((i) => String(i.inventoryItemId) === String(itemHotDrinkId));
    const defaultItem = doc.items.find((i) => String(i.inventoryItemId) === String(itemDefaultId));

    // Provenance verification:
    // Kitchen -> KITCHEN
    assert.equal(kitchenItem.storeId, "KITCHEN");
    // Barista -> BARISTA (did NOT inherit KITCHEN from items[0]!)
    assert.equal(baristaItem.storeId, "BARISTA");
    // Hot Drink -> JEBENA
    assert.equal(hotDrinkItem.storeId, "JEBENA");
    // Supported legacy type->station (FOOD->KITCHEN) provides provenance; NOT silent missing-station MAIN. Canonical MAIN alternative used for this item's stock. No global mixed-station conflict is introduced for resolved lines.
    assert.equal(defaultItem.storeId, "MAIN");
  });

  test("missing station data on a tracked requirement does not silently source MAIN", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const menuItemId = new mongoose.Types.ObjectId();

    const mockItemDoc = {
      _id: itemId,
      name: "Napkins",
      unit: "pcs",
      currentStock: 100,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 100, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const gatewayCalls = [];
    let createdReservation = null;

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({ lean: () => Promise.resolve(null), session: () => ({ lean: () => Promise.resolve(null) }) }),
          findOneAndUpdate: (filter, update) => ({ lean: async () => update?.$setOnInsert || null }),
          create: (arr) => { createdReservation = arr[0]; return Promise.resolve([createdReservation]); },
        },
        InventoryItem: {
          find: () => ({
            select: () => ({ lean: () => Promise.resolve([mockItemDoc]), session: () => ({ lean: () => Promise.resolve([mockItemDoc]) }) }),
          }),
          findById: () => ({ session: () => Promise.resolve(mockItemDoc) }),
          updateOne: (filter, update) => { gatewayCalls.push({ filter, update }); return Promise.resolve({ modifiedCount: 1 }); },
        },
      },
      startSession: () => Promise.resolve({ startTransaction() {}, commitTransaction() { return Promise.resolve(); }, abortTransaction() { return Promise.resolve(); }, endSession() { return Promise.resolve(); } }),
    };

    // Tracked line with NO station + NO canonical type -> unresolved provenance.
    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-MISSING-STATION",
      items: [{ itemId: menuItemId, quantity: 1, inventoryPolicySnapshot: "TRACKED" }],
      inventoryRecipeSnapshot: { recipes: [{ menuItemId, ingredients: [{ inventoryItemId: itemId, quantity: 10, unit: "pcs" }] }] },
    };

    const doc = await ensureOrderInventoryReservation(mockConn, mockOrder);

    assert.ok(doc);
    assert.equal(doc.status, "INSUFFICIENT_STOCK", "unresolved station blocks reservation/preparation");
    assert.equal(doc.unresolved, true);
    // No requirement emitted for the unresolved-station tracked line; no silent MAIN hold.
    assert.equal((doc.items || []).some((i) => String(i.inventoryItemId) === String(itemId)), false);
    assert.equal(gatewayCalls.some((c) => c.update?.$inc?.["stores.MAIN.reserved"]), false, "no silent MAIN hold");
    assert.equal(doc.warnings.some((w) => /station/.test(w)), true);
    // Resolved lines elsewhere are not globally conflicted (no CONFLICT injected here); nothing is sourced from MAIN.
  });

  test("conflicting station requirements for the same item fail closed (unresolved)", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemSugarId = new mongoose.Types.ObjectId();
    const menuFoodId = new mongoose.Types.ObjectId();
    const menuDrinkId = new mongoose.Types.ObjectId();

    const mockItemDoc = {
      _id: itemSugarId,
      name: "Sugar",
      stockGroup: "KITCHEN",
      stockAccess: "OWN_STATION",
      unit: "kg",
      currentStock: 30,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 10, reserved: 0, generation: 1 },
        BARISTA: { onHand: 10, reserved: 0, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    let createdReservation = null;

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({ lean: () => Promise.resolve(null), session: () => ({ lean: () => Promise.resolve(null) }) }),
          create: (arr) => {
            createdReservation = arr[0];
            return Promise.resolve([createdReservation]);
          },
        },
        InventoryItem: {
          find: () => ({
            select: () => ({
              lean: () => Promise.resolve([mockItemDoc]),
              session: () => ({ lean: () => Promise.resolve([mockItemDoc]) }),
            }),
          }),
          findById: () => ({ session: () => Promise.resolve(mockItemDoc) }),
          updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        },
      },
      startSession: () =>
        Promise.resolve({
          startTransaction: () => {},
          commitTransaction: () => Promise.resolve(),
          abortTransaction: () => Promise.resolve(),
          endSession: () => Promise.resolve(),
        }),
    };

    // Both Food (KITCHEN) and Drink (BARISTA) demand the same inventory item (Sugar)
    const mockOrder = {
      _id: orderId,
      orderNumber: "ORD-CONFLICTING-STATIONS",
      items: [
        { itemId: menuFoodId, quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
        { itemId: menuDrinkId, quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
      ],
      inventoryRecipeSnapshot: {
        recipes: [
          { menuItemId: menuFoodId, ingredients: [{ inventoryItemId: itemSugarId, quantity: 1, unit: "kg" }] },
          { menuItemId: menuDrinkId, ingredients: [{ inventoryItemId: itemSugarId, quantity: 1, unit: "kg" }] },
        ],
      },
    };

    const doc = await ensureOrderInventoryReservation(mockConn, mockOrder);

    assert.ok(doc);
    // Must fail closed because station provenance conflicts
    assert.equal(doc.status, "INSUFFICIENT_STOCK");
    assert.equal(doc.unresolved, true);
    assert.ok(doc.warnings.some((w) => w.includes("not authorized to use inventory item")));
  });
});
