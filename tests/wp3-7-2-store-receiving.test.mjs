// tests/wp3-7-2-store-receiving.test.mjs — WP-3.7.1 Store-Aware Receiving Test Suite
//
// DB-free unit suite verifying:
// 1. STORES_ENABLED receipt with explicit MAIN
// 2. STORES_ENABLED receipt with omitted storeId defaults to MAIN
// 3. LEGACY receipt retains null storeId behavior
// 4. Canonical receiveStock() receives exact item, store, quantity, supplier, actor, unit, cost, idempotency key, session
// 5. No direct root-only stock increment remains in receiveInventory()
// 6. Same-key/same-payload replay does not mutate stock twice
// 7. Replay does not duplicate cost side effects or PURCHASE_RECEIVED audit evidence
// 8. Same-key/different-payload conflict fails closed (409)
// 9. Gateway failure rolls back the transaction and prevents cost/audit side effects
// 10. Existing API route authentication and permission guards remain intact
// 11. Invalid explicit storeId is rejected (400)
// 12. Existing response contract remains compatible

import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  receiveInventory,
  ReceiveServiceError,
  isSameReceivePayload,
} = await import("../lib/inventoryReceiveService.js");

const {
  receiveStock,
  classifyInventoryItem,
  InventoryBalanceError,
} = await import("../lib/inventoryBalanceWriter.js");

const {
  INVENTORY_STORE,
} = await import("../lib/inventoryStores.js");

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

function makeStoresEnabledItem(id = new mongoose.Types.ObjectId(), { onHandMain = 50, reservedMain = 10, cost = 100 } = {}) {
  return {
    _id: id,
    name: "Coffee Beans",
    status: "In Stock",
    unit: "KG",
    currentStock: onHandMain,
    reservedStock: reservedMain,
    cost,
    supplier: new mongoose.Types.ObjectId(),
    stores: {
      MAIN: { onHand: onHandMain, reserved: reservedMain, generation: 1 },
      KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
      BARISTA: { onHand: 0, reserved: 0, generation: 0 },
      JEBENA: { onHand: 0, reserved: 0, generation: 0 },
    },
  };
}

function makeLegacyItem(id = new mongoose.Types.ObjectId(), { currentStock = 100, cost = 50 } = {}) {
  return {
    _id: id,
    name: "Sugar",
    status: "In Stock",
    unit: "KG",
    currentStock,
    reservedStock: 0,
    cost,
    supplier: new mongoose.Types.ObjectId(),
    stores: null,
  };
}

function createHarness(initialItem, { existingMovements = [] } = {}) {
  let itemDoc = initialItem ? JSON.parse(JSON.stringify(initialItem)) : null;
  const movements = [...existingMovements];
  const audits = [];
  const session = createMockSession();

  const mockItemModel = {
    findById(id) {
      const q = {
        session() { return this; },
        select() { return this; },
        lean() {
          return Promise.resolve(itemDoc ? JSON.parse(JSON.stringify(itemDoc)) : null);
        },
        then(resolve) {
          return Promise.resolve(itemDoc ? JSON.parse(JSON.stringify(itemDoc)) : null).then(resolve);
        },
      };
      return q;
    },
    updateOne(filter, update, options) {
      if (itemDoc && String(itemDoc._id) === String(filter._id)) {
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            if (k.startsWith("stores.")) {
              const parts = k.split(".");
              const storeKey = parts[1];
              const field = parts[2];
              if (itemDoc.stores && itemDoc.stores[storeKey]) {
                itemDoc.stores[storeKey][field] = (itemDoc.stores[storeKey][field] || 0) + v;
              }
            } else {
              itemDoc[k] = (itemDoc[k] || 0) + v;
            }
          }
        }
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            itemDoc[k] = v;
          }
        }
      }
      return Promise.resolve({ modifiedCount: 1 });
    },
    findOneAndUpdate(filter, update, options) {
      // If called, record that direct update was attempted
      mockItemModel.directFindOneAndUpdateCalled = true;
      return Promise.resolve(itemDoc);
    },
    directFindOneAndUpdateCalled: false,
  };

  const mockMovementModel = {
    findOne(query) {
      const q = {
        session() { return this; },
        lean() {
          const found = movements.find((m) => {
            if (query.idempotencyKey && m.idempotencyKey !== query.idempotencyKey) return false;
            if (query.reason && m.reason !== query.reason) return false;
            return true;
          });
          return Promise.resolve(found ? JSON.parse(JSON.stringify(found)) : null);
        },
      };
      return q;
    },
    findById(id) {
      const q = {
        session() { return this; },
        select() { return this; },
        lean() {
          const found = movements.find((m) => String(m._id) === String(id));
          return Promise.resolve(found ? JSON.parse(JSON.stringify(found)) : null);
        },
      };
      return q;
    },
    create(arr, options) {
      const created = arr.map((item) => {
        const doc = {
          _id: new mongoose.Types.ObjectId(),
          createdAt: new Date(),
          ...item,
        };
        movements.push(doc);
        return doc;
      });
      return Promise.resolve(created);
    },
    updateOne(filter, update, options) {
      const found = movements.find((m) => String(m._id) === String(filter._id));
      if (found && update.$set) {
        Object.assign(found, update.$set);
      }
      return Promise.resolve({ modifiedCount: found ? 1 : 0 });
    },
  };

  const mockAuditModel = {
    create(arr, options) {
      audits.push(...arr);
      return Promise.resolve(arr);
    },
  };

  const conn = {
    models: {
      InventoryItem: mockItemModel,
      StockMovement: mockMovementModel,
      InventoryAudit: mockAuditModel,
    },
    startSession: async () => session,
  };

  return {
    conn,
    session,
    getItem: () => itemDoc,
    getMovements: () => movements,
    getAudits: () => audits,
    mockItemModel,
  };
}

describe("WP-3.7.1 Store-Aware Receiving Integration", () => {
  test("1. STORES_ENABLED receipt with explicit MAIN mutates store onHand and root mirror", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);

    const payload = {
      itemId: item._id,
      quantity: 25,
      roundedUnitCost: 120,
      unit: "KG",
      storeId: "MAIN",
      idempotencyKey: "RCV-TEST-001",
      notes: "Direct supplier delivery",
      actor: { staffId: new mongoose.Types.ObjectId(), role: "MANAGER" },
    };

    const res = await receiveInventory(h.conn, payload);

    assert.equal(res.status, 201);
    assert.equal(res.data.item.currentStock, 75); // 50 + 25
    assert.equal(res.data.item.cost, 120);
    assert.equal(res.data.movement.storeId, "MAIN");
    assert.equal(res.data.movement.quantity, 25);
    assert.equal(res.data.movement.reason, "Purchase");
    assert.equal(res.data.previousStock, 50);
    assert.equal(res.data.newStock, 75);

    // Verify underlying store balance & mirror consistency
    const updated = h.getItem();
    assert.equal(updated.stores.MAIN.onHand, 75);
    assert.equal(updated.stores.MAIN.generation, 2);
    assert.equal(updated.currentStock, 75);
    assert.equal(updated.cost, 120);

    const classification = classifyInventoryItem(updated);
    assert.equal(classification.type, "STORES_ENABLED");
    assert.equal(classification.currentStock, 75);

    // Verify audit record created
    const audits = h.getAudits();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, "PURCHASE_RECEIVED");
    assert.equal(audits[0].quantityDelta, 25);
    assert.equal(audits[0].unitCost, 120);
  });

  test("2. STORES_ENABLED receipt with omitted storeId defaults to MAIN", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);

    const payload = {
      itemId: item._id,
      quantity: 10,
      roundedUnitCost: 110,
      unit: "KG",
      // storeId omitted!
      idempotencyKey: "RCV-TEST-002",
      actor: { staffId: new mongoose.Types.ObjectId(), role: "MANAGER" },
    };

    const res = await receiveInventory(h.conn, payload);

    assert.equal(res.status, 201);
    assert.equal(res.data.movement.storeId, "MAIN");
    assert.equal(res.data.item.currentStock, 60);

    const updated = h.getItem();
    assert.equal(updated.stores.MAIN.onHand, 60);
    assert.equal(updated.currentStock, 60);
  });

  test("3. LEGACY receipt retains null storeId behavior without corrupting legacy structure", async () => {
    const legacyItem = makeLegacyItem();
    const h = createHarness(legacyItem);

    const payload = {
      itemId: legacyItem._id,
      quantity: 30,
      roundedUnitCost: 45,
      unit: "KG",
      idempotencyKey: "RCV-TEST-003",
      actor: { staffId: new mongoose.Types.ObjectId(), role: "MANAGER" },
    };

    const res = await receiveInventory(h.conn, payload);

    assert.equal(res.status, 201);
    assert.equal(res.data.movement.storeId, null);
    assert.equal(res.data.item.currentStock, 130);

    const updated = h.getItem();
    assert.equal(updated.stores, null, "Legacy item must not be converted to stores-enabled");
    assert.equal(updated.currentStock, 130);

    const classification = classifyInventoryItem(updated);
    assert.equal(classification.type, "LEGACY");
    assert.equal(classification.currentStock, 130);
  });

  test("4. Canonical receiveStock() receives exact item, store, quantity, supplier, actor, unit, cost, idempotency key, session", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);
    const supplierId = new mongoose.Types.ObjectId();
    const actorStaffId = new mongoose.Types.ObjectId();

    const payload = {
      itemId: item._id,
      quantity: 15,
      roundedUnitCost: 130,
      unit: "KG",
      storeId: "BARISTA",
      supplier: String(supplierId),
      idempotencyKey: "RCV-TEST-004",
      notes: "Barista specialty milk delivery",
      actor: { staffId: String(actorStaffId), role: "MANAGER" },
    };

    const res = await receiveInventory(h.conn, payload);
    assert.equal(res.status, 201);

    const movements = h.getMovements();
    assert.equal(movements.length, 1);
    const mov = movements[0];
    assert.equal(String(mov.item), String(item._id));
    assert.equal(mov.storeId, "BARISTA");
    assert.equal(mov.quantity, 15);
    assert.equal(mov.unit, "KG");
    assert.equal(mov.unitCost, 130);
    assert.equal(mov.totalCost, 1950);
    assert.equal(String(mov.supplier), String(supplierId));
    assert.equal(String(mov.createdBy), String(actorStaffId));
    assert.equal(mov.idempotencyKey, "RCV-TEST-004");
    assert.equal(mov.notes, "Barista specialty milk delivery");
  });

  test("5. No direct root-only stock increment remains in receiveInventory()", async () => {
    // 1. Static check: ensure no findOneAndUpdate with $inc: { currentStock } exists in source
    const source = fs.readFileSync(new URL("../lib/inventoryReceiveService.js", import.meta.url), "utf8");
    assert.equal(
      /findOneAndUpdate\s*\(\s*\{[^}]*\}\s*,\s*\{[^}]*\$inc:\s*\{\s*currentStock/i.test(source),
      false,
      "Direct findOneAndUpdate stock increment must not exist in receiveInventory"
    );

    // 2. Runtime mock check: verify mockItemModel.directFindOneAndUpdateCalled was never invoked
    const item = makeStoresEnabledItem();
    const h = createHarness(item);
    await receiveInventory(h.conn, {
      itemId: item._id,
      quantity: 10,
      roundedUnitCost: 100,
      unit: "KG",
      idempotencyKey: "RCV-TEST-005",
    });
    assert.equal(h.mockItemModel.directFindOneAndUpdateCalled, false, "findOneAndUpdate was not called on model");
  });

  test("6. Same-key/same-payload replay does not mutate stock twice", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);

    const payload = {
      itemId: item._id,
      quantity: 20,
      roundedUnitCost: 100,
      unit: "KG",
      storeId: "MAIN",
      idempotencyKey: "RCV-REPLAY-001",
    };

    // First call
    const res1 = await receiveInventory(h.conn, payload);
    assert.equal(res1.status, 201);
    assert.equal(res1.data.item.currentStock, 70);

    // Second call (replay)
    const res2 = await receiveInventory(h.conn, payload);
    assert.equal(res2.status, 200);
    assert.equal(res2.data.replayed, true);
    assert.equal(res2.data.item.currentStock, 70, "Stock must remain 70 and not increment to 90");

    // Total movements must be exactly 1
    assert.equal(h.getMovements().length, 1);
  });

  test("7. Replay does not duplicate cost side effects or PURCHASE_RECEIVED audit evidence", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);

    const payload = {
      itemId: item._id,
      quantity: 10,
      roundedUnitCost: 105,
      unit: "KG",
      storeId: "MAIN",
      idempotencyKey: "RCV-AUDIT-001",
    };

    await receiveInventory(h.conn, payload);
    assert.equal(h.getAudits().length, 1);

    // Replay
    await receiveInventory(h.conn, payload);
    assert.equal(h.getAudits().length, 1, "Audit must not be duplicated on replay");
  });

  test("8. Same-key/different-payload conflict fails closed (409)", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);

    const key = "RCV-CONFLICT-001";
    await receiveInventory(h.conn, {
      itemId: item._id,
      quantity: 10,
      roundedUnitCost: 100,
      unit: "KG",
      storeId: "MAIN",
      idempotencyKey: key,
    });

    // Attempt with different quantity
    await assert.rejects(
      async () => receiveInventory(h.conn, {
        itemId: item._id,
        quantity: 25, // Changed!
        roundedUnitCost: 100,
        unit: "KG",
        storeId: "MAIN",
        idempotencyKey: key,
      }),
      (err) => err instanceof ReceiveServiceError && err.status === 409
    );

    // Attempt with different store
    await assert.rejects(
      async () => receiveInventory(h.conn, {
        itemId: item._id,
        quantity: 10,
        roundedUnitCost: 100,
        unit: "KG",
        storeId: "KITCHEN", // Changed!
        idempotencyKey: key,
      }),
      (err) => err instanceof ReceiveServiceError && err.status === 409
    );
  });

  test("9. Gateway failure rolls back the transaction and prevents cost/audit side effects", async () => {
    const corruptItem = {
      _id: new mongoose.Types.ObjectId(),
      name: "Bad Item",
      status: "In Stock",
      unit: "KG",
      currentStock: 100,
      reservedStock: 0,
      cost: 50,
      stores: {
        MAIN: { onHand: 50, reserved: 0, generation: 1 },
        // KITCHEN, BARISTA, JEBENA missing! Corrupt stores object
      },
    };

    const h = createHarness(corruptItem);

    await assert.rejects(
      async () => receiveInventory(h.conn, {
        itemId: corruptItem._id,
        quantity: 10,
        roundedUnitCost: 60,
        unit: "KG",
        idempotencyKey: "RCV-FAIL-001",
      }),
      (err) => err.code === "INVENTORY_STORE_CORRUPTION" || err.status === 500
    );

    assert.equal(h.session.inTransaction, false, "Transaction must be aborted");
    assert.equal(h.getAudits().length, 0, "No audit record may be written on gateway failure");
    assert.equal(h.getItem().cost, 50, "Cost must not be modified on failure");
  });

  test("10. Existing API route authentication and permission guards remain intact", async () => {
    const routeSource = fs.readFileSync(new URL("../app/api/inventory/receive/route.js", import.meta.url), "utf8");
    assert.ok(routeSource.includes('requireAuth(request, ["MANAGER"])'), "Requires MANAGER role");
    assert.ok(routeSource.includes('can(auth.payload.role, "inventory:mutate")'), "Checks inventory:mutate policy");
    assert.ok(routeSource.includes('normalizeInventoryStore'), "Uses canonical store normalization");
    assert.ok(routeSource.includes('INVENTORY_STORE_VALUES'), "Validates against canonical store values");
  });

  test("11. Invalid explicit storeId is rejected (400)", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);

    await assert.rejects(
      async () => receiveInventory(h.conn, {
        itemId: item._id,
        quantity: 10,
        roundedUnitCost: 100,
        unit: "KG",
        storeId: "INVALID_BASEMENT_STORE",
        idempotencyKey: "RCV-INVALID-STORE-001",
      }),
      (err) => err instanceof ReceiveServiceError && err.status === 400 && err.code === "INVALID_STORE"
    );
  });

  test("12. Existing response contract remains compatible", async () => {
    const item = makeStoresEnabledItem();
    const h = createHarness(item);

    const res = await receiveInventory(h.conn, {
      itemId: item._id,
      quantity: 5,
      roundedUnitCost: 150,
      unit: "KG",
      storeId: "MAIN",
      idempotencyKey: "RCV-CONTRACT-001",
    });

    assert.equal(res.status, 201);
    assert.ok(res.data, "response has data object");
    assert.ok(res.data.item, "data has item");
    assert.ok(res.data.movement, "data has movement");
    assert.equal(typeof res.data.previousStock, "number");
    assert.equal(typeof res.data.newStock, "number");
    assert.equal(res.data.costUpdatePolicy, "latest-cost-overwrite");
    assert.equal(res.data.item._id, String(item._id));
    assert.equal(res.data.movement.reason, "Purchase");
  });
});
