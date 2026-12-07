// WP-1 Multi-Store Schema Foundation Contract Tests (DB-Free).
//
// Verifies:
//   1. Canonical store definitions: MAIN, KITCHEN, BARISTA, JEBENA.
//   2. Normalization and validation functions for stores.
//   3. InventoryItem schema extension with optional stores structure.
//   4. Store balance schema fields: onHand, reserved, generation (Number >= 0).
//   5. Legacy InventoryItem compatibility: stores defaults to null.
//   6. Recipe type discriminator: RECIPE, DIRECT_ITEM.
//   7. Legacy Recipe compatibility: type defaults to null.
//   8. StockMovement optional store tracking fields: storeId, fromStore, toStore, transferId.
//   9. StockMovement existing idempotency and index contracts remain intact.
//
// These tests are purely in-memory and require zero database or network access.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import mongoose from "mongoose";

import {
  INVENTORY_STORE,
  INVENTORY_STORE_VALUES,
  INVENTORY_STORE_LABELS,
  isInventoryStore,
  normalizeInventoryStore,
  inventoryStoreLabel,
} from "../lib/inventoryStores.js";
import { InventoryItemSchema } from "../lib/models/InventoryItem.js";
import { RecipeSchema, RECIPE_TYPES, RECIPE_TYPE_VALUES } from "../lib/models/Recipe.js";
import { StockMovementSchema } from "../lib/models/StockMovement.js";

describe("WP-1 Canonical Store Definitions", () => {
  test("defines exactly four canonical stores", () => {
    assert.deepEqual(INVENTORY_STORE_VALUES, ["MAIN", "KITCHEN", "BARISTA", "JEBENA"]);
    assert.equal(INVENTORY_STORE.MAIN, "MAIN");
    assert.equal(INVENTORY_STORE.KITCHEN, "KITCHEN");
    assert.equal(INVENTORY_STORE.BARISTA, "BARISTA");
    assert.equal(INVENTORY_STORE.JEBENA, "JEBENA");
  });

  test("validates store values correctly", () => {
    assert.equal(isInventoryStore("MAIN"), true);
    assert.equal(isInventoryStore("KITCHEN"), true);
    assert.equal(isInventoryStore("BARISTA"), true);
    assert.equal(isInventoryStore("JEBENA"), true);
    assert.equal(isInventoryStore("HOT_DRINK"), false);
    assert.equal(isInventoryStore("EXTRA"), false);
    assert.equal(isInventoryStore("INVALID"), false);
    assert.equal(isInventoryStore(null), false);
    assert.equal(isInventoryStore(""), false);
  });

  test("normalizes store names with trimming and upper-casing", () => {
    assert.equal(normalizeInventoryStore("main"), "MAIN");
    assert.equal(normalizeInventoryStore("  kitchen  "), "KITCHEN");
    assert.equal(normalizeInventoryStore("Barista"), "BARISTA");
    assert.equal(normalizeInventoryStore("jebena"), "JEBENA");
    assert.equal(normalizeInventoryStore(""), null);
    assert.equal(normalizeInventoryStore(null), null);
    assert.equal(normalizeInventoryStore(undefined), null);
    assert.equal(normalizeInventoryStore("unknown"), null);
  });

  test("returns human-readable labels", () => {
    assert.equal(inventoryStoreLabel("MAIN"), "Main Store");
    assert.equal(inventoryStoreLabel("KITCHEN"), "Kitchen Store");
    assert.equal(inventoryStoreLabel("BARISTA"), "Barista Store");
    assert.equal(inventoryStoreLabel("JEBENA"), "Jebena Buna Store");
    assert.equal(inventoryStoreLabel("unknown"), null);
  });
});

describe("WP-1 InventoryItem Store Balance Schema Foundation", () => {
  // Create an in-memory disconnected model for schema validation
  const DummyItem = mongoose.model("TestInventoryItemWP1", InventoryItemSchema);

  test("preserves legacy document instantiation without stores", () => {
    const doc = new DummyItem({
      name: "Whole Milk",
      category: "Dairy",
      unit: "L",
      currentStock: 10,
      reservedStock: 2,
    });

    assert.equal(doc.name, "Whole Milk");
    assert.equal(doc.currentStock, 10);
    assert.equal(doc.reservedStock, 2);
    assert.equal(doc.stores, null);
    const err = doc.validateSync();
    assert.equal(err, undefined);
  });

  test("allows populating optional store balances with onHand, reserved, and generation", () => {
    const doc = new DummyItem({
      name: "Espresso Beans",
      category: "Coffee",
      unit: "kg",
      currentStock: 25,
      reservedStock: 5,
      stores: {
        MAIN: { onHand: 20, reserved: 2, generation: 1 },
        BARISTA: { onHand: 5, reserved: 3, generation: 2 },
      },
    });

    assert.equal(doc.stores.MAIN.onHand, 20);
    assert.equal(doc.stores.MAIN.reserved, 2);
    assert.equal(doc.stores.MAIN.generation, 1);
    assert.equal(doc.stores.BARISTA.onHand, 5);
    assert.equal(doc.stores.BARISTA.reserved, 3);
    assert.equal(doc.stores.BARISTA.generation, 2);
    const err = doc.validateSync();
    assert.equal(err, undefined);
  });

  test("rejects negative store quantities", () => {
    const doc = new DummyItem({
      name: "Sugar",
      category: "Dry Goods",
      unit: "kg",
      stores: {
        MAIN: { onHand: -5, reserved: 0, generation: 0 },
      },
    });

    const err = doc.validateSync();
    assert.ok(err);
    assert.ok(err.errors["stores.MAIN.onHand"]);
  });

  test("rejects negative reserved quantities in stores", () => {
    const doc = new DummyItem({
      name: "Sugar",
      category: "Dry Goods",
      unit: "kg",
      stores: {
        MAIN: { onHand: 10, reserved: -1, generation: 0 },
      },
    });

    const err = doc.validateSync();
    assert.ok(err);
    assert.ok(err.errors["stores.MAIN.reserved"]);
  });
});

describe("WP-1 Recipe Type Discriminator Foundation", () => {
  const DummyRecipe = mongoose.model("TestRecipeWP1", RecipeSchema);

  test("defines canonical recipe type constants", () => {
    assert.deepEqual(RECIPE_TYPE_VALUES, ["RECIPE", "DIRECT_ITEM"]);
    assert.equal(RECIPE_TYPES.RECIPE, "RECIPE");
    assert.equal(RECIPE_TYPES.DIRECT_ITEM, "DIRECT_ITEM");
  });

  test("instantiates legacy recipe without type as null", () => {
    const doc = new DummyRecipe({
      menuItemId: new mongoose.Types.ObjectId(),
      ingredients: [
        {
          inventoryItemId: new mongoose.Types.ObjectId(),
          quantity: 1,
          unit: "kg",
        },
      ],
    });

    assert.equal(doc.type, null);
    assert.equal(doc.isActive, true);
    const err = doc.validateSync();
    assert.equal(err, undefined);
  });

  test("accepts valid recipe types", () => {
    const r1 = new DummyRecipe({
      menuItemId: new mongoose.Types.ObjectId(),
      type: "RECIPE",
    });
    assert.equal(r1.type, "RECIPE");
    assert.equal(r1.validateSync(), undefined);

    const r2 = new DummyRecipe({
      menuItemId: new mongoose.Types.ObjectId(),
      type: "DIRECT_ITEM",
    });
    assert.equal(r2.type, "DIRECT_ITEM");
    assert.equal(r2.validateSync(), undefined);
  });

  test("rejects unknown recipe types", () => {
    const doc = new DummyRecipe({
      menuItemId: new mongoose.Types.ObjectId(),
      type: "INVALID_TYPE",
    });

    const err = doc.validateSync();
    assert.ok(err);
    assert.ok(err.errors.type);
  });
});

describe("WP-1 StockMovement Multi-Store Fields Foundation", () => {
  const DummyMovement = mongoose.model("TestStockMovementWP1", StockMovementSchema);

  test("instantiates legacy movement without store fields as null", () => {
    const doc = new DummyMovement({
      item: new mongoose.Types.ObjectId(),
      type: "IN",
      quantity: 50,
      reason: "Purchase",
    });

    assert.equal(doc.storeId, null);
    assert.equal(doc.fromStore, null);
    assert.equal(doc.toStore, null);
    assert.equal(doc.transferId, null);
    const err = doc.validateSync();
    assert.equal(err, undefined);
  });

  test("accepts valid store fields and transferId", () => {
    const doc = new DummyMovement({
      item: new mongoose.Types.ObjectId(),
      type: "OUT",
      quantity: 10,
      reason: "Correction",
      storeId: "MAIN",
      fromStore: "MAIN",
      toStore: "BARISTA",
      transferId: "TR-2026-0001",
    });

    assert.equal(doc.storeId, "MAIN");
    assert.equal(doc.fromStore, "MAIN");
    assert.equal(doc.toStore, "BARISTA");
    assert.equal(doc.transferId, "TR-2026-0001");
    const err = doc.validateSync();
    assert.equal(err, undefined);
  });

  test("rejects invalid store values in storeId, fromStore, or toStore", () => {
    const doc = new DummyMovement({
      item: new mongoose.Types.ObjectId(),
      type: "OUT",
      quantity: 10,
      storeId: "INVALID_STORE",
    });

    const err = doc.validateSync();
    assert.ok(err);
    assert.ok(err.errors.storeId);
  });

  test("preserves existing idempotency key and compound index definitions", () => {
    const indexes = StockMovementSchema.indexes();
    // Check that refOrderId + reason + item unique partial index exists
    const saleDeductionIndex = indexes.find(
      (idx) => idx[0].refOrderId === 1 && idx[0].reason === 1 && idx[0].item === 1
    );
    assert.ok(saleDeductionIndex, "Expected refOrderId_1_reason_1_item_1 index to exist");
    assert.equal(saleDeductionIndex[1].unique, true);

    // Check that idempotencyKey index exists
    const idempotencyIndex = indexes.find((idx) => idx[0].idempotencyKey === 1);
    assert.ok(idempotencyIndex, "Expected idempotencyKey_1 index to exist");
    assert.equal(idempotencyIndex[1].unique, true);
  });
});
