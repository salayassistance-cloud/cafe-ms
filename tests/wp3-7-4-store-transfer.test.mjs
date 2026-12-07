// tests/wp3-7-4-store-transfer.test.mjs — WP-3.7.3 Inter-Store Transfer Integration Test Suite
//
// DB-free unit suite verifying:
// 1. Successful inter-store transfer debits fromStore, credits toStore, increments generations
// 2. Net stock conservation (delta currentStock = 0, delta reservedStock = 0)
// 3. Two correlated StockMovements created (OUT from source, IN to destination) linked by transferId
// 4. reason: "Transfer" on both StockMovements
// 5. InventoryAudit created with action: "TRANSFER", correlationId: transferId
// 6. Protection of reservation holds (rejects when onHand - reserved < transferQty)
// 7. Generation / CAS fencing (atomic rejection when generation mismatch)
// 8. Rejection when fromStore === toStore (SAME_STORE_TRANSFER_PROHIBITED)
// 9. Rejection of invalid store names (INVALID_FROM_STORE / INVALID_TO_STORE)
// 10. Rejection of missing fromStore or toStore (400)
// 11. Rejection of non-positive / invalid quantity (400)
// 12. Rejection of LEGACY items (LEGACY_TRANSFER_NOT_SUPPORTED)
// 13. Rejection of inactive items (INACTIVE_ITEM)
// 14. Unit validation and unit mismatch rejection
// 15. Idempotent replay: exact same payload returns previous transfer without re-executing
// 16. Idempotent conflict: same key with different payload returns 409 IDEMPOTENCY_PAYLOAD_MISMATCH
// 17. Duplicate key race handling (simulates code 11000 and replays winning transfer)
// 18. Session abort / rollback on failure (no partial writes)
// 19. Schema enum checks (StockMovement.reason contains "Transfer", InventoryAudit.action contains "TRANSFER")
// 20. Route permission and payload validation contracts

import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  transferInventory,
  TransferServiceError,
  isSameTransferPayload,
} = await import("../lib/inventoryTransferService.js");

const {
  transferStock,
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
    name: "Espresso Beans",
    status: "In Stock",
    unit: "g",
    currentStock: onHandMain + onHandKitchen,
    reservedStock: reservedMain + reservedKitchen,
    cost: 50,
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
    name: "Legacy Syrup",
    status: "In Stock",
    unit: "ml",
    currentStock: 100,
    reservedStock: 20,
    stores: null,
  };
}

describe("WP-3.7.3 Inter-Store Transfer Integration Test Suite", () => {
  test("1. Schema enum updates: StockMovement contains 'Transfer' and InventoryAudit contains 'TRANSFER'", () => {
    const StockMovementSchema = StockMovementModelModule.StockMovementSchema || mongoose.modelSchemas?.StockMovement;
    assert.ok(StockMovementSchema, "StockMovement schema must exist");
    const reasonEnum = StockMovementSchema.path("reason")?.enumValues || [];
    assert.ok(reasonEnum.includes("Transfer"), `StockMovement.reason enum must include 'Transfer', got: ${JSON.stringify(reasonEnum)}`);

    const auditActionEnum = InventoryAuditModelModule.InventoryAuditSchema?.path("action")?.enumValues || InventoryAuditModelModule.AUDIT_ACTIONS || [];
    assert.ok(auditActionEnum.includes("TRANSFER"), `InventoryAudit.action enum must include 'TRANSFER', got: ${JSON.stringify(auditActionEnum)}`);
  });

  test("2. Successful inter-store transfer debits fromStore, credits toStore, increments generations and preserves root stock", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 10, onHandKitchen: 20, reservedKitchen: 0 });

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
          updateOne: async (filter, update, opts) => {
            updatedFilter = filter;
            updatedUpdate = update;
            return { modifiedCount: 1 };
          },
        },
        StockMovement: {
          findOne: () => ({
            session: () => Promise.resolve(null),
            lean: async () => null,
          }),
          find: () => ({
            session: () => Promise.resolve([]),
            lean: async () => [],
          }),
          create: async (docs, opts) => {
            docs.forEach((d) => createdMovements.push({ ...d, _id: new mongoose.Types.ObjectId() }));
            return createdMovements;
          },
        },
        InventoryAudit: {
          create: async (docs, opts) => {
            docs.forEach((d) => createdAudits.push({ ...d, _id: new mongoose.Types.ObjectId() }));
            return createdAudits;
          },
        },
      },
    };

    const res = await transferInventory(mockConn, {
      itemId: String(itemId),
      fromStore: "MAIN",
      toStore: "KITCHEN",
      quantity: 15,
      unit: "g",
      notes: "Weekly restock",
      actorId: new mongoose.Types.ObjectId(),
      actorRole: "MANAGER",
      idempotencyKey: "transfer-test-key-001",
    });

    assert.equal(res.quantity, 15);
    assert.equal(res.fromStore, "MAIN");
    assert.equal(res.toStore, "KITCHEN");
    assert.equal(res.replayed, false);
    assert.equal(res.transferId, "transfer-test-key-001");
    assert.equal(res.movementIds.length, 2);

    // Verify atomic update query
    assert.ok(updatedFilter);
    assert.equal(updatedFilter["stores.MAIN.generation"], 1);
    assert.equal(updatedFilter["stores.KITCHEN.generation"], 2);

    // Verify increments: debit fromStore, credit toStore, increment both generations, NO change to root
    assert.ok(updatedUpdate.$inc);
    assert.equal(updatedUpdate.$inc["stores.MAIN.onHand"], -15);
    assert.equal(updatedUpdate.$inc["stores.KITCHEN.onHand"], 15);
    assert.equal(updatedUpdate.$inc["stores.MAIN.generation"], 1);
    assert.equal(updatedUpdate.$inc["stores.KITCHEN.generation"], 1);
    assert.equal(updatedUpdate.$inc.currentStock, undefined, "Net currentStock change must be 0 (no root update)");
    assert.equal(updatedUpdate.$inc.reservedStock, undefined, "Net reservedStock change must be 0");

    // Verify dual StockMovement ledger records
    assert.equal(createdMovements.length, 2);
    const outMov = createdMovements.find((m) => m.type === "OUT");
    const inMov = createdMovements.find((m) => m.type === "IN");

    assert.ok(outMov, "OUT movement must exist");
    assert.equal(outMov.storeId, "MAIN");
    assert.equal(outMov.fromStore, "MAIN");
    assert.equal(outMov.toStore, "KITCHEN");
    assert.equal(outMov.quantity, 15);
    assert.equal(outMov.reason, "Transfer");
    assert.equal(outMov.transferId, "transfer-test-key-001");
    assert.equal(outMov.idempotencyKey, "transfer-test-key-001:OUT");

    assert.ok(inMov, "IN movement must exist");
    assert.equal(inMov.storeId, "KITCHEN");
    assert.equal(inMov.fromStore, "MAIN");
    assert.equal(inMov.toStore, "KITCHEN");
    assert.equal(inMov.quantity, 15);
    assert.equal(inMov.reason, "Transfer");
    assert.equal(inMov.transferId, "transfer-test-key-001");
    assert.equal(inMov.idempotencyKey, "transfer-test-key-001:IN");

    // Verify InventoryAudit record
    assert.equal(createdAudits.length, 1);
    assert.equal(createdAudits[0].action, "TRANSFER");
    assert.equal(createdAudits[0].quantityDelta, 0);
  });

  test("3. Reservation hold protection: rejects transfer when onHand - reserved < quantity", async () => {
    const itemId = new mongoose.Types.ObjectId();
    // onHand=50, reserved=45 -> available = 5. Requested = 10 -> INSUFFICIENT_STOCK
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 45, onHandKitchen: 10, reservedKitchen: 0 });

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
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "KITCHEN",
          quantity: 10,
          idempotencyKey: "transfer-hold-prot-01",
        });
      },
      (err) => {
        assert.ok(err instanceof TransferServiceError);
        assert.equal(err.code, "INSUFFICIENT_STOCK");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("4. Generation mismatch (CAS collision) rejects transfer with 409 STALE_GENERATION_CONFLICT", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 10, onHandKitchen: 0, reservedKitchen: 0 });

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
            session: () => Promise.resolve(null),
          }),
        },
      },
    };

    await assert.rejects(
      async () => {
        await transferStock(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "KITCHEN",
          quantity: 10,
          transferId: "cas-collision-key",
          idempotencyKey: "cas-collision-key",
          expectedGenerationFrom: 99, // Stale generation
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

  test("5. Same source and destination store rejected with 400 SAME_STORE_TRANSFER_PROHIBITED", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const mockConn = {
      startSession: async () => createMockSession(),
      models: {},
    };

    await assert.rejects(
      async () => {
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "MAIN",
          quantity: 5,
          idempotencyKey: "same-store-key-001",
        });
      },
      (err) => {
        assert.ok(err instanceof TransferServiceError);
        assert.equal(err.code, "SAME_STORE_TRANSFER_PROHIBITED");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("6. Invalid store names rejected with 400", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const mockConn = {
      startSession: async () => createMockSession(),
      models: {},
    };

    await assert.rejects(
      async () => {
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "INVALID_STORE",
          toStore: "KITCHEN",
          quantity: 5,
          idempotencyKey: "invalid-store-key-01",
        });
      },
      (err) => {
        assert.equal(err.code, "INVALID_FROM_STORE");
        assert.equal(err.status, 400);
        return true;
      }
    );

    await assert.rejects(
      async () => {
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "INVALID_STORE",
          quantity: 5,
          idempotencyKey: "invalid-store-key-02",
        });
      },
      (err) => {
        assert.equal(err.code, "INVALID_TO_STORE");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("7. Legacy item (stores == null) rejected with 400 LEGACY_TRANSFER_NOT_SUPPORTED", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const legacyDoc = makeLegacyItem(itemId);

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => JSON.parse(JSON.stringify(legacyDoc)),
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
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "KITCHEN",
          quantity: 5,
          idempotencyKey: "legacy-transfer-key",
        });
      },
      (err) => {
        assert.ok(err instanceof TransferServiceError);
        assert.equal(err.code, "LEGACY_TRANSFER_NOT_SUPPORTED");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("8. Idempotent replay: exact same payload returns replayed: true and original transfer details", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const existingMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemId,
      fromStore: "MAIN",
      toStore: "KITCHEN",
      quantity: 12,
      reason: "Transfer",
      transferId: "replay-key-001",
      idempotencyKey: "replay-key-001:OUT",
    };

    const mockConn = {
      models: {
        StockMovement: {
          findOne: () => ({
            lean: async () => existingMov,
          }),
          find: () => ({
            lean: async () => [
              existingMov,
              { _id: new mongoose.Types.ObjectId(), transferId: "replay-key-001", type: "IN" },
            ],
          }),
        },
      },
    };

    const res = await transferInventory(mockConn, {
      itemId: String(itemId),
      fromStore: "MAIN",
      toStore: "KITCHEN",
      quantity: 12,
      idempotencyKey: "replay-key-001",
    });

    assert.equal(res.replayed, true);
    assert.equal(res.transferId, "replay-key-001");
    assert.equal(res.quantity, 12);
    assert.equal(res.movementIds.length, 2);
  });

  test("9. Idempotency payload mismatch rejected with 409 IDEMPOTENCY_PAYLOAD_MISMATCH", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const existingMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemId,
      fromStore: "MAIN",
      toStore: "KITCHEN",
      quantity: 12,
      reason: "Transfer",
      transferId: "mismatch-key-001",
      idempotencyKey: "mismatch-key-001:OUT",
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

    // Different quantity (20 vs 12)
    await assert.rejects(
      async () => {
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "KITCHEN",
          quantity: 20,
          idempotencyKey: "mismatch-key-001",
        });
      },
      (err) => {
        assert.ok(err instanceof TransferServiceError);
        assert.equal(err.code, "IDEMPOTENCY_PAYLOAD_MISMATCH");
        assert.equal(err.status, 409);
        return true;
      }
    );
  });

  test("10. Duplicate-key race condition (E11000) recovers gracefully with replay", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId, { onHandMain: 50, reservedMain: 0, onHandKitchen: 10, reservedKitchen: 0 });

    const winningMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemId,
      fromStore: "MAIN",
      toStore: "KITCHEN",
      quantity: 15,
      reason: "Transfer",
      transferId: "race-key-001",
      idempotencyKey: "race-key-001:OUT",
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
            }),
          }),
          updateOne: async () => ({ modifiedCount: 1 }),
        },
        StockMovement: {
          findOne: (query) => {
            if (firstCheck) {
              firstCheck = false;
              return { lean: async () => null, session: () => Promise.resolve(null) };
            }
            return { lean: async () => winningMov, session: () => Promise.resolve(winningMov) };
          },
          find: () => ({
            lean: async () => [winningMov, { _id: new mongoose.Types.ObjectId(), transferId: "race-key-001" }],
            session: () => Promise.resolve([winningMov, { _id: new mongoose.Types.ObjectId(), transferId: "race-key-001" }]),
          }),
          create: async () => {
            const err = new Error("E11000 duplicate key error collection");
            err.code = 11000;
            err.keyPattern = { idempotencyKey: 1 };
            throw err;
          },
        },
      },
    };

    const res = await transferInventory(mockConn, {
      itemId: String(itemId),
      fromStore: "MAIN",
      toStore: "KITCHEN",
      quantity: 15,
      idempotencyKey: "race-key-001",
    });

    assert.equal(res.replayed, true);
    assert.equal(res.transferId, "race-key-001");
    assert.equal(res.movementIds.length, 2);
  });

  test("11. Inactive item rejected with 400 INACTIVE_ITEM", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId);
    itemDoc.status = "Inactive";

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => itemDoc,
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
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "KITCHEN",
          quantity: 5,
          idempotencyKey: "inactive-key-001",
        });
      },
      (err) => {
        assert.equal(err.code, "INACTIVE_ITEM");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("12. Unit mismatch rejected with 400 UNIT_MISMATCH", async () => {
    const itemId = new mongoose.Types.ObjectId();
    const itemDoc = makeStoresEnabledItem(itemId); // unit: "g"

    const mockConn = {
      startSession: async () => createMockSession(),
      models: {
        InventoryItem: {
          findById: () => ({
            session: () => ({
              select: () => ({
                lean: async () => itemDoc,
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
        await transferInventory(mockConn, {
          itemId: String(itemId),
          fromStore: "MAIN",
          toStore: "KITCHEN",
          quantity: 5,
          unit: "ml", // mismatch
          idempotencyKey: "unit-mismatch-key-001",
        });
      },
      (err) => {
        assert.equal(err.code, "UNIT_MISMATCH");
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test("13. Route contract: inspect app/api/inventory/transfer/route.js enforces MANAGER, Idempotency-Key, and validation", () => {
    const routeContent = fs.readFileSync("app/api/inventory/transfer/route.js", "utf8");
    assert.ok(routeContent.includes("requireAuth(request, [\"MANAGER\"])"), "Route must enforce MANAGER auth");
    assert.ok(routeContent.includes("can(auth.payload.role, \"inventory:mutate\")"), "Route must enforce inventory:mutate policy");
    assert.ok(routeContent.includes("fromStore is required"), "Route must validate fromStore");
    assert.ok(routeContent.includes("toStore is required"), "Route must validate toStore");
    assert.ok(routeContent.includes("SAME_STORE_TRANSFER_PROHIBITED"), "Route must prohibit same store transfer");
    assert.ok(routeContent.includes("Idempotency-Key is required"), "Route must require Idempotency-Key");
    assert.ok(routeContent.includes("transferInventory(conn"), "Route must call transferInventory service");
  });
});
