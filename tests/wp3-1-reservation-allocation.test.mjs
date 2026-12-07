// tests/wp3-1-reservation-allocation.test.mjs — WP-3.1 DB-Free Test Suite
//
// Tests:
//   1. InventoryReservation schema extensions (reservationRevision, allocationEpoch, operations, items.allocationId, items.version, items.storeId)
//   2. Legacy document compatibility (null storeId, null allocationId, default revisions/epochs)
//   3. Deterministic single-store sourcing & station preference
//   4. Fallback order (MAIN -> KITCHEN -> BARISTA -> JEBENA)
//   5. Prohibition of cross-store splitting (partial hold placed ONLY in preferred store)
//   6. Allocation stickiness during edits
//   7. Allocation fingerprint & operation fingerprint determinism and tamper detection
//   8. Gateway P2-01 idempotency store check remediation

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import mongoose from "mongoose";

import {
  preferredStoreForStation,
  resolveSingleStoreSourcing,
  mintAllocationId,
  buildAllocationFingerprint,
  buildOperationFingerprint,
} from "../lib/inventoryReservationRules.js";
import {
  InventoryReservationSchema,
  RESERVATION_OPERATION_TYPES,
} from "../lib/models/InventoryReservation.js";
import {
  receiveStock,
  InventoryBalanceError,
} from "../lib/inventoryBalanceWriter.js";

describe("WP-3.1 InventoryReservation Schema Foundation", () => {
  const DummyReservation = mongoose.model("TestInventoryReservationWP31", InventoryReservationSchema);

  test("instantiates legacy reservation without new fields with default values", () => {
    const doc = new DummyReservation({
      orderId: new mongoose.Types.ObjectId(),
      status: "RESERVED",
      items: [
        {
          inventoryItemId: new mongoose.Types.ObjectId(),
          unit: "kg",
          requiredQuantity: 2,
          reservedQuantity: 2,
        },
      ],
    });

    assert.equal(doc.reservationRevision, 1);
    assert.equal(doc.allocationEpoch, 1);
    assert.deepEqual(doc.operations, []);
    assert.equal(doc.items[0].allocationId, null);
    assert.equal(doc.items[0].version, 1);
    assert.equal(doc.items[0].storeId, null);
    const err = doc.validateSync();
    assert.equal(err, undefined);
  });

  test("accepts valid store-aware items and operation history", () => {
    const itemId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const allocId = mintAllocationId(orderId, itemId, 1);

    const doc = new DummyReservation({
      orderId,
      status: "RESERVED",
      reservationRevision: 2,
      allocationEpoch: 1,
      items: [
        {
          inventoryItemId: itemId,
          allocationId: allocId,
          version: 1,
          storeId: "BARISTA",
          unit: "kg",
          requiredQuantity: 5,
          reservedQuantity: 5,
        },
      ],
      operations: [
        {
          opId: "OP:RESERVE:1",
          type: "RESERVE",
          allocationId: allocId,
          version: 1,
          inventoryItemId: itemId,
          storeId: "BARISTA",
          quantity: 5,
          fingerprint: "abc123hash",
          at: new Date(),
        },
      ],
    });

    assert.equal(doc.items[0].storeId, "BARISTA");
    assert.equal(doc.items[0].allocationId, allocId);
    assert.equal(doc.operations[0].type, "RESERVE");
    const err = doc.validateSync();
    assert.equal(err, undefined);
  });

  test("rejects invalid storeId on reservation item", () => {
    const doc = new DummyReservation({
      orderId: new mongoose.Types.ObjectId(),
      status: "RESERVED",
      items: [
        {
          inventoryItemId: new mongoose.Types.ObjectId(),
          storeId: "INVALID_STORE",
          unit: "kg",
          requiredQuantity: 1,
        },
      ],
    });

    const err = doc.validateSync();
    assert.ok(err);
    assert.ok(err.errors["items.0.storeId"]);
  });

  test("rejects invalid operation type", () => {
    const doc = new DummyReservation({
      orderId: new mongoose.Types.ObjectId(),
      status: "RESERVED",
      operations: [
        {
          opId: "OP:1",
          type: "INVALID_OP_TYPE",
          quantity: 1,
          fingerprint: "hash",
          at: new Date(),
        },
      ],
    });

    const err = doc.validateSync();
    assert.ok(err);
    assert.ok(err.errors["operations.0.type"]);
  });
});

describe("WP-3.1 Deterministic Single-Store Sourcing Engine", () => {
  test("derives preferred store from station correctly", () => {
    assert.equal(preferredStoreForStation("KITCHEN"), "KITCHEN");
    assert.equal(preferredStoreForStation("BARISTA"), "BARISTA");
    assert.equal(preferredStoreForStation("HOT_DRINK"), "JEBENA");
    assert.equal(preferredStoreForStation("RETAIL"), "MAIN");
    assert.equal(preferredStoreForStation(null), "MAIN");
  });

  test("allocates fully from preferred store when stock is sufficient", () => {
    const res = resolveSingleStoreSourcing({
      station: "KITCHEN",
      requiredQuantity: 5,
      storeAvailability: { KITCHEN: 10, BARISTA: 10, MAIN: 20 },
    });

    assert.equal(res.storeId, "KITCHEN");
    assert.equal(res.reservedQuantity, 5);
    assert.equal(res.shortageQuantity, 0);
    assert.equal(res.fullyCovered, true);
    assert.equal(res.isAlternative, false);
  });

  test("falls back to alternative store capable of full coverage (KITCHEN 3 / BARISTA 8 / req 5)", () => {
    const res = resolveSingleStoreSourcing({
      station: "KITCHEN",
      requiredQuantity: 5,
      storeAvailability: { KITCHEN: 3, BARISTA: 8, MAIN: 0, JEBENA: 0 },
    });

    assert.equal(res.storeId, "BARISTA");
    assert.equal(res.reservedQuantity, 5);
    assert.equal(res.shortageQuantity, 0);
    assert.equal(res.fullyCovered, true);
    assert.equal(res.isAlternative, true);
  });

  test("refuses to split requirement across stores when neither can fully cover (KITCHEN 3 / BARISTA 4 / req 5)", () => {
    const res = resolveSingleStoreSourcing({
      station: "KITCHEN",
      requiredQuantity: 5,
      storeAvailability: { KITCHEN: 3, BARISTA: 4, MAIN: 0, JEBENA: 0 },
    });

    // Partial hold placed ONLY in preferred store (KITCHEN 3); Barista stock is untouched
    assert.equal(res.storeId, "KITCHEN");
    assert.equal(res.reservedQuantity, 3);
    assert.equal(res.shortageQuantity, 2);
    assert.equal(res.fullyCovered, false);
    assert.equal(res.isAlternative, false);
  });

  test("preserves allocation stickiness during edits when current store can cover demand", () => {
    const res = resolveSingleStoreSourcing({
      station: "KITCHEN", // preferred is Kitchen
      requiredQuantity: 4,
      currentHoldStore: "BARISTA", // previously allocated from Barista
      storeAvailability: { KITCHEN: 10, BARISTA: 6 },
    });

    assert.equal(res.storeId, "BARISTA"); // Sticks to Barista!
    assert.equal(res.reservedQuantity, 4);
    assert.equal(res.fullyCovered, true);
  });
});

describe("WP-3.1 Fingerprint Determinism and Integrity", () => {
  test("mintAllocationId produces stable format", () => {
    assert.equal(mintAllocationId("O1", "I1", 1), "ALC:O1:I1:1");
    assert.equal(mintAllocationId("O1", "I1", 2), "ALC:O1:I1:2");
  });

  test("buildAllocationFingerprint is deterministic and binds store custody", () => {
    const items1 = [
      { inventoryItemId: "itemA", storeId: "KITCHEN", unit: "kg", reservedQuantity: 2 },
      { inventoryItemId: "itemB", storeId: "BARISTA", unit: "L", reservedQuantity: 1 },
    ];
    const items2 = [
      { inventoryItemId: "itemB", storeId: "BARISTA", unit: "L", reservedQuantity: 1 },
      { inventoryItemId: "itemA", storeId: "KITCHEN", unit: "kg", reservedQuantity: 2 },
    ];

    const fp1 = buildAllocationFingerprint("O100", items1, 1);
    const fp2 = buildAllocationFingerprint("O100", items2, 1);
    assert.equal(fp1, fp2); // Deterministic regardless of order

    // Tampering storeId changes fingerprint
    const itemsTampered = [
      { inventoryItemId: "itemA", storeId: "MAIN", unit: "kg", reservedQuantity: 2 },
      { inventoryItemId: "itemB", storeId: "BARISTA", unit: "L", reservedQuantity: 1 },
    ];
    const fpTampered = buildAllocationFingerprint("O100", itemsTampered, 1);
    assert.notEqual(fp1, fpTampered);
  });

  test("buildOperationFingerprint binds all immutable elements", () => {
    const op = {
      opId: "OP:1",
      type: "RESERVE",
      orderId: "ORD1",
      allocationId: "ALC:ORD1:ITEM1:1",
      version: 1,
      inventoryItemId: "ITEM1",
      storeId: "BARISTA",
      quantity: 5,
    };

    const fp1 = buildOperationFingerprint(op);
    assert.ok(typeof fp1 === "string" && fp1.length === 64);

    // Changing quantity changes fingerprint
    const fpDiffQty = buildOperationFingerprint({ ...op, quantity: 6 });
    assert.notEqual(fp1, fpDiffQty);

    // Changing store changes fingerprint
    const fpDiffStore = buildOperationFingerprint({ ...op, storeId: "MAIN" });
    assert.notEqual(fp1, fpDiffStore);
  });
});

describe("WP-3.1 Gateway P2-01 Remediation Verification", () => {
  test("receiveStock rejects idempotency key collision with different storeId", async () => {
    const existingMovement = {
      _id: "mov1",
      item: "item1",
      storeId: "MAIN",
      quantity: 10,
      idempotencyKey: "PO-KEY-1",
    };

    const mockMovementModel = {
      findOne: () => ({ session: () => ({ lean: () => Promise.resolve(existingMovement) }) }),
    };

    const mockConn = {
      models: {
        InventoryItem: {},
        StockMovement: mockMovementModel,
      },
    };

    // Calling receiveStock with storeId: "BARISTA" using the same idempotency key must throw IDEMPOTENCY_PAYLOAD_MISMATCH
    await assert.rejects(
      async () => receiveStock(mockConn, {
        itemId: "item1",
        storeId: "BARISTA", // Different store!
        quantity: 10,
        idempotencyKey: "PO-KEY-1",
        session: {},
      }),
      (err) => err instanceof InventoryBalanceError && err.code === "IDEMPOTENCY_PAYLOAD_MISMATCH"
    );
  });
});
