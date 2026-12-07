// tests/wp3-8-1-store-read-serializers.test.mjs — WP-3.8.1 Multi-Store Read-Layer Exposure Test Suite
//
// DB-free unit suite verifying:
// 1. Store balance serialization across all four canonical stores (MAIN, KITCHEN, BARISTA, JEBENA)
// 2. Correct available balance calculation (onHand - reserved, non-negative)
// 3. Missing, null, and legacy store structures (stores: null preserved without fabricated balances)
// 4. Invalid or inconsistent store balance data handled safely (non-numeric, negative values normalized)
// 5. Existing item fields preserved identically
// 6. Movement serialization exposes storeId when present
// 7. Movement serialization exposes fromStore, toStore, and transferId when present
// 8. Legacy movement records with absent metadata (null/undefined fields preserved)
// 9. No accidental serialization of unrelated internal fields
// 10. API route query/select contract verification (asserts 'stores' in items query, store fields in movements query)
// 11. Manager authorization guard checks on items and movements routes

import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  serializeInventoryItem,
  serializeMovement,
} = await import("../lib/inventoryService.js");

const {
  INVENTORY_STORE_VALUES,
} = await import("../lib/inventoryStores.js");

describe("WP-3.8.1 Multi-Store Read-Layer Exposure Suite", () => {
  test("1. Item serializer faithfully exposes all 4 canonical stores with onHand, reserved, available, and generation", () => {
    const rawDoc = {
      _id: new mongoose.Types.ObjectId(),
      name: "Single Origin Beans",
      category: "Coffee Beans",
      stockGroup: "BARISTA",
      unit: "g",
      currentStock: 120,
      reservedStock: 20,
      minimumStock: 50,
      cost: 45,
      supplier: new mongoose.Types.ObjectId(),
      status: "In Stock",
      createdAt: new Date("2026-11-01T10:00:00Z"),
      updatedAt: new Date("2026-11-20T12:00:00Z"),
      stores: {
        MAIN: { onHand: 70, reserved: 10, generation: 3 },
        KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
        BARISTA: { onHand: 50, reserved: 10, generation: 4 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
    };

    const serialized = serializeInventoryItem(rawDoc);

    // Verify existing fields
    assert.equal(serialized._id, String(rawDoc._id));
    assert.equal(serialized.id, String(rawDoc._id));
    assert.equal(serialized.name, "Single Origin Beans");
    assert.equal(serialized.category, "Coffee Beans");
    assert.equal(serialized.stockGroup, "BARISTA");
    assert.equal(serialized.unit, "g");
    assert.equal(serialized.currentStock, 120);
    assert.equal(serialized.reservedStock, 20);
    assert.equal(serialized.availableStock, 100);
    assert.equal(serialized.minimumStock, 50);
    assert.equal(serialized.cost, 45);
    assert.equal(serialized.supplier, String(rawDoc.supplier));
    assert.equal(serialized.status, "In Stock");

    // Verify multi-store serialization
    assert.ok(serialized.stores, "stores map must be present");
    for (const store of INVENTORY_STORE_VALUES) {
      assert.ok(store in serialized.stores, `Store ${store} must be present in stores map`);
    }

    assert.deepEqual(serialized.stores.MAIN, {
      onHand: 70,
      reserved: 10,
      available: 60,
      generation: 3,
    });

    assert.deepEqual(serialized.stores.BARISTA, {
      onHand: 50,
      reserved: 10,
      available: 40,
      generation: 4,
    });

    assert.deepEqual(serialized.stores.KITCHEN, {
      onHand: 0,
      reserved: 0,
      available: 0,
      generation: 0,
    });

    assert.deepEqual(serialized.stores.JEBENA, {
      onHand: 0,
      reserved: 0,
      available: 0,
      generation: 0,
    });
  });

  test("2. Legacy item records without stores (stores: null) preserve stores: null without fabricating balances", () => {
    const rawLegacyDoc = {
      _id: new mongoose.Types.ObjectId(),
      name: "Legacy Powder",
      category: "Dry Goods",
      stockGroup: null,
      unit: "pcs",
      currentStock: 35,
      reservedStock: 5,
      minimumStock: 10,
      cost: 15,
      supplier: null,
      status: "In Stock",
      stores: null,
    };

    const serialized = serializeInventoryItem(rawLegacyDoc);
    assert.equal(serialized.stores, null, "Legacy item must retain stores: null");
    assert.equal(serialized.currentStock, 35);
    assert.equal(serialized.availableStock, 30);
  });

  test("3. Partially populated stores map sets uninitialized canonical stores to null", () => {
    const rawDoc = {
      _id: new mongoose.Types.ObjectId(),
      name: "Kitchen Salt",
      category: "Condiments",
      unit: "kg",
      currentStock: 10,
      reservedStock: 0,
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1 },
        // KITCHEN, BARISTA, JEBENA missing
      },
    };

    const serialized = serializeInventoryItem(rawDoc);
    assert.ok(serialized.stores);
    assert.deepEqual(serialized.stores.MAIN, {
      onHand: 10,
      reserved: 0,
      available: 10,
      generation: 1,
    });
    assert.equal(serialized.stores.KITCHEN, null);
    assert.equal(serialized.stores.BARISTA, null);
    assert.equal(serialized.stores.JEBENA, null);
  });

  test("4. Invalid or corrupted numeric balances are sanitized safely to non-negative numbers", () => {
    const rawDoc = {
      _id: new mongoose.Types.ObjectId(),
      name: "Test Item",
      unit: "pcs",
      stores: {
        MAIN: { onHand: "not-a-number", reserved: -5, generation: undefined },
      },
    };

    const serialized = serializeInventoryItem(rawDoc);
    assert.deepEqual(serialized.stores.MAIN, {
      onHand: 0,
      reserved: 0,
      available: 0,
      generation: 0,
    });
  });

  test("5. Movement serializer exposes storeId for single-store movement", () => {
    const rawMovement = {
      _id: new mongoose.Types.ObjectId(),
      item: new mongoose.Types.ObjectId(),
      storeId: "BARISTA",
      type: "OUT",
      quantity: 5,
      unit: "g",
      unitCost: 10,
      totalCost: 50,
      reason: "Waste",
      createdBy: new mongoose.Types.ObjectId(),
      notes: "Milk spillage in barista prep",
      createdAt: new Date("2026-11-25T14:30:00Z"),
    };

    const serialized = serializeMovement(rawMovement);
    assert.equal(serialized.storeId, "BARISTA");
    assert.equal(serialized.fromStore, null);
    assert.equal(serialized.toStore, null);
    assert.equal(serialized.transferId, null);
    assert.equal(serialized.type, "OUT");
    assert.equal(serialized.quantity, 5);
    assert.equal(serialized.reason, "Waste");
    assert.equal(serialized.notes, "Milk spillage in barista prep");
  });

  test("6. Movement serializer exposes fromStore, toStore, and transferId for inter-store transfer legs", () => {
    const rawOutTransfer = {
      _id: new mongoose.Types.ObjectId(),
      item: new mongoose.Types.ObjectId(),
      storeId: "MAIN",
      fromStore: "MAIN",
      toStore: "KITCHEN",
      transferId: "tx-ref-12345678",
      type: "OUT",
      quantity: 20,
      unit: "g",
      reason: "Transfer",
      notes: "Weekly restock (Transfer OUT: MAIN -> KITCHEN)",
      createdAt: new Date("2026-11-26T08:00:00Z"),
    };

    const serializedOut = serializeMovement(rawOutTransfer);
    assert.equal(serializedOut.storeId, "MAIN");
    assert.equal(serializedOut.fromStore, "MAIN");
    assert.equal(serializedOut.toStore, "KITCHEN");
    assert.equal(serializedOut.transferId, "tx-ref-12345678");
    assert.equal(serializedOut.type, "OUT");
    assert.equal(serializedOut.quantity, 20);
    assert.equal(serializedOut.reason, "Transfer");

    const rawInTransfer = {
      _id: new mongoose.Types.ObjectId(),
      item: rawOutTransfer.item,
      storeId: "KITCHEN",
      fromStore: "MAIN",
      toStore: "KITCHEN",
      transferId: "tx-ref-12345678",
      type: "IN",
      quantity: 20,
      unit: "g",
      reason: "Transfer",
      notes: "Weekly restock (Transfer IN: MAIN -> KITCHEN)",
      createdAt: new Date("2026-11-26T08:00:00Z"),
    };

    const serializedIn = serializeMovement(rawInTransfer);
    assert.equal(serializedIn.storeId, "KITCHEN");
    assert.equal(serializedIn.fromStore, "MAIN");
    assert.equal(serializedIn.toStore, "KITCHEN");
    assert.equal(serializedIn.transferId, "tx-ref-12345678");
    assert.equal(serializedIn.type, "IN");
    assert.equal(serializedIn.quantity, 20);
  });

  test("7. Legacy movements without store fields preserve null values cleanly", () => {
    const rawLegacyMov = {
      _id: new mongoose.Types.ObjectId(),
      item: new mongoose.Types.ObjectId(),
      type: "ADJUSTMENT",
      quantity: 3,
      reason: "Correction",
      notes: "Count correction",
    };

    const serialized = serializeMovement(rawLegacyMov);
    assert.equal(serialized.storeId, null);
    assert.equal(serialized.fromStore, null);
    assert.equal(serialized.toStore, null);
    assert.equal(serialized.transferId, null);
    assert.equal(serialized.quantity, 3);
  });

  test("8. No accidental leakage of internal/sensitive fields during serialization", () => {
    const rawDocWithSecrets = {
      _id: new mongoose.Types.ObjectId(),
      name: "Secret Recipe Item",
      __v: 5,
      _secretField: "do_not_leak",
      internalNotes: "internal only",
      stores: {
        MAIN: { onHand: 10, reserved: 0, generation: 1, _internalHash: "xyz" },
      },
    };

    const serialized = serializeInventoryItem(rawDocWithSecrets);
    assert.equal(serialized.__v, undefined);
    assert.equal(serialized._secretField, undefined);
    assert.equal(serialized.internalNotes, undefined);
    assert.equal(serialized.stores.MAIN._internalHash, undefined);
    assert.deepEqual(Object.keys(serialized.stores.MAIN).sort(), ["available", "generation", "onHand", "reserved"].sort());
  });

  test("9. API route query selection inspects stores in /api/inventory/items and store fields in /api/inventory/movements", () => {
    const itemsRouteSrc = fs.readFileSync("app/api/inventory/items/route.js", "utf8");
    assert.ok(itemsRouteSrc.includes(".select("), "items route must use .select()");
    assert.ok(itemsRouteSrc.includes("stores"), "items route select query must include 'stores'");
    assert.ok(itemsRouteSrc.includes("requireAuth(request, [\"MANAGER\"])"), "items route must enforce MANAGER auth");

    const movementsRouteSrc = fs.readFileSync("app/api/inventory/movements/route.js", "utf8");
    assert.ok(movementsRouteSrc.includes("listScopedMovements"), "movements route must delegate to listScopedMovements");
    assert.ok(movementsRouteSrc.includes("serializeMovement"), "movements route must serialize via serializeMovement");
    assert.ok(movementsRouteSrc.includes("storeId"), "movements route must support storeId filtering");
    assert.ok(movementsRouteSrc.includes("requireAuth(request, [\"MANAGER\"])"), "movements route must enforce MANAGER auth");

    const serializerSrc = fs.readFileSync("lib/inventoryService.js", "utf8");
    assert.ok(serializerSrc.includes("fromStore"), "serializeMovement must preserve fromStore");
    assert.ok(serializerSrc.includes("toStore"), "serializeMovement must preserve toStore");
    assert.ok(serializerSrc.includes("transferId"), "serializeMovement must preserve transferId");
  });
});
