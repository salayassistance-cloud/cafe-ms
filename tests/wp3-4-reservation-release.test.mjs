// tests/wp3-4-reservation-release.test.mjs — WP-3.4 DB-Free Test Suite
//
// Verification of Store-Aware Reservation Release Gateway Integration:
// 1. Store-enabled release invokes releaseStock with exact itemId, storeId, quantity, session
// 2. Legacy release invokes canonical gateway with storeId: null
// 3. Gateway release decrements store reserved and generation, preserving root mirror
// 4. Concurrent duplicate release attempts cannot double-release
// 5. Stale reservation revision causes fencing failure and zero balance mutations
// 6. Releases execute in deterministic lexicographical itemId:storeId order
// 7. Immutable RELEASE operations are appended with stable unique opIds and valid fingerprints
// 8. reservationRevision increments exactly once for successful release
// 9. Released reservations cannot be released again with a second stock mutation
// 10. Partial gateway failure aborts transaction and leaves no final RELEASED state
// 11. Post-preparation void pathway does not release consumed stock
// 12. Corrupt store classification/mirror fails closed
// 13. Repeated retry with same release operation identity does not create duplicate release evidence
// 14. Missing/invalid allocation evidence follows defined safe legacy boundary or fails closed

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  releaseOrderInventory,
  InventoryReservationError,
} = await import("../lib/inventoryReservationService.js");

const {
  releaseStock,
} = await import("../lib/inventoryBalanceWriter.js");

const {
  buildOperationFingerprint,
} = await import("../lib/inventoryReservationRules.js");

describe("WP-3.4 Store-Aware Reservation Release Gateway Integration", () => {
  function makeMockSession() {
    let aborted = false;
    let committed = false;
    const sessionObj = {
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
    return sessionObj;
  }

  test("1. Store-enabled release invokes releaseStock with exact itemId, storeId, quantity, session", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const storeId = "BARISTA";
    const qty = 3.5;
    const session = makeMockSession();

    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          storeId,
          reservedQuantity: qty,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
        },
      ],
      operations: [],
    };

    const releasedCalls = [];

    const mockItemDoc = {
      _id: itemId,
      name: "Espresso Beans",
      unit: "kg",
      currentStock: 10,
      reservedStock: 3.5,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 10, reserved: 3.5, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            if (
              filter.reservationRevision === reservationDoc.reservationRevision &&
              !["RELEASED", "CONSUMED", "CONSUMING"].includes(reservationDoc.status)
            ) {
              reservationDoc = {
                ...reservationDoc,
                ...update.$set,
                reservationRevision: reservationDoc.reservationRevision + (update.$inc?.reservationRevision || 0),
                operations: [
                  ...(reservationDoc.operations || []),
                  ...(update.$push?.operations?.$each || []),
                ],
              };
              return {
                lean: async () => reservationDoc,
              };
            }
            return {
              lean: async () => null,
            };
          },
        },
        InventoryItem: {
          findById: () => ({
            session: async () => mockItemDoc,
          }),
          updateOne: (filter, update, opts) => {
            releasedCalls.push({ filter, update, opts });
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: async () => session,
    };

    const res = await releaseOrderInventory(mockConn, orderId, { reason: "ORDER_CANCELLED" });

    assert.equal(res.status, "RELEASED");
    assert.equal(res.reservationRevision, 2);
    assert.equal(res.items[0].reservedQuantity, 0);
    assert.equal(releasedCalls.length, 1);
    // Verified store-aware update filter & operation
    const call = releasedCalls[0];
    assert.equal(call.filter["stores.BARISTA.reserved"].$gte, 3.5);
    assert.equal(call.update.$inc["stores.BARISTA.reserved"], -3.5);
    assert.equal(call.update.$inc.reservedStock, -3.5);
    assert.equal(session.isCommitted, true);
  });

  test("2. Legacy release invokes canonical gateway with storeId: null", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const qty = 2;
    const session = makeMockSession();

    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          storeId: null,
          reservedQuantity: qty,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
        },
      ],
      operations: [],
    };

    const releasedCalls = [];

    const mockItemDoc = {
      _id: itemId,
      name: "Legacy Napkins",
      unit: "pcs",
      currentStock: 50,
      reservedStock: 2,
      stores: null,
    };

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: reservationDoc.reservationRevision + 1,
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
          findById: () => ({
            session: async () => mockItemDoc,
          }),
          updateOne: (filter, update, opts) => {
            releasedCalls.push({ filter, update, opts });
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: async () => session,
    };

    const res = await releaseOrderInventory(mockConn, orderId);

    assert.equal(res.status, "RELEASED");
    assert.equal(releasedCalls.length, 1);
    const call = releasedCalls[0];
    assert.equal(call.filter.stores, null);
    assert.equal(call.filter.reservedStock.$gte, 2);
    assert.equal(call.update.$inc.reservedStock, -2);
    assert.equal(call.update.$inc["stores.MAIN.reserved"], undefined);
  });

  test("3. Gateway release decrements store reserved and increments generation, preserving root mirror", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    const mockItemDoc = {
      _id: itemId,
      name: "Flour",
      unit: "kg",
      currentStock: 20,
      reservedStock: 5,
      stores: {
        MAIN: { onHand: 20, reserved: 5, generation: 3 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    let capturedUpdate = null;
    const mockConn = {
      models: {
        InventoryItem: {
          findById: () => ({
            session: async () => mockItemDoc,
          }),
          updateOne: (filter, update) => {
            capturedUpdate = { filter, update };
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
    };

    await releaseStock(mockConn, {
      itemId,
      storeId: "MAIN",
      quantity: 5,
      session,
    });

    assert.ok(capturedUpdate);
    assert.equal(capturedUpdate.filter["stores.MAIN.reserved"].$gte, 5);
    assert.equal(capturedUpdate.update.$inc["stores.MAIN.reserved"], -5);
    assert.equal(capturedUpdate.update.$inc["stores.MAIN.generation"], 1);
    assert.equal(capturedUpdate.update.$inc.reservedStock, -5);
  });

  test("4. Concurrent duplicate release attempts cannot double-release (idempotent status check)", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    const alreadyReleasedDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RELEASED",
      reservationRevision: 2,
      items: [
        {
          inventoryItemId: itemId,
          storeId: "BARISTA",
          reservedQuantity: 0,
        },
      ],
      operations: [
        {
          opId: `OP:RELEASE:${orderId}:ALC:1`,
          type: "RELEASE",
        },
      ],
    };

    let releaseStockCalls = 0;
    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => alreadyReleasedDoc,
            }),
          }),
        },
        InventoryItem: {
          updateOne: () => {
            releaseStockCalls++;
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: async () => session,
    };

    const res = await releaseOrderInventory(mockConn, orderId);

    assert.equal(res.status, "RELEASED");
    assert.equal(releaseStockCalls, 0);
  });

  test("5. Stale reservation revision causes fencing failure and zero balance mutations", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    const staleDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1, // Read as 1
      items: [
        {
          inventoryItemId: itemId,
          storeId: "BARISTA",
          reservedQuantity: 4,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
        },
      ],
    };

    // Another process concurrently modified revision to 2
    const freshConcurrentlyUpdated = {
      ...staleDoc,
      reservationRevision: 2,
      status: "HELD",
    };

    let releaseStockCalls = 0;
    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: (filter) => ({
            session: () => ({
              lean: async () => {
                // If finding fresh by _id after CAS failed
                if (filter._id) return freshConcurrentlyUpdated;
                return staleDoc;
              },
            }),
          }),
          findOneAndUpdate: () => ({
            lean: async () => null, // CAS fails due to revision mismatch
          }),
        },
        InventoryItem: {
          updateOne: () => {
            releaseStockCalls++;
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: async () => session,
    };

    await assert.rejects(
      async () => {
        await releaseOrderInventory(mockConn, orderId);
      },
      (err) => {
        assert.ok(err instanceof InventoryReservationError);
        assert.equal(err.code, "RESERVATION_CONFLICT");
        assert.equal(err.status, 409);
        return true;
      }
    );

    assert.equal(releaseStockCalls, 0);
    assert.equal(session.isAborted, true);
  });

  test("6. Releases execute in deterministic lexicographical itemId:storeId order", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    // Create unordered item ids
    const idZ = new mongoose.Types.ObjectId("ffffffffffffffffffffffff");
    const idA = new mongoose.Types.ObjectId("111111111111111111111111");
    const idM = new mongoose.Types.ObjectId("888888888888888888888888");

    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        { inventoryItemId: idZ, storeId: "MAIN", reservedQuantity: 1 },
        { inventoryItemId: idA, storeId: "KITCHEN", reservedQuantity: 2 },
        { inventoryItemId: idM, storeId: "BARISTA", reservedQuantity: 3 },
        { inventoryItemId: idA, storeId: "BARISTA", reservedQuantity: 4 },
      ],
      operations: [],
    };

    const callOrder = [];

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: reservationDoc.reservationRevision + 1,
              operations: update.$push?.operations?.$each || [],
            };
            return { lean: async () => reservationDoc };
          },
        },
        InventoryItem: {
          findById: (id) => ({
            session: async () => ({
              _id: id,
              name: "Item",
              unit: "kg",
              currentStock: 30,
              reservedStock: 10,
              stores: {
                MAIN: { onHand: 10, reserved: 10, generation: 1 },
                KITCHEN: { onHand: 10, reserved: 0, generation: 1 },
                BARISTA: { onHand: 10, reserved: 0, generation: 1 },
                JEBENA: { onHand: 0, reserved: 0, generation: 0 },
              },
            }),
          }),
          updateOne: (filter) => {
            callOrder.push(filter._id.toString());
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: async () => session,
    };

    await releaseOrderInventory(mockConn, orderId);

    // Sorted keys should be:
    // 1111...:BARISTA
    // 1111...:KITCHEN
    // 8888...:BARISTA
    // ffff...:MAIN
    assert.deepEqual(callOrder, [
      idA.toString(),
      idA.toString(),
      idM.toString(),
      idZ.toString(),
    ]);
  });

  test("7. Immutable RELEASE operations are appended with stable unique opIds and valid fingerprints", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          storeId: "BARISTA",
          reservedQuantity: 5,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
        },
      ],
      operations: [],
    };

    let savedOps = [];

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            savedOps = update.$push?.$each || update.$push?.operations?.$each || [];
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              operations: [...(reservationDoc.operations || []), ...savedOps],
            };
            return { lean: async () => reservationDoc };
          },
        },
        InventoryItem: {
          findById: () => ({
            session: async () => ({
              _id: itemId,
              name: "Beans",
              unit: "kg",
              currentStock: 10,
              reservedStock: 5,
              stores: {
                MAIN: { onHand: 0, reserved: 0, generation: 0 },
                KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
                BARISTA: { onHand: 10, reserved: 5, generation: 1 },
                JEBENA: { onHand: 0, reserved: 0, generation: 0 },
              },
            }),
          }),
          updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        },
      },
      startSession: async () => session,
    };

    await releaseOrderInventory(mockConn, orderId);

    assert.equal(savedOps.length, 1);
    const op = savedOps[0];
    assert.equal(op.type, "RELEASE");
    assert.equal(op.opId, `OP:RELEASE:${orderId}:ALC:${orderId}:${itemId}:1:1`);
    assert.equal(op.quantity, 5);
    assert.equal(op.storeId, "BARISTA");

    const expectedFingerprint = buildOperationFingerprint({
      opId: op.opId,
      type: "RELEASE",
      orderId,
      allocationId: `ALC:${orderId}:${itemId}:1`,
      version: 1,
      inventoryItemId: itemId,
      storeId: "BARISTA",
      quantity: 5,
    });
    assert.equal(op.fingerprint, expectedFingerprint);
  });

  test("8. reservationRevision increments exactly once for successful release", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    let revisionRecorded = null;

    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 5,
      items: [
        {
          inventoryItemId: itemId,
          storeId: "MAIN",
          reservedQuantity: 1,
        },
      ],
      operations: [],
    };

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: reservationDoc.reservationRevision + update.$inc.reservationRevision,
            };
            revisionRecorded = reservationDoc.reservationRevision;
            return { lean: async () => reservationDoc };
          },
        },
        InventoryItem: {
          findById: () => ({
            session: async () => ({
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
            }),
          }),
          updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        },
      },
      startSession: async () => session,
    };

    const res = await releaseOrderInventory(mockConn, orderId);
    assert.equal(revisionRecorded, 6);
    assert.equal(res.reservationRevision, 6);
  });

  test("9. Released reservations cannot be released again with a second stock mutation", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    let balanceUpdates = 0;

    const reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "RELEASED",
      reservationRevision: 2,
      items: [
        {
          inventoryItemId: itemId,
          storeId: "MAIN",
          reservedQuantity: 0,
        },
      ],
    };

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
        },
        InventoryItem: {
          updateOne: () => {
            balanceUpdates++;
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: async () => session,
    };

    const res = await releaseOrderInventory(mockConn, orderId);
    assert.equal(res.status, "RELEASED");
    assert.equal(balanceUpdates, 0);
  });

  test("10. Partial gateway failure aborts transaction and leaves no final RELEASED state", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId1 = new mongoose.Types.ObjectId("111111111111111111111111");
    const itemId2 = new mongoose.Types.ObjectId("222222222222222222222222");
    const session = makeMockSession();

    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        { inventoryItemId: itemId1, storeId: "MAIN", reservedQuantity: 2 },
        { inventoryItemId: itemId2, storeId: "MAIN", reservedQuantity: 2 },
      ],
      operations: [],
    };

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: reservationDoc.reservationRevision + 1,
            };
            return { lean: async () => reservationDoc };
          },
        },
        InventoryItem: {
          findById: (id) => ({
            session: async () => ({
              _id: id,
              name: "Item",
              unit: "kg",
              currentStock: 10,
              reservedStock: 2,
              stores: {
                MAIN: { onHand: 10, reserved: 2, generation: 1 },
                KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
                BARISTA: { onHand: 0, reserved: 0, generation: 0 },
                JEBENA: { onHand: 0, reserved: 0, generation: 0 },
              },
            }),
          }),
          updateOne: (filter) => {
            // Second item fails gateway update
            if (filter._id.toString() === itemId2.toString()) {
              return Promise.resolve({ modifiedCount: 0 });
            }
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
      },
      startSession: async () => session,
    };

    await assert.rejects(
      async () => {
        await releaseOrderInventory(mockConn, orderId);
      },
      /Insufficient reserved stock/
    );

    assert.equal(session.isAborted, true);
    assert.equal(session.isCommitted, false);
  });

  test("11. Post-preparation void pathway does not release consumed stock", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const movementId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    let balanceMutations = 0;

    const consumedReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        {
          inventoryItemId: itemId,
          storeId: "KITCHEN",
          reservedQuantity: 0,
        },
      ],
      postPrepVoids: [],
    };

    const qualifyingMovement = {
      _id: movementId,
      item: itemId,
      refOrderId: orderId,
      reason: "SaleDeduction",
      quantity: 3,
      unit: "pcs",
      storeId: "KITCHEN",
      unitCost: 10,
      totalCost: 30,
    };

    let appendedVoid = false;
    const findCalls = [];
    const updateManyCalls = [];
    const auditCalls = [];

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => consumedReservation,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            if (update.$push?.voids) {
              appendedVoid = true;
            }
            return {
              lean: async () => ({
                ...consumedReservation,
                voids: [{ at: new Date() }],
              }),
            };
          },
        },
        InventoryItem: {
          updateOne: () => {
            balanceMutations++;
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
        StockMovement: {
          find: (filter) => ({
            session: (sess) => {
              findCalls.push({ filter, session: sess });
              return {
                lean: async () => [{ ...qualifyingMovement }],
              };
            },
          }),
          updateMany: (filter, update, opts) => {
            updateManyCalls.push({ filter, update, opts });
            return Promise.resolve({ modifiedCount: 1 });
          },
        },
        InventoryAudit: {
          create: async (docs, opts) => {
            auditCalls.push({ docs, opts });
            return docs;
          },
        },
      },
      model: function (name) {
        return this.models[name];
      },
      startSession: async () => session,
    };

    const res = await releaseOrderInventory(mockConn, orderId, {
      reason: "GUEST_CANCELLED_AFTER_COOKING",
      recordVoid: true,
    });

    assert.equal(balanceMutations, 0);
    assert.equal(appendedVoid, true);
    assert.ok(res.voids.length > 0);
    assert.equal(session.isCommitted, true);
    assert.equal(session.isAborted, false);

    // Verify qualifying SaleDeduction movements queried with expected order & session
    assert.equal(findCalls.length, 1);
    assert.equal(String(findCalls[0].filter.refOrderId), String(orderId));
    assert.equal(findCalls[0].filter.reason, "SaleDeduction");
    assert.equal(findCalls[0].session, session);

    // Verify SaleDeduction -> Waste reclassification with expected filter, update, and session
    assert.equal(updateManyCalls.length, 1);
    assert.equal(String(updateManyCalls[0].filter.refOrderId), String(orderId));
    assert.equal(updateManyCalls[0].filter.reason, "SaleDeduction");
    assert.equal(updateManyCalls[0].update.$set.reason, "Waste");
    assert.equal(updateManyCalls[0].update.$set.voidReason, "GUEST_CANCELLED_AFTER_COOKING");
    assert.equal(updateManyCalls[0].opts.session, session);

    // Verify central InventoryAudit(WASTE) created with order, store, and movement correlation
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].opts.session, session);
    const auditDoc = auditCalls[0].docs[0];
    assert.equal(auditDoc.action, "WASTE");
    assert.equal(String(auditDoc.item), String(itemId));
    assert.equal(auditDoc.quantityDelta, 3);
    assert.equal(String(auditDoc.correlationId), String(movementId));
    assert.match(auditDoc.reason, /GUEST_CANCELLED_AFTER_COOKING/);
    assert.ok(auditDoc.reason.includes(String(orderId)));
    assert.match(auditDoc.reason, /from store KITCHEN/);
  });

  test("12. Corrupt store classification/mirror fails closed", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          storeId: "BARISTA",
          reservedQuantity: 2,
        },
      ],
      operations: [],
    };

    // Corrupt item: sum of store onHands (8) != root currentStock (10)
    const corruptItemDoc = {
      _id: itemId,
      name: "Corrupt Milk",
      unit: "ltr",
      currentStock: 10,
      reservedStock: 2,
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 8, reserved: 2, generation: 1 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: reservationDoc.reservationRevision + 1,
            };
            return { lean: async () => reservationDoc };
          },
        },
        InventoryItem: {
          findById: () => ({
            session: async () => corruptItemDoc,
          }),
          updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        },
      },
      startSession: async () => session,
    };

    await assert.rejects(
      async () => {
        await releaseOrderInventory(mockConn, orderId);
      },
      /Mirror drift detected/
    );

    assert.equal(session.isAborted, true);
  });

  test("13. Repeated retry with same release operation identity does not create duplicate release evidence", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    const existingOpId = `OP:RELEASE:${orderId}:ALC:${orderId}:${itemId}:1:1`;
    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          storeId: "MAIN",
          reservedQuantity: 3,
          allocationId: `ALC:${orderId}:${itemId}:1`,
          version: 1,
        },
      ],
      operations: [
        {
          opId: existingOpId,
          type: "RELEASE",
          quantity: 3,
          storeId: "MAIN",
        },
      ],
    };

    let pushedOps = [];

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            pushedOps = update.$push?.operations?.$each || [];
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: reservationDoc.reservationRevision + 1,
              operations: [...(reservationDoc.operations || []), ...pushedOps],
            };
            return { lean: async () => reservationDoc };
          },
        },
        InventoryItem: {
          findById: () => ({
            session: async () => ({
              _id: itemId,
              name: "Tea",
              unit: "kg",
              currentStock: 10,
              reservedStock: 3,
              stores: {
                MAIN: { onHand: 10, reserved: 3, generation: 1 },
                KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
                BARISTA: { onHand: 0, reserved: 0, generation: 0 },
                JEBENA: { onHand: 0, reserved: 0, generation: 0 },
              },
            }),
          }),
          updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        },
      },
      startSession: async () => session,
    };

    await releaseOrderInventory(mockConn, orderId);

    // Existing opId in reservation operations should NOT be pushed again
    assert.equal(pushedOps.length, 0);
  });

  test("14. Missing/invalid allocation evidence follows defined safe legacy fallback", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const itemId = new mongoose.Types.ObjectId();
    const session = makeMockSession();

    // Legacy reservation item with no allocationId and no version
    let reservationDoc = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      status: "HELD",
      reservationRevision: 1,
      items: [
        {
          inventoryItemId: itemId,
          storeId: null,
          reservedQuantity: 1.5,
          // Missing allocationId & version
        },
      ],
      operations: [],
    };

    let savedOps = [];

    const mockConn = {
      models: {
        InventoryReservation: {
          findOne: () => ({
            session: () => ({
              lean: async () => reservationDoc,
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            savedOps = update.$push?.operations?.$each || [];
            reservationDoc = {
              ...reservationDoc,
              ...update.$set,
              reservationRevision: reservationDoc.reservationRevision + 1,
              operations: [...(reservationDoc.operations || []), ...savedOps],
            };
            return { lean: async () => reservationDoc };
          },
        },
        InventoryItem: {
          findById: () => ({
            session: async () => ({
              _id: itemId,
              name: "Legacy Salt",
              unit: "kg",
              currentStock: 10,
              reservedStock: 1.5,
              stores: null,
            }),
          }),
          updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        },
      },
      startSession: async () => session,
    };

    const res = await releaseOrderInventory(mockConn, orderId);

    assert.equal(res.status, "RELEASED");
    assert.equal(savedOps.length, 1);
    const op = savedOps[0];
    assert.equal(op.opId, `OP:RELEASE:${orderId}:${itemId}:1`);
    assert.equal(op.allocationId, itemId.toString());
    assert.equal(op.version, 1);
    assert.ok(op.fingerprint);
  });
});
