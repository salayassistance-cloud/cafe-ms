// tests/wp2p-direct-item-recipe.test.mjs — WP-2P DIRECT_ITEM Recipe Support tests (DB-free)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import mongoose from 'mongoose';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

register(new URL('./helpers/pos-phase25-loader.mjs', import.meta.url));

const {
  validateRecipeCreate,
  validateRecipeUpdate,
  INVALID_RECIPE_TYPE,
  DIRECT_ITEM_SINGLE_INGREDIENT,
} = await import('../lib/recipeValidation.js');
const { serializeRecipe } = await import('../lib/recipeService.js');
const { createRecipe, updateRecipe, deactivateRecipe } = await import('../lib/recipeWriteService.js');
const { buildRecipeEditPatch } = await import('../lib/recipeEditDraft.js');
const { isTrackedRecipeUsable } = await import('../lib/inventoryPolicy.js');
const { RECIPE_VERSION_CONFLICT, RecipeWriteError } = await import('../lib/recipeUnitCoordination.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

const RECIPE_ID = '507f1f77bcf86cd799439012';
const MENU_ID = '507f1f77bcf86cd7994390aa';
const INV_BARISTA_1 = '507f1f77bcf86cd7994390b1';
const INV_BARISTA_2 = '507f1f77bcf86cd7994390b2';
const INV_KITCHEN_1 = '507f1f77bcf86cd7994390k1';
const STAFF_ID = '507f1f77bcf86cd7994390cc';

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
  currentRecipe = null,
  existingRecipe = null,
  menuItem = { _id: MENU_ID, name: { en: 'Bottled Water' }, categoryType: 'DRINK', station: 'BARISTA', targetStation: 'BARISTA', isDeleted: false },
  inventoryDocs = [{ _id: INV_BARISTA_1, name: 'Water Bottle 500ml', unit: 'pcs', stockGroup: 'BARISTA', currentStock: 50 }],
} = {}) {
  const writes = [];
  const audits = [];

  class FakeRecipe {
    constructor(data) {
      Object.assign(this, data);
      this._id = new mongoose.Types.ObjectId(RECIPE_ID);
      this.__v = 0;
    }
    async save() {
      writes.push({ op: 'create', doc: { ...this } });
      return this;
    }
    toObject() {
      return { ...this };
    }
  }
  FakeRecipe.findById = () => chain(currentRecipe);
  FakeRecipe.findOne = () => chain(existingRecipe);
  FakeRecipe.findOneAndUpdate = (filter, update) => {
    writes.push({ op: 'update', filter, update });
    return chain({ ...currentRecipe, ...(update.$set || {}), __v: (currentRecipe?.__v ?? 0) + 1 });
  };

  const conn = {
    models: {
      Recipe: FakeRecipe,
      MenuItem: { findById: () => chain(menuItem) },
      InventoryItem: {
        find: () => chain(inventoryDocs),
        bulkWrite: async (ops) => ({ matchedCount: ops.length }),
      },
      InventoryAudit: {
        create: async (docs, opts) => {
          audits.push({ docs, opts });
          return docs;
        },
      },
    },
    async startSession() {
      return {
        startTransaction() {},
        async commitTransaction() {},
        async abortTransaction() {},
        async endSession() {},
      };
    },
  };

  return { conn, writes, audits };
}

test('WP-2P: validateRecipeCreate enforces RECIPE vs DIRECT_ITEM rules', () => {
  const validDirect = validateRecipeCreate({
    menuItemId: MENU_ID,
    type: 'DIRECT_ITEM',
    ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
  });
  assert.equal(validDirect.ok, true);
  assert.equal(validDirect.data.type, 'DIRECT_ITEM');

  // Default type when omitted is RECIPE
  const defaultRecipe = validateRecipeCreate({
    menuItemId: MENU_ID,
    ingredients: [
      { inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' },
      { inventoryItemId: INV_BARISTA_2, quantity: 2, unit: 'ml' },
    ],
  });
  assert.equal(defaultRecipe.ok, true);
  assert.equal(defaultRecipe.data.type, 'RECIPE');

  // DIRECT_ITEM with 0 ingredients rejected
  const zeroDirect = validateRecipeCreate({
    menuItemId: MENU_ID,
    type: 'DIRECT_ITEM',
    ingredients: [],
  });
  assert.ok(!zeroDirect.ok);

  // DIRECT_ITEM with 2 ingredients rejected
  const twoDirect = validateRecipeCreate({
    menuItemId: MENU_ID,
    type: 'DIRECT_ITEM',
    ingredients: [
      { inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' },
      { inventoryItemId: INV_BARISTA_2, quantity: 1, unit: 'pcs' },
    ],
  });
  assert.equal(twoDirect.code, DIRECT_ITEM_SINGLE_INGREDIENT);

  // Invalid type rejected
  const badType = validateRecipeCreate({
    menuItemId: MENU_ID,
    type: 'BUNDLE',
    ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
  });
  assert.equal(badType.code, INVALID_RECIPE_TYPE);
});

test('WP-2P: validateRecipeUpdate validates type and DIRECT_ITEM single-ingredient rule', () => {
  const switchToDirectWithTwo = validateRecipeUpdate({
    type: 'DIRECT_ITEM',
    ingredients: [
      { inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' },
      { inventoryItemId: INV_BARISTA_2, quantity: 1, unit: 'pcs' },
    ],
    version: 0,
  });
  assert.equal(switchToDirectWithTwo.code, DIRECT_ITEM_SINGLE_INGREDIENT);

  const validTypeSwitch = validateRecipeUpdate({ type: 'DIRECT_ITEM', version: 1 });
  assert.equal(validTypeSwitch.ok, true);
  assert.equal(validTypeSwitch.data.type, 'DIRECT_ITEM');
});

test('WP-2P: createRecipe persists DIRECT_ITEM and enforces BARISTA stock-area & unit validation', async () => {
  const { conn, writes } = makeFakeConn();
  const res = await createRecipe(conn, {
    menuItemId: MENU_ID,
    type: 'DIRECT_ITEM',
    ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
  });
  assert.equal(res.doc.type, 'DIRECT_ITEM');
  assert.equal(writes[0].op, 'create');

  // Cross-station KITCHEN stock item for BARISTA MenuItem must fail closed
  const cross = makeFakeConn({
    inventoryDocs: [{ _id: INV_KITCHEN_1, name: 'Kitchen Soda', unit: 'pcs', stockGroup: 'KITCHEN', currentStock: 10 }],
  });
  await assert.rejects(
    () =>
      createRecipe(cross.conn, {
        menuItemId: MENU_ID,
        type: 'DIRECT_ITEM',
        ingredients: [{ inventoryItemId: INV_KITCHEN_1, quantity: 1, unit: 'pcs' }],
      }),
    (err) => err instanceof RecipeWriteError && err.status === 400
  );
});

test('WP-2P: updateRecipe blocks multi-ingredient RECIPE -> DIRECT_ITEM, preserves type, and enforces CAS', async () => {
  const multiRecipe = {
    _id: RECIPE_ID,
    menuItemId: MENU_ID,
    type: 'RECIPE',
    isActive: true,
    __v: 3,
    ingredients: [
      { inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' },
      { inventoryItemId: INV_BARISTA_2, quantity: 2, unit: 'pcs' },
    ],
  };
  const { conn } = makeFakeConn({ currentRecipe: multiRecipe });

  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, { type: 'DIRECT_ITEM', version: 3 }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 400 &&
      err.code === DIRECT_ITEM_SINGLE_INGREDIENT
  );

  // Stale version still fails CAS
  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, { type: 'DIRECT_ITEM', version: 2 }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 409 &&
      err.code === RECIPE_VERSION_CONFLICT
  );

  // Switching 1-ingredient DIRECT_ITEM -> RECIPE succeeds and increments __v
  const directRecipe = {
    _id: RECIPE_ID,
    menuItemId: MENU_ID,
    type: 'DIRECT_ITEM',
    isActive: true,
    __v: 1,
    ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
  };
  const dConn = makeFakeConn({ currentRecipe: directRecipe });
  const updated = await updateRecipe(dConn.conn, RECIPE_ID, { type: 'RECIPE', version: 1 });
  assert.equal(updated.type, 'RECIPE');
  assert.equal(updated.__v, 2);
});

test('WP-2P: serializeRecipe exposes type cleanly and deactivateRecipe soft-deactivates DIRECT_ITEM', async () => {
  const serializedDirect = serializeRecipe(
    {
      _id: RECIPE_ID,
      menuItemId: MENU_ID,
      type: 'DIRECT_ITEM',
      isActive: true,
      __v: 1,
      ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
    },
    new Map(),
    new Map()
  );
  assert.equal(serializedDirect.type, 'DIRECT_ITEM');

  const serializedLegacy = serializeRecipe(
    {
      _id: RECIPE_ID,
      menuItemId: MENU_ID,
      isActive: true,
      ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
    },
    new Map(),
    new Map()
  );
  assert.equal(serializedLegacy.type, null);

  // WP-2L soft deactivation compatibility
  const { conn, audits } = makeFakeConn({
    currentRecipe: {
      _id: RECIPE_ID,
      menuItemId: MENU_ID,
      type: 'DIRECT_ITEM',
      isActive: true,
      __v: 1,
      ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
    },
  });
  const deactivated = await deactivateRecipe(conn, RECIPE_ID, {
    version: 1,
    actor: { staffId: STAFF_ID, role: 'MANAGER' },
  });
  assert.equal(deactivated.isActive, false);
  assert.equal(audits.length, 1);
});

test('WP-2P: buildRecipeEditPatch, isTrackedRecipeUsable, and InventoryUI integration', () => {
  // Draft builder rejects 2 rows in DIRECT_ITEM mode
  const badDraft = buildRecipeEditPatch({
    current: {
      menuItemId: MENU_ID,
      type: 'RECIPE',
      ingredients: [
        { inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' },
        { inventoryItemId: INV_BARISTA_2, quantity: 2, unit: 'pcs' },
      ],
    },
    form: {
      menuItemId: MENU_ID,
      type: 'DIRECT_ITEM',
      ingredients: [
        { inventoryItemId: INV_BARISTA_1, quantity: '1', unit: 'pcs' },
        { inventoryItemId: INV_BARISTA_2, quantity: '2', unit: 'pcs' },
      ],
      isActive: true,
    },
  });
  assert.equal(badDraft.ok, false);
  assert.equal(badDraft.code, DIRECT_ITEM_SINGLE_INGREDIENT);

  // Existing TRACKED lifecycle treats valid 1-ingredient DIRECT_ITEM as usable
  assert.equal(
    isTrackedRecipeUsable({
      type: 'DIRECT_ITEM',
      isActive: true,
      ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
    }),
    true
  );

  // InventoryUI & RecipesMenuInventoryList wire DIRECT_ITEM in create, edit, and badge
  const uiSrc = read('app/components/InventoryUI.jsx');
  const recipesListSrc = read('app/components/RecipesMenuInventoryList.jsx');
  assert.match(uiSrc, /Direct Item \(1:1 Packaged Stock\)/);
  assert.match(recipesListSrc, /1:1 Direct Item/);
  assert.match(uiSrc, /DIRECT_ITEM_SINGLE_INGREDIENT/);
});
