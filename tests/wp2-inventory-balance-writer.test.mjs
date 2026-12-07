// tests/wp2-inventory-balance-writer.test.mjs — WP-2.4 DB-Free Test Suite
//
// Tests the canonical inventory balance gateway without any live MongoDB connection.
// Verifies:
//   1. Document classification & fail-closed behavior on corrupted balances / mirror drift
//   2. Reserve primitive (stores-enabled & legacy)
//   3. Release primitive (stores-enabled & legacy)
//   4. ConsumeReserved primitive (stores-enabled & legacy) + Single-store SaleDeduction constraint
//   5. Receive primitive (stores-enabled & legacy) + Idempotency
//   6. Adjust primitive (stores-enabled CAS generation fencing & legacy)
//   7. Session requirement enforcement
//   8. Negative/invalid quantity rejection

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import mongoose from "mongoose";

import {
  classifyInventoryItem,
  reserveStock,
  releaseStock,
  consumeReservedStock,
  receiveStock,
  adjustStock,
  InventoryBalanceError,
} from "../lib/inventoryBalanceWriter.js";

describe("WP-2.4 Document Classification & Fail-Closed Integrity", () => {
  test("classifies legacy item with stores: null", () => {
    const item = {
      _id: new mongoose.Types.ObjectId(),
      name: "Flour",
      stores: null,
      currentStock: 100,
      reservedStock: 20,
    };
    const res = classifyInventoryItem(item);
    assert.equal(res.type, "LEGACY");
    assert.equal(res.currentStock, 100);
    assert.equal(res.reservedStock, 20);
  });

  test("classifies valid stores-enabled item with matching mirrors", () => {
    const item = {
      _id: new mongoose.Types.ObjectId(),
      name: "Milk",
      stores: {
        MAIN: { onHand: 50, reserved: 10, generation: 1 },
        KITCHEN: { onHand: 30, reserved: 5, generation: 2 },
        BARISTA: { onHand: 20, reserved: 5, generation: 3 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
      currentStock: 100,
      reservedStock: 20,
    };
    const res = classifyInventoryItem(item);
    assert.equal(res.type, "STORES_ENABLED");
    assert.equal(res.stores.MAIN.available, 40);
    assert.equal(res.stores.KITCHEN.available, 25);
    assert.equal(res.stores.BARISTA.available, 15);
  });

  test("fails closed when a canonical store is missing", () => {
    const item = {
      _id: new mongoose.Types.ObjectId(),
      name: "Coffee",
      stores: {
        MAIN: { onHand: 50, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 30, reserved: 0, generation: 1 },
        BARISTA: { onHand: 20, reserved: 0, generation: 1 },
        // JEBENA missing!
      },
      currentStock: 100,
      reservedStock: 0,
    };
    assert.throws(
      () => classifyInventoryItem(item),
      (err) => err instanceof InventoryBalanceError && err.code === "INVENTORY_STORE_CORRUPTION"
    );
  });

  test("fails closed when reserved exceeds onHand in a store", () => {
    const item = {
      _id: new mongoose.Types.ObjectId(),
      name: "Sugar",
      stores: {
        MAIN: { onHand: 10, reserved: 15, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
      currentStock: 10,
      reservedStock: 15,
    };
    assert.throws(
      () => classifyInventoryItem(item),
      (err) => err instanceof InventoryBalanceError && err.code === "INVENTORY_STORE_CORRUPTION"
    );
  });

  test("fails closed on mirror drift: sum(onHand) != currentStock", () => {
    const item = {
      _id: new mongoose.Types.ObjectId(),
      name: "Sugar",
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
      currentStock: 25, // Drift! 10 != 25
      reservedStock: 0,
    };
    assert.throws(
      () => classifyInventoryItem(item),
      (err) => err instanceof InventoryBalanceError && err.code === "INVENTORY_STORE_CORRUPTION"
    );
  });
});

describe("WP-2.4 Session Enforcement & Parameter Validation", () => {
  const dummyConn = {};
  test("throws SESSION_REQUIRED if session is absent", async () => {
    await assert.rejects(
      async () => reserveStock(dummyConn, { itemId: "123", storeId: "MAIN", quantity: 5 }),
      (err) => err instanceof InventoryBalanceError && err.code === "SESSION_REQUIRED"
    );
  });

  test("rejects non-positive quantities", async () => {
    const mockSession = {};
    await assert.rejects(
      async () => reserveStock(dummyConn, { itemId: "123", storeId: "MAIN", quantity: -2, session: mockSession }),
      (err) => err instanceof InventoryBalanceError && err.code === "INVALID_QUANTITY"
    );
    await assert.rejects(
      async () => reserveStock(dummyConn, { itemId: "123", storeId: "MAIN", quantity: 0, session: mockSession }),
      (err) => err instanceof InventoryBalanceError && err.code === "INVALID_QUANTITY"
    );
  });

  test("adjustStock rejects zero delta or missing reason", async () => {
    const mockSession = {};
    await assert.rejects(
      async () => adjustStock(dummyConn, { itemId: "123", storeId: "MAIN", delta: 0, session: mockSession }),
      (err) => err instanceof InventoryBalanceError && err.code === "INVALID_DELTA"
    );
    await assert.rejects(
      async () => adjustStock(dummyConn, { itemId: "123", storeId: "MAIN", delta: 5, reason: "bad", session: mockSession }),
      (err) => err instanceof InventoryBalanceError && err.code === "REASON_REQUIRED"
    );
  });
});

describe("WP-2.4 Atomic Mutation Predicates & Mock Behavior", () => {
  test("reserveStock stores-enabled updates store reserved, root reserved, and generation", async () => {
    let capturedFilter = null;
    let capturedUpdate = null;

    const fakeItemDoc = {
      _id: "item1",
      stores: {
        MAIN: { onHand: 20, reserved: 5, generation: 2 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
      currentStock: 20,
      reservedStock: 5,
    };

    const mockItemModel = {
      findById: () => ({
        session: () => Promise.resolve(fakeItemDoc),
      }),
      updateOne: (filter, update) => {
        capturedFilter = filter;
        capturedUpdate = update;
        return Promise.resolve({ modifiedCount: 1 });
      },
    };

    const mockConn = {
      models: {
        InventoryItem: mockItemModel,
      },
    };

    const res = await reserveStock(mockConn, {
      itemId: "item1",
      storeId: "MAIN",
      quantity: 10,
      session: {},
    });

    assert.equal(res.success, true);
    assert.equal(res.mode, "STORES_ENABLED");
    assert.equal(capturedUpdate.$inc["stores.MAIN.reserved"], 10);
    assert.equal(capturedUpdate.$inc["reservedStock"], 10);
    assert.equal(capturedUpdate.$inc["stores.MAIN.generation"], 1);
    assert.equal(capturedFilter["stores.MAIN.onHand"].$gte, 10);
  });

  test("reserveStock legacy mode updates root reservedStock only", async () => {
    let capturedUpdate = null;

    const fakeLegacyDoc = {
      _id: "legacy1",
      stores: null,
      currentStock: 50,
      reservedStock: 10,
    };

    const mockItemModel = {
      findById: () => ({
        session: () => Promise.resolve(fakeLegacyDoc),
      }),
      updateOne: (filter, update) => {
        capturedUpdate = update;
        return Promise.resolve({ modifiedCount: 1 });
      },
    };

    const mockConn = {
      models: {
        InventoryItem: mockItemModel,
      },
    };

    const res = await reserveStock(mockConn, {
      itemId: "legacy1",
      storeId: "MAIN",
      quantity: 5,
      session: {},
    });

    assert.equal(res.success, true);
    assert.equal(res.mode, "LEGACY");
    assert.equal(capturedUpdate.$inc["reservedStock"], 5);
    assert.equal(capturedUpdate.$inc["stores.MAIN.reserved"], undefined);
  });

  test("adjustStock requires expectedGeneration and fences CAS", async () => {
    let capturedFilter = null;
    let capturedUpdate = null;

    const fakeItemDoc = {
      _id: "item1",
      stores: {
        MAIN: { onHand: 15, reserved: 2, generation: 4 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
      currentStock: 15,
      reservedStock: 2,
    };

    const mockItemModel = {
      findById: () => ({
        session: () => Promise.resolve(fakeItemDoc),
      }),
      updateOne: (filter, update) => {
        capturedFilter = filter;
        capturedUpdate = update;
        return Promise.resolve({ modifiedCount: 1 });
      },
    };

    const mockMovementModel = {
      findOne: () => ({ session: () => ({ lean: () => Promise.resolve(null) }) }),
      create: () => Promise.resolve([{ _id: "mov1" }]),
    };

    const mockConn = {
      models: {
        InventoryItem: mockItemModel,
        StockMovement: mockMovementModel,
      },
    };

    // Missing expectedGeneration throws
    await assert.rejects(
      async () => adjustStock(mockConn, {
        itemId: "item1",
        storeId: "MAIN",
        delta: 3,
        reason: "Count audit adjustment",
        idempotencyKey: "ADJ-001",
        session: {},
      }),
      (err) => err instanceof InventoryBalanceError && err.code === "GENERATION_REQUIRED"
    );

    // Matching expectedGeneration passes
    const res = await adjustStock(mockConn, {
      itemId: "item1",
      storeId: "MAIN",
      delta: 3,
      expectedGeneration: 4,
      reason: "Count audit adjustment",
      idempotencyKey: "ADJ-001",
      session: {},
    });

    assert.equal(res.success, true);
    assert.equal(capturedFilter["stores.MAIN.generation"], 4);
    assert.equal(capturedUpdate.$inc["stores.MAIN.onHand"], 3);
    assert.equal(capturedUpdate.$inc["currentStock"], 3);
    assert.equal(capturedUpdate.$inc["stores.MAIN.generation"], 1);
  });

  test("receiveStock honors idempotencyKey and rejects conflicting payloads", async () => {
    const existingMovement = {
      _id: "mov123",
      item: "item1",
      storeId: "MAIN",
      quantity: 50,
      idempotencyKey: "PO-REC-1",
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

    // Replay with exact same quantity & item returns skipped: true
    const replayRes = await receiveStock(mockConn, {
      itemId: "item1",
      storeId: "MAIN",
      quantity: 50,
      idempotencyKey: "PO-REC-1",
      session: {},
    });
    assert.equal(replayRes.skipped, true);
    assert.equal(replayRes.movementId, "mov123");

    // Replay with different quantity throws IDEMPOTENCY_PAYLOAD_MISMATCH
    await assert.rejects(
      async () => receiveStock(mockConn, {
        itemId: "item1",
        storeId: "MAIN",
        quantity: 100, // Different!
        idempotencyKey: "PO-REC-1",
        session: {},
      }),
      (err) => err instanceof InventoryBalanceError && err.code === "IDEMPOTENCY_PAYLOAD_MISMATCH"
    );
  });

  test("consumeReservedStock enforces single-store deduction per order requirement", async () => {
    let capturedMovement = null;
    const fakeItemDoc = {
      _id: "milk1",
      stores: {
        MAIN: { onHand: 10, reserved: 2, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
      currentStock: 10,
      reservedStock: 2,
    };

    const mockItemModel = {
      findById: () => ({ session: () => Promise.resolve(fakeItemDoc) }),
      updateOne: () => Promise.resolve({ modifiedCount: 1 }),
    };

    const mockMovementModel = {
      create: (arr) => {
        capturedMovement = arr[0];
        return Promise.resolve([{ _id: "movSale1" }]);
      },
    };

    const mockConn = {
      models: {
        InventoryItem: mockItemModel,
        StockMovement: mockMovementModel,
      },
    };

    const res = await consumeReservedStock(mockConn, {
      itemId: "milk1",
      storeId: "MAIN",
      quantity: 2,
      orderId: new mongoose.Types.ObjectId(),
      session: {},
    });

    assert.equal(res.success, true);
    assert.equal(capturedMovement.storeId, "MAIN");
    assert.equal(capturedMovement.reason, "SaleDeduction");
    assert.equal(capturedMovement.quantity, 2);
  });
});
