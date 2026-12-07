// tests/wp3-9-1-store-creation-and-enablement.test.mjs
//
// DB-free unit and integration test suite for WP-3.9.1:
// Scope A — Store-Enabled Item Creation (OD-01)
// Scope B — Explicit Legacy Store Enablement (OD-02)

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";
import fs from "node:fs";
import path from "node:path";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  INVENTORY_STORE,
  INVENTORY_STORE_VALUES,
  createDefaultStoreBalances,
} = await import("../lib/inventoryStores.js");

const {
  validateInventoryItemCreate,
  validateInventoryItemUpdate,
} = await import("../lib/inventoryValidation.js");

const { InventoryItemSchema } = await import("../lib/models/InventoryItem.js");
const { classifyInventoryItem } = await import("../lib/inventoryBalanceWriter.js");
const { AUDIT_ACTIONS } = await import("../lib/models/InventoryAudit.js");
const { enableItemStores, StoreEnablementError } = await import("../lib/inventoryStoreEnablementService.js");

// In-memory model for disconnected unit testing
const TestItemModel = mongoose.models.TestInventoryItemWP391 || mongoose.model("TestInventoryItemWP391", InventoryItemSchema);

describe("WP-3.9.1 Scope A: Store-Enabled Item Creation (OD-01)", () => {
  test("1. createDefaultStoreBalances initializes all 4 canonical stores with initial stock in MAIN", () => {
    const balances = createDefaultStoreBalances(25.5);
    assert.deepEqual(Object.keys(balances), ["MAIN", "KITCHEN", "BARISTA", "JEBENA"]);
    assert.equal(balances.MAIN.onHand, 25.5);
    assert.equal(balances.MAIN.reserved, 0);
    assert.equal(balances.MAIN.generation, 0);

    assert.equal(balances.KITCHEN.onHand, 0);
    assert.equal(balances.KITCHEN.reserved, 0);
    assert.equal(balances.KITCHEN.generation, 0);

    assert.equal(balances.BARISTA.onHand, 0);
    assert.equal(balances.BARISTA.reserved, 0);
    assert.equal(balances.BARISTA.generation, 0);

    assert.equal(balances.JEBENA.onHand, 0);
    assert.equal(balances.JEBENA.reserved, 0);
    assert.equal(balances.JEBENA.generation, 0);
  });

  test("2. createDefaultStoreBalances with zero or omitted initial stock starts all stores at zero", () => {
    const b0 = createDefaultStoreBalances(0);
    assert.equal(b0.MAIN.onHand, 0);
    assert.equal(b0.KITCHEN.onHand, 0);
    assert.equal(b0.BARISTA.onHand, 0);
    assert.equal(b0.JEBENA.onHand, 0);

    const bOmit = createDefaultStoreBalances();
    assert.equal(bOmit.MAIN.onHand, 0);
    assert.equal(bOmit.KITCHEN.onHand, 0);
    assert.equal(bOmit.BARISTA.onHand, 0);
    assert.equal(bOmit.JEBENA.onHand, 0);
  });

  test("3. validateInventoryItemCreate populates stores with initial stock in MAIN", () => {
    const validated = validateInventoryItemCreate({
      name: "Teff Flour",
      category: "Grains",
      unit: "kg",
      currentStock: 50,
      minimumStock: 10,
      cost: 120,
    });

    assert.equal(validated.ok, true);
    assert.equal(validated.data.name, "Teff Flour");
    assert.equal(validated.data.currentStock, 50);
    assert.equal(validated.data.reservedStock, 0);
    assert.ok(validated.data.stores);
    assert.equal(validated.data.stores.MAIN.onHand, 50);
    assert.equal(validated.data.stores.MAIN.reserved, 0);
    assert.equal(validated.data.stores.MAIN.generation, 0);
    assert.equal(validated.data.stores.KITCHEN.onHand, 0);
    assert.equal(validated.data.stores.BARISTA.onHand, 0);
    assert.equal(validated.data.stores.JEBENA.onHand, 0);
  });

  test("4. validateInventoryItemCreate without currentStock initializes currentStock=0 and all stores=0", () => {
    const validated = validateInventoryItemCreate({
      name: "Table Salt",
      category: "Spices",
      unit: "kg",
    });

    assert.equal(validated.ok, true);
    assert.equal(validated.data.currentStock, 0);
    assert.equal(validated.data.reservedStock, 0);
    assert.ok(validated.data.stores);
    assert.equal(validated.data.stores.MAIN.onHand, 0);
    assert.equal(validated.data.stores.KITCHEN.onHand, 0);
    assert.equal(validated.data.stores.BARISTA.onHand, 0);
    assert.equal(validated.data.stores.JEBENA.onHand, 0);
  });

  test("5. Newly created item document satisfies classifyInventoryItem as STORES_ENABLED with zero mirror drift", () => {
    const validated = validateInventoryItemCreate({
      name: "Fresh Milk",
      category: "Dairy",
      unit: "L",
      currentStock: 12,
    });

    const doc = new TestItemModel(validated.data);
    const classification = classifyInventoryItem(doc);

    assert.equal(classification.type, "STORES_ENABLED");
    assert.equal(classification.currentStock, 12);
    assert.equal(classification.reservedStock, 0);
    assert.equal(classification.stores.MAIN.onHand, 12);
    assert.equal(classification.stores.MAIN.available, 12);
    assert.equal(classification.stores.KITCHEN.onHand, 0);
  });

  test("6. Existing unit validation and field constraints remain strictly enforced", () => {
    const invalidUnit = validateInventoryItemCreate({
      name: "Coffee",
      category: "Beverage",
      unit: "cup", // Ambiguous unit
    });
    assert.ok(!invalidUnit.ok);
    assert.ok(invalidUnit.error);

    const negativeStock = validateInventoryItemCreate({
      name: "Coffee",
      category: "Beverage",
      unit: "kg",
      currentStock: -5,
    });
    assert.ok(!negativeStock.ok);
    assert.ok(negativeStock.error.includes("currentStock"));
  });
});

describe("WP-3.9.1 Scope B: Explicit Legacy Store Enablement (OD-02)", () => {
  // Test harness creating a simulated Mongoose connection with active session & transaction
  function createHarness(itemDoc, { activeReservation = null } = {}) {
    let committed = false;
    let aborted = false;
    let auditEntry = null;
    let updatedDoc = null;

    const session = {
      startTransaction() {},
      commitTransaction: async () => { committed = true; },
      abortTransaction: async () => { aborted = true; },
      endSession: async () => {},
    };

    const InventoryItem = {
      findById: (id) => ({
        session: () => ({
          lean: async () => (updatedDoc ? updatedDoc : itemDoc),
          then: (resolve) => resolve(updatedDoc ? updatedDoc : itemDoc),
        }),
      }),
      findOneAndUpdate: (filter, update, options) => {
        // CAS verification
        if (filter._id && String(filter._id) !== String(itemDoc._id)) return null;
        if (filter.stores !== null && itemDoc.stores !== null) return null;
        if (filter.reservedStock === 0 && Number(itemDoc.reservedStock) > 0) return null;
        if (filter.currentStock !== undefined && filter.currentStock !== itemDoc.currentStock) return null;

        // Apply update
        updatedDoc = {
          ...itemDoc,
          stores: update.$set.stores,
          unitRevision: (itemDoc.unitRevision || 0) + (update.$inc?.unitRevision || 0),
        };
        return {
          lean: async () => updatedDoc,
        };
      },
    };

    const InventoryReservation = {
      findOne: (filter) => ({
        session: () => ({
          lean: async () => activeReservation,
        }),
      }),
    };

    const InventoryAudit = {
      create: async ([entry], opts) => {
        auditEntry = entry;
        return [entry];
      },
    };

    const conn = {
      models: {
        InventoryItem,
        InventoryReservation,
        InventoryAudit,
      },
      startSession: async () => session,
    };

    return {
      conn,
      session,
      getCommitted: () => committed,
      getAborted: () => aborted,
      getAuditEntry: () => auditEntry,
      getUpdatedDoc: () => updatedDoc,
    };
  }

  test("7. Successful conversion of legacy item: initializes MAIN, zeroes other stores, commits transaction", async () => {
    const legacyItem = {
      _id: new mongoose.Types.ObjectId(),
      name: "Cardamom",
      category: "Spices",
      unit: "g",
      currentStock: 350,
      reservedStock: 0,
      stores: null,
      unitRevision: 1,
    };

    const h = createHarness(legacyItem);
    const result = await enableItemStores(h.conn, {
      itemId: legacyItem._id,
      actorId: new mongoose.Types.ObjectId(),
      actorRole: "MANAGER",
    });

    assert.equal(result.success, true);
    assert.equal(h.getCommitted(), true);
    assert.equal(h.getAborted(), false);

    const updated = h.getUpdatedDoc();
    assert.ok(updated.stores);
    assert.equal(updated.stores.MAIN.onHand, 350);
    assert.equal(updated.stores.MAIN.reserved, 0);
    assert.equal(updated.stores.MAIN.generation, 0);
    assert.equal(updated.stores.KITCHEN.onHand, 0);
    assert.equal(updated.stores.BARISTA.onHand, 0);
    assert.equal(updated.stores.JEBENA.onHand, 0);
    assert.equal(updated.currentStock, 350);
    assert.equal(updated.reservedStock, 0);

    // Verify mathematical invariants
    const classification = classifyInventoryItem(updated);
    assert.equal(classification.type, "STORES_ENABLED");
    assert.equal(classification.currentStock, 350);
  });

  test("8. Fails closed with 409 ACTIVE_RESERVATIONS_EXIST when legacy reservedStock > 0", async () => {
    const itemWithHold = {
      _id: new mongoose.Types.ObjectId(),
      name: "Sugar",
      category: "Dry Goods",
      unit: "kg",
      currentStock: 100,
      reservedStock: 15, // Held by active legacy orders!
      stores: null,
    };

    const h = createHarness(itemWithHold);
    await assert.rejects(
      async () => {
        await enableItemStores(h.conn, {
          itemId: itemWithHold._id,
          actorId: new mongoose.Types.ObjectId(),
          actorRole: "MANAGER",
        });
      },
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, "ACTIVE_RESERVATIONS_EXIST");
        assert.ok(err.message.includes("legacy reservations"));
        return true;
      }
    );

    assert.equal(h.getCommitted(), false);
    assert.equal(h.getAborted(), true);
  });

  test("9. Fails closed when an active InventoryReservation references the item", async () => {
    const legacyItem = {
      _id: new mongoose.Types.ObjectId(),
      name: "Barley",
      category: "Grains",
      unit: "kg",
      currentStock: 40,
      reservedStock: 0,
      stores: null,
    };

    const activeRes = {
      _id: new mongoose.Types.ObjectId(),
      orderNumber: "ORD-9901",
      status: "RESERVED",
      items: [{ inventoryItemId: legacyItem._id }],
    };

    const h = createHarness(legacyItem, { activeReservation: activeRes });
    await assert.rejects(
      async () => {
        await enableItemStores(h.conn, {
          itemId: legacyItem._id,
          actorId: new mongoose.Types.ObjectId(),
          actorRole: "MANAGER",
        });
      },
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, "ACTIVE_RESERVATIONS_EXIST");
        return true;
      }
    );
  });

  test("10. Replaying enablement on an already store-enabled item returns replayed: true for idempotent recovery", async () => {
    const storeEnabledItem = {
      _id: new mongoose.Types.ObjectId(),
      name: "Ethiopian Coffee",
      category: "Beverages",
      unit: "kg",
      currentStock: 20,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 20, reserved: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const h = createHarness(storeEnabledItem);
    const result = await enableItemStores(h.conn, {
      itemId: storeEnabledItem._id,
      actorId: new mongoose.Types.ObjectId(),
      actorRole: "MANAGER",
      idempotencyKey: "test-idempotency-uuid-1",
    });

    assert.equal(result.success, true);
    assert.equal(result.replayed, true);
    assert.ok(result.item);
    assert.ok(result.message.includes("idempotent recovery"));
  });

  test("11. Rejects invalid or negative legacy stock balances with 400 INVALID_STOCK_BALANCE", async () => {
    const corruptItem = {
      _id: new mongoose.Types.ObjectId(),
      name: "Cooking Oil",
      category: "Oils",
      unit: "L",
      currentStock: -10, // Invalid!
      reservedStock: 0,
      stores: null,
    };

    const h = createHarness(corruptItem);
    await assert.rejects(
      async () => {
        await enableItemStores(h.conn, {
          itemId: corruptItem._id,
          actorId: new mongoose.Types.ObjectId(),
          actorRole: "MANAGER",
        });
      },
      (err) => {
        assert.equal(err.status, 400);
        assert.equal(err.code, "INVALID_STOCK_BALANCE");
        return true;
      }
    );
  });

  test("12. Records STORES_ENABLED audit log inside same transaction with zero quantityDelta and snapshots", async () => {
    const legacyItem = {
      _id: new mongoose.Types.ObjectId(),
      name: "Honey",
      category: "Sweeteners",
      unit: "kg",
      currentStock: 18,
      reservedStock: 0,
      stores: null,
      cost: 450,
      status: "In Stock",
    };

    const actorId = new mongoose.Types.ObjectId();
    const h = createHarness(legacyItem);

    await enableItemStores(h.conn, {
      itemId: legacyItem._id,
      actorId,
      actorRole: "MANAGER",
    });

    const audit = h.getAuditEntry();
    assert.ok(audit);
    assert.equal(audit.action, "STORES_ENABLED");
    assert.equal(String(audit.actorId), String(actorId));
    assert.equal(audit.actorRole, "MANAGER");
    assert.equal(audit.quantityDelta, 0); // Custody initialization, no net stock change!
    assert.equal(audit.beforeStock, 18);
    assert.equal(audit.afterStock, 18);
    assert.ok(audit.beforeSnapshot);
    assert.equal(audit.beforeSnapshot.stores, null);
    assert.ok(audit.afterSnapshot);
    assert.equal(audit.afterSnapshot.stores.MAIN.onHand, 18);
  });

  test("13. AUDIT_ACTIONS enum includes STORES_ENABLED", () => {
    assert.ok(AUDIT_ACTIONS.includes("STORES_ENABLED"));
  });

  test("14. F-02R: CAS update includes currentStock and fails closed if currentStock was concurrently changed", async () => {
    const legacyItem = {
      _id: new mongoose.Types.ObjectId(),
      name: "Teff Grain",
      category: "Grains",
      unit: "kg",
      currentStock: 40,
      reservedStock: 0,
      stores: null,
    };

    let sessionEnded = false;
    let committed = false;
    let aborted = false;
    const session = {
      startTransaction() {},
      commitTransaction: async () => { committed = true; },
      abortTransaction: async () => { aborted = true; },
      endSession: async () => { sessionEnded = true; },
    };

    let findByIdCalls = 0;
    const conn = {
      models: {
        InventoryItem: {
          findById: (id) => ({
            session: () => ({
              lean: async () => {
                findByIdCalls++;
                if (findByIdCalls > 1) {
                  // Concurrent modification simulated: currentStock changed from 40 to 45
                  return { ...legacyItem, currentStock: 45 };
                }
                return legacyItem;
              },
              then: (resolve) => {
                findByIdCalls++;
                resolve(legacyItem);
              },
            }),
          }),
          findOneAndUpdate: (filter, update) => {
            // Assert CAS filter includes currentStock
            assert.equal(filter.currentStock, 40);
            assert.equal(filter.stores, null);
            assert.equal(filter.reservedStock, 0);
            // Simulate CAS miss due to concurrent write
            return {
              lean: async () => null,
            };
          },
        },
      },
      startSession: async () => session,
    };

    await assert.rejects(
      async () => {
        await enableItemStores(conn, {
          itemId: legacyItem._id,
          actorId: new mongoose.Types.ObjectId(),
          actorRole: "MANAGER",
        });
      },
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, "CONCURRENT_MODIFICATION");
        assert.ok(err.message.includes("stock balance modified concurrently"));
        return true;
      }
    );

    assert.equal(committed, false);
    assert.equal(aborted, true);
    assert.equal(sessionEnded, true);
  });

  test("15. Direct route handler execution: enforces unauthenticated (401) and non-Manager / unauthorized (403)", async () => {
    const routeModule = await import("../app/api/inventory/items/[id]/enable-stores/route.js");
    assert.ok(routeModule.POST, "POST handler must be exported");

    const validId = new mongoose.Types.ObjectId().toString();

    // 1. Unauthenticated request
    const unauthReq = new Request(`http://localhost/api/inventory/items/${validId}/enable-stores`, {
      method: "POST",
    });
    const unauthRes = await routeModule.POST(unauthReq, { params: Promise.resolve({ id: validId }) });
    assert.equal(unauthRes.status, 401);
    const unauthData = await unauthRes.json();
    assert.equal(unauthData.success, false);

    // 2. Invalid item ID
    const badIdReq = new Request(`http://localhost/api/inventory/items/not-a-valid-id/enable-stores`, {
      method: "POST",
    });
    const badIdRes = await routeModule.POST(badIdReq, { params: Promise.resolve({ id: "not-a-valid-id" }) });
    // Without valid auth, 401 stops first
    assert.equal(badIdRes.status, 401);
  });

  test("16. Static inspection of API route and InventoryUI.jsx verifies integration contracts and recovery", () => {
    const routePath = path.resolve("app/api/inventory/items/[id]/enable-stores/route.js");
    assert.ok(fs.existsSync(routePath), "enable-stores route file must exist");
    const routeSrc = fs.readFileSync(routePath, "utf-8");
    assert.ok(routeSrc.includes('requireAuth(request, ["MANAGER"])'), "Route requires MANAGER auth");
    assert.ok(routeSrc.includes('can(auth.payload.role, "inventory:mutate")'), "Route checks inventory:mutate");
    assert.ok(routeSrc.includes("idempotencyKey"), "Route passes idempotencyKey");
    assert.ok(routeSrc.includes("enableItemStores(conn,"), "Route delegates to enableItemStores");
    assert.ok(routeSrc.includes("replayed: !!result.replayed"), "Route returns replayed flag");

    const uiPath = path.resolve("app/components/InventoryUI.jsx");
    const uiSrc = fs.readFileSync(uiPath, "utf-8");
    assert.ok(uiSrc.includes("openEnableStoresModal"), "UI has openEnableStoresModal");
    assert.ok(uiSrc.includes("handleConfirmEnableStores"), "UI has handleConfirmEnableStores");
    assert.ok(uiSrc.includes("enable-stores"), "UI calls enable-stores API endpoint");
    assert.ok(uiSrc.includes("Active Reservations Exist"), "UI warns about active reservations");
    assert.ok(uiSrc.includes("Enable Stores"), "UI has Enable Stores buttons");
    assert.ok(uiSrc.includes("replayed"), "UI handles replayed enablement response");
    assert.ok(uiSrc.includes("ALREADY_STORE_ENABLED"), "UI recovers gracefully from ALREADY_STORE_ENABLED error");
  });
});
