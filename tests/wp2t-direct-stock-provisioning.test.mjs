// tests/wp2t-direct-stock-provisioning.test.mjs — WP-2T DIRECT_ITEM Canonical Direct-Stock Provisioning (DB-free)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import mongoose from "mongoose";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  validateDirectStockConfig,
  validateRecipeCreate,
} = await import("../lib/recipeValidation.js");
const {
  configureDirectStockItem,
  DIRECT_ITEM_REQUIRES_TRACKED_POLICY,
  DIRECT_ITEM_EXISTING_RECIPE_CONFLICT,
  DIRECT_ITEM_UNIT_MISMATCH,
  DIRECT_ITEM_LINK_IMMUTABLE,
} = await import("../lib/directStockService.js");
const { serializeRecipe } = await import("../lib/recipeService.js");
const { serializeInventoryItem } = await import("../lib/inventoryService.js");
const { isTrackedRecipeUsable } = await import("../lib/inventoryPolicy.js");
const { prepareInventoryDeduction } = await import("../lib/inventoryDeductionService.js");
const { RECIPE_VERSION_CONFLICT, RecipeWriteError } = await import("../lib/recipeUnitCoordination.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

const MENU_ID = "507f1f77bcf86cd7994390aa";
const RECIPE_ID = "507f1f77bcf86cd799439012";
const INV_ID_1 = "507f1f77bcf86cd7994390b1";
const INV_ID_2 = "507f1f77bcf86cd7994390b2";
const STAFF_ID = "507f1f77bcf86cd7994390cc";

function chain(doc) {
  const q = {
    session() {
      return q;
    },
    select() {
      return q;
    },
    lean: async () => doc,
  };
  return q;
}

function makeFakeConn({
  menuItem = {
    _id: MENU_ID,
    name: { en: "Bottled Water 500ml", am: "ውሃ" },
    categoryType: "DRINK",
    station: "BARISTA",
    targetStation: "BARISTA",
    inventoryPolicy: "TRACKED",
    policyVersion: 1,
    isDeleted: false,
    isAvailable: true,
  },
  existingRecipe = null,
  inventoryDoc = null,
  invSaveError = null,
  recipeSaveError = null,
  auditCreateError = null,
  movementCreateError = null,
  findOneAndUpdateResult = undefined,
} = {}) {
  const savedInventory = [];
  const savedRecipes = [];
  const updatedRecipes = [];
  const audits = [];
  const movements = [];
  const bulkWrites = [];
  const txEvents = [];

  class FakeInventoryItem {
    constructor(data) {
      Object.assign(this, data);
      this._id = new mongoose.Types.ObjectId(INV_ID_1);
      this.unitRevision = 0;
    }
    async save(opts) {
      if (invSaveError) throw invSaveError;
      savedInventory.push({ doc: { ...this }, opts });
      return this;
    }
    toObject() {
      return { ...this };
    }
  }
  FakeInventoryItem.findById = () => chain(inventoryDoc);
  FakeInventoryItem.bulkWrite = async (ops, opts) => {
    bulkWrites.push({ ops, opts });
    return { matchedCount: ops.length };
  };

  class FakeRecipe {
    constructor(data) {
      Object.assign(this, data);
      this._id = new mongoose.Types.ObjectId(RECIPE_ID);
      this.__v = 0;
    }
    async save(opts) {
      if (recipeSaveError) throw recipeSaveError;
      savedRecipes.push({ doc: { ...this }, opts });
      return this;
    }
    toObject() {
      return { ...this };
    }
  }
  FakeRecipe.findOne = () => chain(existingRecipe);
  FakeRecipe.findOneAndUpdate = (filter, update, opts) => {
    updatedRecipes.push({ filter, update, opts });
    if (findOneAndUpdateResult !== undefined) {
      return chain(findOneAndUpdateResult);
    }
    return chain({
      ...existingRecipe,
      ...(update.$set || {}),
      __v: (existingRecipe?.__v ?? 0) + 1,
    });
  };

  const conn = {
    models: {
      MenuItem: {
        findById: () => chain(menuItem),
        find: () => chain(menuItem ? [menuItem] : []),
      },
      Recipe: FakeRecipe,
      InventoryItem: FakeInventoryItem,
      InventoryAudit: {
        create: async (docs, opts) => {
          if (auditCreateError) throw auditCreateError;
          audits.push({ docs, opts });
          return docs;
        },
      },
      StockMovement: {
        create: async (docs, opts) => {
          if (movementCreateError) throw movementCreateError;
          movements.push({ docs, opts });
          return docs;
        },
      },
    },
    async startSession() {
      return {
        startTransaction() {
          txEvents.push("start");
        },
        async commitTransaction() {
          txEvents.push("commit");
        },
        async abortTransaction() {
          txEvents.push("abort");
        },
        async endSession() {
          txEvents.push("end");
        },
      };
    },
  };

  return {
    conn,
    savedInventory,
    savedRecipes,
    updatedRecipes,
    audits,
    movements,
    bulkWrites,
    txEvents,
  };
}

test("WP-2T validation: validateDirectStockConfig enforces required fields and ignores client station/stockGroup/stock", () => {
  const missingMenu = validateDirectStockConfig({ unit: "pcs" });
  assert.equal(missingMenu.ok, undefined);
  assert.match(missingMenu.error, /menuItemId/);

  const badUnit = validateDirectStockConfig({ menuItemId: MENU_ID, unit: "bottle" });
  assert.equal(badUnit.ok, undefined);
  assert.equal(badUnit.code, "AMBIGUOUS_UNIT");

  const badQty = validateDirectStockConfig({
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 0,
  });
  assert.equal(badQty.ok, undefined);

  const valid = validateDirectStockConfig({
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 1,
    initialStock: 24,
    minimumStock: 6,
    cost: 15.5,
    station: "EXTRA",
    stockGroup: "KITCHEN",
    currentStock: 9999,
    reservedStock: 500,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.unit, "pcs");
  assert.equal(valid.data.quantityPerSale, 1);
  assert.equal(valid.data.initialStock, 24);
  assert.equal(valid.data.minimumStock, 6);
  assert.equal(valid.data.cost, 15.5);
  assert.equal("station" in valid.data, false);
  assert.equal("stockGroup" in valid.data, false);
  assert.equal("currentStock" in valid.data, false);
  assert.equal("reservedStock" in valid.data, false);
});

test("WP-2T provisioning: creates canonical InventoryItem in MAIN, audit, Initial movement (when >0), DIRECT_ITEM Recipe, and unitRevision", async () => {
  const {
    conn,
    savedInventory,
    savedRecipes,
    audits,
    movements,
    bulkWrites,
    txEvents,
  } = makeFakeConn();

  const res = await configureDirectStockItem(
    conn,
    {
      menuItemId: MENU_ID,
      unit: "pcs",
      quantityPerSale: 1,
      initialStock: 24,
      minimumStock: 6,
      cost: 12.5,
    },
    { actor: { staffId: STAFF_ID, role: "MANAGER" } }
  );

  assert.equal(res.created, true);
  assert.equal(res.provisionedNewInventoryItem, true);
  assert.equal(res.idempotent, false);

  assert.equal(savedInventory.length, 1);
  const inv = savedInventory[0].doc;
  assert.equal(inv.name, "Bottled Water 500ml");
  assert.equal(inv.stockGroup, "BARISTA");
  assert.equal(inv.category, "Barista Stock");
  assert.equal(inv.currentStock, 24);
  assert.equal(inv.reservedStock, 0);
  assert.equal(inv.minimumStock, 6);
  assert.equal(inv.cost, 12.5);
  assert.equal(inv.status, "In Stock");
  assert.equal(inv.stores.MAIN.onHand, 24);
  assert.equal(inv.stores.BARISTA.onHand, 0);
  assert.equal(inv.stores.KITCHEN.onHand, 0);
  assert.equal(inv.stores.JEBENA.onHand, 0);

  assert.equal(audits.length, 1);
  assert.equal(audits[0].docs[0].action, "ITEM_CREATED");
  assert.equal(audits[0].docs[0].quantityDelta, 24);
  assert.equal(audits[0].docs[0].afterStock, 24);

  assert.equal(movements.length, 1);
  assert.equal(movements[0].docs[0].type, "IN");
  assert.equal(movements[0].docs[0].reason, "Initial");
  assert.equal(movements[0].docs[0].storeId, "MAIN");
  assert.equal(movements[0].docs[0].quantity, 24);
  assert.equal(movements[0].docs[0].totalCost, 300);

  assert.equal(savedRecipes.length, 1);
  assert.equal(savedRecipes[0].doc.type, "DIRECT_ITEM");
  assert.equal(savedRecipes[0].doc.ingredients.length, 1);
  assert.equal(String(savedRecipes[0].doc.ingredients[0].inventoryItemId), INV_ID_1);
  assert.equal(savedRecipes[0].doc.ingredients[0].quantity, 1);
  assert.equal(savedRecipes[0].doc.ingredients[0].unit, "pcs");

  assert.equal(bulkWrites.length, 1);
  assert.deepEqual(txEvents, ["start", "commit", "end"]);
});

test("WP-2T provisioning: initialStock === 0 creates InventoryItem + Audit but NO Initial StockMovement, and HOT_DRINK resolves to JEBENA", async () => {
  const { conn, savedInventory, audits, movements } = makeFakeConn({
    menuItem: {
      _id: MENU_ID,
      name: { en: "Spiced Tea Packet" },
      categoryType: "HOT_DRINK",
      station: "HOT_DRINK",
      targetStation: "HOT_DRINK",
      inventoryPolicy: "TRACKED",
      isDeleted: false,
    },
  });

  const res = await configureDirectStockItem(
    conn,
    { menuItemId: MENU_ID, unit: "pcs", quantityPerSale: 1, initialStock: 0, minimumStock: 5, cost: 0 },
    { actor: { staffId: STAFF_ID, role: "MANAGER" } }
  );

  assert.equal(res.created, true);
  assert.equal(savedInventory[0].doc.stockGroup, "JEBENA");
  assert.equal(savedInventory[0].doc.status, "Out Of Stock");
  assert.equal(savedInventory[0].doc.stores.MAIN.onHand, 0);
  assert.equal(audits.length, 1);
  assert.equal(movements.length, 0);
});

test("WP-2T existing DIRECT_ITEM reuse: idempotent retry & CAS update preserve stock, stores, and avoid duplicate InventoryItem or Initial movement", async () => {
  const existingInv = {
    _id: INV_ID_1,
    name: "Bottled Water 500ml",
    category: "Barista Stock",
    stockGroup: "BARISTA",
    unit: "pcs",
    currentStock: 40,
    reservedStock: 5,
    minimumStock: 6,
    cost: 12.5,
    stores: {
      MAIN: { onHand: 30, reserved: 0, generation: 1 },
      BARISTA: { onHand: 10, reserved: 5, generation: 2 },
      KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
      JEBENA: { onHand: 0, reserved: 0, generation: 0 },
    },
  };
  const existingRecipe = {
    _id: RECIPE_ID,
    menuItemId: MENU_ID,
    type: "DIRECT_ITEM",
    isActive: true,
    __v: 3,
    ingredients: [{ inventoryItemId: INV_ID_1, quantity: 1, unit: "pcs" }],
  };

  // Idempotent retry
  const idem = makeFakeConn({ existingRecipe, inventoryDoc: existingInv });
  const idemRes = await configureDirectStockItem(idem.conn, {
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 1,
    initialStock: 100, // ignored on existing
  });
  assert.equal(idemRes.created, false);
  assert.equal(idemRes.provisionedNewInventoryItem, false);
  assert.equal(idemRes.idempotent, true);
  assert.equal(idem.savedInventory.length, 0);
  assert.equal(idem.movements.length, 0);
  assert.equal(idem.updatedRecipes.length, 0);
  assert.equal(idemRes.invDoc.currentStock, 40);
  assert.equal(idemRes.invDoc.reservedStock, 5);

  // Stale CAS version fails
  const stale = makeFakeConn({ existingRecipe, inventoryDoc: existingInv });
  await assert.rejects(
    () =>
      configureDirectStockItem(stale.conn, {
        menuItemId: MENU_ID,
        unit: "pcs",
        quantityPerSale: 2,
        version: 1,
      }),
    (err) => err instanceof RecipeWriteError && err.status === 409 && err.code === RECIPE_VERSION_CONFLICT
  );

  // Incompatible unit fails closed
  const badUnit = makeFakeConn({ existingRecipe, inventoryDoc: existingInv });
  await assert.rejects(
    () =>
      configureDirectStockItem(badUnit.conn, {
        menuItemId: MENU_ID,
        unit: "L",
        quantityPerSale: 1,
        version: 3,
      }),
    (err) => err instanceof RecipeWriteError && err.status === 409 && err.code === DIRECT_ITEM_UNIT_MISMATCH
  );

  // Relinking to another inventory item fails closed
  const relink = makeFakeConn({ existingRecipe, inventoryDoc: existingInv });
  await assert.rejects(
    () =>
      configureDirectStockItem(relink.conn, {
        menuItemId: MENU_ID,
        unit: "pcs",
        quantityPerSale: 1,
        inventoryItemId: INV_ID_2,
        version: 3,
      }),
    (err) => err instanceof RecipeWriteError && err.status === 409 && err.code === DIRECT_ITEM_LINK_IMMUTABLE
  );

  // Valid quantity update via CAS
  const upd = makeFakeConn({ existingRecipe, inventoryDoc: existingInv });
  const updRes = await configureDirectStockItem(upd.conn, {
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 2,
    version: 3,
  });
  assert.equal(updRes.created, false);
  assert.equal(updRes.idempotent, false);
  assert.equal(upd.updatedRecipes.length, 1);
  assert.equal(upd.bulkWrites.length, 1);
});

test("WP-2T optional shared-stock link reuses existing InventoryItem without provisioning duplicate or Initial movement", async () => {
  const existingInv = {
    _id: INV_ID_2,
    name: "Shared Soda Can",
    stockGroup: "BARISTA",
    unit: "pcs",
    currentStock: 18,
    reservedStock: 2,
  };
  const { conn, savedInventory, savedRecipes, movements, audits } = makeFakeConn({
    inventoryDoc: existingInv,
  });

  const res = await configureDirectStockItem(conn, {
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 1,
    inventoryItemId: INV_ID_2,
  });

  assert.equal(res.created, true);
  assert.equal(res.provisionedNewInventoryItem, false);
  assert.equal(savedInventory.length, 0);
  assert.equal(movements.length, 0);
  assert.equal(audits.length, 0);
  assert.equal(savedRecipes.length, 1);
  assert.equal(String(savedRecipes[0].doc.ingredients[0].inventoryItemId), INV_ID_2);
});

test("WP-2T concurrency & rollback: duplicate key (11000) or audit/movement failure aborts transaction with no commit", async () => {
  const dupErr = Object.assign(new Error("E11000"), { code: 11000 });
  const dup = makeFakeConn({ recipeSaveError: dupErr });
  await assert.rejects(
    () => configureDirectStockItem(dup.conn, { menuItemId: MENU_ID, unit: "pcs", quantityPerSale: 1, initialStock: 5 }),
    (err) => err instanceof RecipeWriteError && err.status === 409
  );
  assert.ok(dup.txEvents.includes("abort"));
  assert.equal(dup.txEvents.includes("commit"), false);

  const auditFail = makeFakeConn({ auditCreateError: new Error("audit failed") });
  await assert.rejects(
    () => configureDirectStockItem(auditFail.conn, { menuItemId: MENU_ID, unit: "pcs", quantityPerSale: 1, initialStock: 5 }),
    /audit failed/
  );
  assert.ok(auditFail.txEvents.includes("abort"));
  assert.equal(auditFail.txEvents.includes("commit"), false);

  const moveFail = makeFakeConn({ movementCreateError: new Error("movement failed") });
  await assert.rejects(
    () => configureDirectStockItem(moveFail.conn, { menuItemId: MENU_ID, unit: "pcs", quantityPerSale: 1, initialStock: 5 }),
    /movement failed/
  );
  assert.ok(moveFail.txEvents.includes("abort"));
  assert.equal(moveFail.txEvents.includes("commit"), false);
});

test("WP-2T policy & security: rejects deleted, UNTRACKED, UNKNOWN, composed RECIPE, and verifies Manager route auth", async () => {
  const deleted = makeFakeConn({ menuItem: { _id: MENU_ID, isDeleted: true, inventoryPolicy: "TRACKED", station: "BARISTA" } });
  await assert.rejects(
    () => configureDirectStockItem(deleted.conn, { menuItemId: MENU_ID, unit: "pcs" }),
    (err) => err instanceof RecipeWriteError && err.status === 404
  );

  for (const policy of ["UNTRACKED", null, "EXTERNAL"]) {
    const c = makeFakeConn({
      menuItem: { _id: MENU_ID, name: { en: "Item" }, station: "BARISTA", inventoryPolicy: policy, isDeleted: false },
    });
    await assert.rejects(
      () => configureDirectStockItem(c.conn, { menuItemId: MENU_ID, unit: "pcs" }),
      (err) => err instanceof RecipeWriteError && err.status === 409 && err.code === DIRECT_ITEM_REQUIRES_TRACKED_POLICY
    );
  }

  const composed = makeFakeConn({
    existingRecipe: { _id: RECIPE_ID, menuItemId: MENU_ID, type: "RECIPE", ingredients: [{ inventoryItemId: INV_ID_1, quantity: 100, unit: "g" }] },
  });
  await assert.rejects(
    () => configureDirectStockItem(composed.conn, { menuItemId: MENU_ID, unit: "pcs" }),
    (err) => err instanceof RecipeWriteError && err.status === 409 && err.code === DIRECT_ITEM_EXISTING_RECIPE_CONFLICT
  );

  const routeSrc = read("app/api/recipes/direct-stock/route.js");
  assert.match(routeSrc, /requireAuth\(request,\s*\[ROLES\.MANAGER\]\)/);
  assert.match(routeSrc, /can\(auth\.payload\.role,\s*"recipe:mutate"\)/);
  assert.match(routeSrc, /can\(auth\.payload\.role,\s*"inventory:mutate"\)/);
});

test("WP-2T compatibility: RECIPE validation unchanged; provisioned DIRECT_ITEM serializes and feeds inventoryDeductionService", async () => {
  const recipeCheck = validateRecipeCreate({
    menuItemId: MENU_ID,
    type: "RECIPE",
    ingredients: [
      { inventoryItemId: INV_ID_1, quantity: 100, unit: "g" },
      { inventoryItemId: INV_ID_2, quantity: 50, unit: "ml" },
    ],
  });
  assert.equal(recipeCheck.ok, true);
  assert.equal(recipeCheck.data.type, "RECIPE");

  const { conn } = makeFakeConn();
  const res = await configureDirectStockItem(conn, {
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 1,
    initialStock: 10,
  });

  const serializedRecipe = serializeRecipe(
    res.recipeDoc,
    new Map([[String(res.menuDoc._id), res.menuDoc]]),
    new Map([[String(res.invDoc._id), res.invDoc]])
  );
  assert.equal(serializedRecipe.type, "DIRECT_ITEM");
  assert.equal(serializedRecipe.ingredientsCount, 1);
  assert.equal(isTrackedRecipeUsable(res.recipeDoc), true);

  const serializedInv = serializeInventoryItem(res.invDoc);
  assert.equal(serializedInv.stockGroup, "BARISTA");
  assert.equal(serializedInv.stores.MAIN.onHand, 10);

  const plan = await prepareInventoryDeduction(
    {
      _id: "507f1f77bcf86cd7994390dd",
      items: [{ itemId: MENU_ID, quantity: 3, name: "Bottled Water 500ml", inventoryPolicySnapshot: "TRACKED" }],
      inventoryRecipeSnapshot: {
        capturedAt: new Date(),
        recipes: [{ menuItemId: MENU_ID, recipeId: RECIPE_ID, ingredients: res.recipeDoc.ingredients }],
      },
    },
    { connection: conn }
  );
  assert.equal(plan.unresolved.length, 0);
  assert.equal(plan.ingredients.length, 1);
  assert.equal(plan.ingredients[0].quantity, 3);
  assert.equal(plan.ingredients[0].unit, "pcs");
});
