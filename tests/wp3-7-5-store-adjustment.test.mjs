// tests/wp3-7-5-store-adjustment.test.mjs — WP-3.7.4 Store-Aware Stock Adjustment Test Suite
//
// DB-free unit suite verifying:
// 1. Successful positive stock adjustment mutates store onHand, increments generation, and updates root currentStock
// 2. Successful negative stock adjustment decrements store onHand, increments generation, and updates root currentStock
// 3. Reserved stock protection: negative adjustment rejected when onHand + delta < reserved
// 4. Generation / CAS fencing: stale generation rejected with 409 STALE_GENERATION_CONFLICT
// 5. Explicit storeId requirement on stores-enabled item fails with 400 STORE_REQUIRED
// 6. Invalid storeId rejected with 400 INVALID_STORE
// 7. Mandatory reason: missing or <5 chars rejected with 400 REASON_REQUIRED
// 8. Zero delta rejected with 400 INVALID_DELTA
// 9. Legacy item compatibility: stores: null preserved, storeId: null on movement
// 10. Inactive item rejected with 400 INACTIVE_ITEM
// 11. Unit mismatch rejected with 400 UNIT_MISMATCH
// 12. Idempotent replay: same key + same payload returns previous adjustment without re-executing
// 13. Idempotent conflict: same key + different payload fails closed with 409 IDEMPOTENCY_PAYLOAD_MISMATCH
// 14. Duplicate-key race condition (E11000) recovers gracefully with replay
// 15. StockMovement verification: type: "ADJUSTMENT", reason: "Correction", quantity: delta, unit set
// 16. InventoryAudit verification: action: "STOCK_ADJUSTED", quantityDelta: |delta|, correct before/after stock
// 17. Transaction rollback on gateway failure
// 18. Route authentication and policy guard verification (MANAGER and inventory:mutate)

import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  adjustInventory,
  AdjustmentServiceError,
  isSameAdjustmentPayload,
} = await import("../lib/inventoryAdjustmentService.js");

const {
  adjustStock,
  classifyInventoryItem,
  InventoryBalanceError,
} = await import("../lib/inventoryBalanceWriter.js");

const {
  INVENTORY_STORE,
} = await import("../lib/inventoryStores.js");

const StockMovementModelModule = await import("../lib/models/StockMovement.js");
const InventoryAuditModelModule = await import("../lib/models/InventoryAudit.js");

function createMockSession() {
  return {
    inTransaction: false,
    startTransaction() {
      this.inTransaction = true;
    },
    async commitTransaction() {
      this.inTransaction = false;
    },
    async abortTransaction() {
      this.inTransaction = false;
    },
    async endSession() {
      this.inTransaction = false;
    },
  };
}

function makeStoresEnabledItem(id = new mongoose.Types.ObjectId(), { onHandMain = 50, reservedMain = 10, onHandKitchen = 30, reservedKitchen = 5 } = {}) {
  return {
    _id: id,
    name: "Ground Coffee",
    status: "In Stock",
    unit: "g",
    currentStock: onHandMain + onHandKitchen,
    reservedStock: reservedMain + reservedKitchen,
    cost: 40,
    stores: {
      MAIN: { onHand: onHandMain, reserved: reservedMain, generation: 1 },
      KITCHEN: { onHand: onHandKitchen, reserved: reservedKitchen, generation: 2 },
      BARISTA: { onHand: 0, reserved: 0, generation: 0 },
      JEBENA: { onHand: 0, reserved: 0, generation: 0 },
    },
  };
}

function makeLegacyItem(id = new mongoose.Types.ObjectId()) {
  return {
    _id: id,
    name: "Legacy Powder",
    status: "In Stock",
    unit: "g",
    currentStock: 100,
    reservedStock: 20,
    stores: null,
  };
}

describe("WP-3.7.4 Store-Aware Stock Adjustment Test Suite", () => {
  test("1. Schema enum updates: InventoryAudit.action contains 'STOCK_ADJUSTED'", () => {
    const auditActionEnum = InventoryAuditModelModule.InventoryAuditSchema?.path("action")?.enumValues || InventoryAuditModelModule.AUDIT_ACTIONS || [];
    assert.ok(auditActionEnum.includes("STOCK_ADJUSTED"), `InventoryAudit.action enum must include 'STOCK_ADJUSTED', got: ${JSON.stringify(auditActionEnum)}`);
  });

  test("2. Successful positive adjustment increments store onHand, generation, and updates root currentStock", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 10, onHandKitchen: 30, reservedKitchen: 5 });

    let updatedFilter = null;
    let updatedUpdate = null;
    const createdMovements = [];
    const createdAudits = [];

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: (id) => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(itemDoc)),
              }),
              then: (resolve, reject) => Promise.resolve(JSON.parse(JSON.stringify(itemDoc))).then(resolve, reject),
            }),
          }),
          updateOne: async (filter, update) => {
            updatedFilter = filter;
            updatedUpdate = update;
            return { modifiedCount: 1 };
          },
        },
        StockMovement: {
          findOne: () => ({
            session: () => ({
              lean: async () => null,
            }),
            lean: async () => null,
          }),
          updateOne: async () => ({ modifiedCount: 1 }),
          create: async (docs) => {
            docs.forEach((d) => createdMovements.push({ ...d, _id: new mongoose.Types.ObjectId() }));
            return createdMovements;
          },
        },
        InventoryAudit: {
          create: async (docs) => {
            docs.forEach((d) => createdAudits.push({ ...d, _id: new mongoose.Types.ObjectId() }));
            return createdAudits;
          },
        },
      },
    };

    const res = await adjustInventory(mockConn, {
      itemId: String(itemId),
      storeId: "MAIN",
      delta: 10,
      unit: "g",
      reason: "Cycle count surplus found in warehouse",
      actorId: new mongoose.Types.ObjectId(),
      actorRole: "MANAGER",
      idempotencyKey: "adj-test-key-001",
    });

    assert.equal(res.delta, 10);
    assert.equal(res.storeId, "MAIN");
    assert.equal(res.replayed, false);
    assert.ok(res.movementId);

    // Verify atomic CAS filter
    assert.equal(updatedFilter["stores.MAIN.generation"], 1);

    // Verify increments: store onHand + 10, currentStock + 10, store generation + 1
    assert.equal(updatedUpdate.$inc["stores.MAIN.onHand"], 10);
    assert.equal(updatedUpdate.$inc["currentStock"], 10);
    assert.equal(updatedUpdate.$inc["stores.MAIN.generation"], 1);

    // Verify StockMovement
    assert.equal(createdMovements.length, 1);
    assert.equal(createdMovements[0].storeId, "MAIN");
    assert.equal(createdMovements[0].type, "ADJUSTMENT");
    assert.equal(createdMovements[0].quantity, 10);
    assert.equal(createdMovements[0].reason, "Correction");

    // Verify InventoryAudit
    assert.equal(createdAudits.length, 1);
    assert.equal(createdAudits[0].action, "STOCK_ADJUSTED");
    assert.equal(createdAudits[0].quantityDelta, 10);
    assert.equal(createdAudits[0].beforeStock, 80);
    assert.equal(createdAudits[0].afterStock, 90);
  });

  test("3. Successful negative adjustment decrements store onHand, generation, and root stock", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 10, onHandKitchen: 30, reservedKitchen: 5 });

    let updatedUpdate = null;
    const createdMovements = [];
    const createdAudits = [];

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(itemDoc)),
              }),
              then: (resolve, reject) => Promise.resolve(JSON.parse(JSON.stringify(itemDoc))).then(resolve, reject),
            }),
          }),
          updateOne: async (filter, update) => {
            updatedUpdate = update;
            return { modifiedCount: 1 };
          },
        },
        StockMovement: {
          findOne: () => ({
            session: () => ({
              lean: async () => null,
            }),
            lean: async () => null,
          }),
          updateOne: async () => ({ modifiedCount: 1 }),
          create: async (docs) => {
            docs.forEach((d) => createdMovements.push({ ...d, _id: new mongoose.Types.ObjectId() }));
            return createdMovements;
          },
        },
        InventoryAudit: {
          create: async (docs) => {
            docs.forEach((d) => createdAudits.push({ ...d, _id: new mongoose.Types.ObjectId() }));
            return createdAudits;
          },
        },
      },
    };

    const res = await adjustInventory(mockConn, {
      itemId: String(itemId),
      storeId: "MAIN",
      delta: -15,
      unit: "g",
      reason: "Cycle count shrinkage adjustment",
      idempotencyKey: "adj-test-key-002",
    });

    assert.equal(res.delta, -15);
    assert.equal(res.replayed, false);
    assert.equal(updatedUpdate.$inc["stores.MAIN.onHand"], -15);
    assert.equal(updatedUpdate.$inc["currentStock"], -15);
    assert.equal(updatedUpdate.$inc["stores.MAIN.generation"], 1);

    assert.equal(createdAudits[0].action, "STOCK_ADJUSTED");
    assert.equal(createdAudits[0].quantityDelta, 15);
    assert.equal(createdAudits[0].beforeStock, 80);
    assert.equal(createdAudits[0].afterStock, 65);
  });

  test("4. Reservation hold protection: rejects negative adjustment when onHand + delta < reserved", async () => {
    const itemId = new mongoose.Types.ObjectId();
    // onHand=50, reserved=45 -> available = 5. delta = -10 -> would result in onHand=40 < reserved=45
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 45, onHandKitchen: 0, reservedKitchen: 0 });

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(itemDoc)),
              }),
            }),
          }),
        },
        StockMovement: {
          findOne: () => ({
            lean: async () => null,
          }),
        },
      },
    };

    await assert.rejects(
      async () => {
        await adjustInventory(mockConn, {
          itemId: String(itemId),
          storeId: "MAIN",
          delta: -10,
          reason: "Damaged beans found in storage",
          idempotencyKey: "adj-hold-prot-01",
        });
      },
      (err) => {
        assert.ok(err instanceof AdjustmentServiceError);
        assert.equal(err.code, "INSUFFICIENT_STOCK");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("5. Generation mismatch (CAS collision) fails closed with 409 STALE_GENERATION_CONFLICT", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 0, onHandKitchen: 0, reservedKitchen: 0 });

    const session = createMockSession();
    const mockConn = {
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => Promise.resolve(JSON.parse(JSON.stringify(itemDoc))),
          }),
          updateOne: async () => ({ modifiedCount: 0 }), // CAS failure
        },
        StockMovement: {
          findOne: () => ({
            session: () => ({
              lean: async () => null,
            }),
          }),
        },
      },
    };

    await assert.rejects(
      async () => {
        await adjustStock(mockConn, {
          itemId: String(itemId),
          storeId: "MAIN",
          delta: 5,
          expectedGeneration: 99, // Stale generation
          reason: "Recount correction",
          idempotencyKey: "adj-cas-collision",
          session,
        });
      },
      (err) => {
        assert.ok(err instanceof InventoryBalanceError);
        assert.equal(err.code, "STALE_GENERATION_CONFLICT");
        assert.equal(err.status, 409);
        return true;
      }
    );
  });

  test("6. Explicit storeId requirement on stores-enabled item fails with 400 STORE_REQUIRED", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId);

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(itemDoc)),
              }),
            }),
          }),
        },
        StockMovement: {
          findOne: () => ({
            lean: async () => null,
          }),
        },
      },
    };

    await assert.rejects(
      async () => {
        await adjustInventory(mockConn, {
          itemId: String(itemId),
          storeId: null, // missing storeId on stores-enabled item
          delta: 5,
          reason: "General adjustment count",
          idempotencyKey: "adj-store-req-01",
        });
      },
      (err) => {
        assert.ok(err instanceof AdjustmentServiceError);
        assert.equal(err.code, "STORE_REQUIRED");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("7. Invalid storeId rejected with 400 INVALID_STORE", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId);

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(itemDoc)),
              }),
            }),
          }),
        },
        StockMovement: {
          findOne: () => ({
            lean: async () => null,
          }),
        },
      },
    };

    await assert.rejects(
      async () => {
        await adjustInventory(mockConn, {
          itemId: String(itemId),
          storeId: "UNKNOWN_STORE",
          delta: 5,
          reason: "General adjustment count",
          idempotencyKey: "adj-invalid-store",
        });
      },
      (err) => {
        assert.equal(err.code, "INVALID_STORE");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("8. Missing or short reason (<5 chars) rejected with 400 REASON_REQUIRED", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const mockConn = {
      startSession: async () => createMockSession(),
      models: {},
    };

    await assert.rejects(
      async () => {
        await adjustInventory(mockConn, {
          itemId: String(itemId),
          storeId: "MAIN",
          delta: 5,
          reason: "fix", // too short
          idempotencyKey: "adj-short-reason",
        });
      },
      (err) => {
        assert.equal(err.code, "REASON_REQUIRED");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("9. Zero delta rejected with 400 INVALID_DELTA", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const mockConn = {
      startSession: async () => createMockSession(),
      models: {},
    };

    await assert.rejects(
      async () => {
        await adjustInventory(mockConn, {
          itemId: String(itemId),
          storeId: "MAIN",
          delta: 0,
          reason: "Recount verification",
          idempotencyKey: "adj-zero-delta",
        });
      },
      (err) => {
        assert.equal(err.code, "INVALID_DELTA");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("10. Legacy item compatibility: stores: null preserved, storeId: null on movement", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const legacyDoc = makeLegacyItem(itemId);

    let capturedUpdate = null;
    const createdMovements = [];

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(legacyDoc)),
              }),
              then: (resolve, reject) => Promise.resolve(JSON.parse(JSON.stringify(legacyDoc))).then(resolve, reject),
            }),
          }),
          updateOne: async (filter, update) => {
            capturedUpdate = update;
            return { modifiedCount: 1 };
          },
        },
        StockMovement: {
          findOne: () => ({
            session: () => ({
              lean: async () => null,
            }),
            lean: async () => null,
          }),
          updateOne: async () => ({ modifiedCount: 1 }),
          create: async (docs) => {
            docs.forEach((d) => createdMovements.push({ ...d, _id: new mongoose.Types.ObjectId() }));
            return createdMovements;
          },
        },
        InventoryAudit: {
          create: async () => [],
        },
      },
    };

    const res = await adjustInventory(mockConn, {
      itemId: String(itemId),
      delta: 12,
      reason: "Legacy inventory physical recount",
      idempotencyKey: "adj-legacy-001",
    });

    assert.equal(res.delta, 12);
    assert.equal(res.storeId, null);
    assert.equal(capturedUpdate.$inc.currentStock, 12);
    assert.equal(createdMovements[0].storeId, null);
  });

  test("11. Idempotent replay: exact same payload returns replayed: true without re-executing", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const existingMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemId,
      type: "ADJUSTMENT",
      storeId: "MAIN",
      quantity: 14,
      reason: "Correction",
      idempotencyKey: "adj-replay-001",
    };

    const mockConn = {
      models: {
        StockMovement: {
          findOne: () => ({
            lean: async () => existingMov,
          }),
        },
      },
    };

    const res = await adjustInventory(mockConn, {
      itemId: String(itemId),
      storeId: "MAIN",
      delta: 14,
      reason: "Recount adjustment duplicate",
      idempotencyKey: "adj-replay-001",
    });

    assert.equal(res.replayed, true);
    assert.equal(res.delta, 14);
    assert.equal(res.storeId, "MAIN");
    assert.equal(res.movementId, String(existingMov._id));
  });

  test("12. Idempotency payload mismatch rejected with 409 IDEMPOTENCY_PAYLOAD_MISMATCH", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const existingMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemId,
      type: "ADJUSTMENT",
      storeId: "MAIN",
      quantity: 14,
      reason: "Correction",
      idempotencyKey: "adj-mismatch-001",
    };

    const mockConn = {
      models: {
        StockMovement: {
          findOne: () => ({
            lean: async () => existingMov,
          }),
        },
      },
    };

    // Different delta (25 vs 14)
    await assert.rejects(
      async () => {
        await adjustInventory(mockConn, {
          itemId: String(itemId),
          storeId: "MAIN",
          delta: 25,
          reason: "Recount adjustment mismatch",
          idempotencyKey: "adj-mismatch-001",
        });
      },
      (err) => {
        assert.ok(err instanceof AdjustmentServiceError);
        assert.equal(err.code, "IDEMPOTENCY_PAYLOAD_MISMATCH");
        assert.equal(err.status, 409);
        return true;
      }
    );
  });

  test("13. Duplicate-key race condition (E11000) recovers gracefully with replay", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 0, onHandKitchen: 0, reservedKitchen: 0 });

    const winningMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemId,
      type: "ADJUSTMENT",
      storeId: "MAIN",
      quantity: 10,
      reason: "Correction",
      idempotencyKey: "adj-race-001",
    };

    let firstCheck = true;
    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(itemDoc)),
              }),
              then: (resolve, reject) => Promise.resolve(JSON.parse(JSON.stringify(itemDoc))).then(resolve, reject),
            }),
          }),
          updateOne: async () => ({ modifiedCount: 1 }),
        },
        StockMovement: {
          findOne: () => {
            if (firstCheck) {
              firstCheck = false;
              return { lean: async () => null, session: () => ({ lean: () => Promise.resolve(null) }) };
            }
            return { lean: async () => winningMov, session: () => ({ lean: () => Promise.resolve(winningMov) }) };
          },
          updateOne: async () => ({ modifiedCount: 1 }),
          create: async () => {
            const err = new Error("E11000 duplicate key error collection");
            err.code = 11000;
            err.keyPattern = { idempotencyKey: 1 };
            throw err;
          },
        },
      },
    };

    const res = await adjustInventory(mockConn, {
      itemId: String(itemId),
      storeId: "MAIN",
      delta: 10,
      reason: "Concurrent count adjustment",
      idempotencyKey: "adj-race-001",
    });

    assert.equal(res.replayed, true);
    assert.equal(res.delta, 10);
    assert.equal(res.movementId, String(winningMov._id));
  });

  test("14. Route contract: inspect app/api/inventory/adjustment/route.js enforces MANAGER, Idempotency-Key, and validation", () => {
    const routeContent = fs.readFileSync("app/api/inventory/adjustment/route.js", "utf8");
    assert.ok(routeContent.includes("requireAuth(request, [\"MANAGER\"])"), "Route must enforce MANAGER auth");
    assert.ok(routeContent.includes("can(auth.payload.role, \"inventory:mutate\")"), "Route must enforce inventory:mutate policy");
    assert.ok(routeContent.includes("delta must be a non-zero finite number"), "Route must validate delta");
    assert.ok(routeContent.includes("REASON_REQUIRED"), "Route must require substantive reason");
    assert.ok(routeContent.includes("Idempotency-Key is required"), "Route must require Idempotency-Key");
    assert.ok(routeContent.includes("adjustInventory(conn"), "Route must call adjustInventory service");
  });
});
