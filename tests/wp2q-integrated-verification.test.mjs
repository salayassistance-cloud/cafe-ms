// tests/wp2q-integrated-verification.test.mjs — WP-2Q Controlled Integration Verification (DB-free)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import mongoose from 'mongoose';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

register(new URL('./helpers/pos-phase25-loader.mjs', import.meta.url));

const {
  getInventoryOverviewByScope,
  parseDashboardStockGroupParam,
} = await import('../lib/inventoryDashboardService.js');
const {
  computeWorkspaceSummaryMetrics,
  filterItemsByWorkspaceScope,
  filterAlertsByWorkspaceScope,
  filterMovementsByWorkspaceScope,
  filterMenuItemsByWorkspaceScope,
  filterRecipesByWorkspaceScope,
  isPreparationStationScope,
} = await import('../lib/managerInventoryContext.js');
const {
  validateRecipeCreate,
  validateRecipeUpdate,
  DIRECT_ITEM_SINGLE_INGREDIENT,
} = await import('../lib/recipeValidation.js');
const { serializeRecipe } = await import('../lib/recipeService.js');
const {
  createRecipe,
  updateRecipe,
  deactivateRecipe,
} = await import('../lib/recipeWriteService.js');
const { buildRecipeEditPatch } = await import('../lib/recipeEditDraft.js');
const { isTrackedRecipeUsable } = await import('../lib/inventoryPolicy.js');
const {
  RECIPE_VERSION_CONFLICT,
  RECIPE_ALREADY_INACTIVE,
  RecipeWriteError,
} = await import('../lib/recipeUnitCoordination.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

const MENU_BARISTA_ID = '507f1f77bcf86cd7994390a1';
const MENU_KITCHEN_ID = '507f1f77bcf86cd7994390a2';
const INV_BARISTA_1 = '507f1f77bcf86cd7994390b1';
const INV_BARISTA_2 = '507f1f77bcf86cd7994390b2';
const INV_KITCHEN_1 = '507f1f77bcf86cd7994390c1';
const RECIPE_ID = '507f1f77bcf86cd799439011';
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

// Stateful in-memory transaction stub for integrated multi-step Recipe lifecycle sequences
function makeStatefulRecipeConn() {
  let storedRecipe = null;
  const audits = [];

  const menuMap = new Map([
    [MENU_BARISTA_ID, { _id: MENU_BARISTA_ID, name: { en: 'Bottled Water' }, categoryType: 'DRINK', station: 'BARISTA', targetStation: 'BARISTA', isDeleted: false }],
    [MENU_KITCHEN_ID, { _id: MENU_KITCHEN_ID, name: { en: 'Shiro' }, categoryType: 'FOOD', station: 'KITCHEN', targetStation: 'KITCHEN', isDeleted: false }],
  ]);
  const invMap = new Map([
    [INV_BARISTA_1, { _id: INV_BARISTA_1, name: 'Water 500ml', unit: 'pcs', stockGroup: 'BARISTA', currentStock: 100 }],
    [INV_BARISTA_2, { _id: INV_BARISTA_2, name: 'Lemon Syrup', unit: 'ml', stockGroup: 'BARISTA', currentStock: 500 }],
    [INV_KITCHEN_1, { _id: INV_KITCHEN_1, name: 'Chickpea Flour', unit: 'kg', stockGroup: 'KITCHEN', currentStock: 20 }],
  ]);

  class FakeRecipe {
    constructor(data) {
      Object.assign(this, data);
      this._id = new mongoose.Types.ObjectId(RECIPE_ID);
      this.__v = 0;
      this.isActive = true;
    }
    async save() {
      storedRecipe = {
        _id: this._id,
        menuItemId: this.menuItemId,
        type: this.type ?? null,
        ingredients: this.ingredients.map((i) => ({ ...i })),
        isActive: true,
        __v: 0,
      };
      return this;
    }
    toObject() {
      return { ...storedRecipe };
    }
  }
  FakeRecipe.findById = () => chain(storedRecipe ? { ...storedRecipe } : null);
  FakeRecipe.findOne = () => chain(null);
  FakeRecipe.findOneAndUpdate = (filter, update) => {
    if (!storedRecipe) return chain(null);
    if (filter.__v && typeof filter.__v === 'object' && '$in' in filter.__v) {
      if (!filter.__v.$in.includes(storedRecipe.__v ?? null)) return chain(null);
    } else if (filter.__v !== undefined && storedRecipe.__v !== filter.__v) {
      return chain(null);
    }
    if (filter.isActive?.$ne === false && storedRecipe.isActive === false) {
      return chain(null);
    }
    storedRecipe = {
      ...storedRecipe,
      ...(update.$set || {}),
      __v: (storedRecipe.__v ?? 0) + 1,
    };
    return chain({ ...storedRecipe });
  };

  const conn = {
    models: {
      Recipe: FakeRecipe,
      MenuItem: { findById: (id) => chain(menuMap.get(String(id)) || null) },
      InventoryItem: {
        find: (q) => {
          const ids = q?._id?.$in || [];
          return chain(ids.map((id) => invMap.get(String(id))).filter(Boolean));
        },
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

  return { conn, getStored: () => storedRecipe, audits };
}

test('WP-2Q Workflow 1-3: >200-item Manager workspace, exact server KPIs, alerts, movements, and EXTRA isolation', async () => {
  // 220 KITCHEN + 60 BARISTA + 20 JEBENA + 15 legacy EXTRA + 5 UNASSIGNED = 320
  // stored items (>200 list cap). ALL counts only supported stock areas.
  const conn = {
    models: {
      InventoryItem: {
        aggregate: async () => [
          { _id: 'KITCHEN', totalItems: 220, lowStockCount: 10, outOfStockCount: 5, inStockCount: 205, inventoryValue: 44000 },
          { _id: 'BARISTA', totalItems: 60, lowStockCount: 3, outOfStockCount: 2, inStockCount: 55, inventoryValue: 12000 },
          { _id: 'JEBENA', totalItems: 20, lowStockCount: 1, outOfStockCount: 0, inStockCount: 19, inventoryValue: 8000 },
          { _id: 'EXTRA', totalItems: 15, lowStockCount: 0, outOfStockCount: 1, inStockCount: 14, inventoryValue: 1500 },
          { _id: 'UNASSIGNED', totalItems: 5, lowStockCount: 2, outOfStockCount: 1, inStockCount: 2, inventoryValue: 250 },
        ],
      },
    },
  };

  // EXTRA is no longer an assignable dashboard scope; legacy rows collapse into
  // UNASSIGNED and the request fails closed.
  assert.equal(parseDashboardStockGroupParam('EXTRA').ok, false);
  assert.equal(parseDashboardStockGroupParam('INVALID').ok, false);

  const overviewByScope = await getInventoryOverviewByScope(conn);
  assert.equal(overviewByScope.ALL.totalItems, 300);
  assert.equal(overviewByScope.KITCHEN.totalItems, 220);

  // Even when client items list is capped at 200, KPI metrics match exact server totals
  const cappedItems = Array.from({ length: 200 }, (_, i) => ({
    _id: `k-${i}`,
    name: `Kitchen Item ${i}`,
    stockGroup: i < 190 ? 'KITCHEN' : i < 195 ? 'BARISTA' : 'EXTRA',
    currentStock: 10,
    reservedStock: 0,
    minimumStock: 2,
    cost: 100,
  }));

  const kitchenKpi = computeWorkspaceSummaryMetrics(cappedItems, 'KITCHEN', overviewByScope, true);
  assert.equal(kitchenKpi.source, 'server_overview');
  assert.equal(kitchenKpi.totalItems, 220);
  assert.equal(kitchenKpi.truncated, false);

  // EXTRA is Manager-managed and NEVER treated as a preparation station
  assert.equal(isPreparationStationScope('EXTRA'), false);
  const extraMenus = filterMenuItemsByWorkspaceScope(
    [{ _id: MENU_BARISTA_ID, station: 'BARISTA' }],
    'EXTRA'
  );
  assert.equal(extraMenus.length, 0);

  // Alerts, movements, and items filter consistently per scope
  const scopedBarista = filterItemsByWorkspaceScope(cappedItems, 'BARISTA');
  assert.equal(scopedBarista.length, 5);
  const alerts = filterAlertsByWorkspaceScope(
    { outOfStock: [{ itemId: 'k-0' }, { itemId: 'k-190' }], lowStock: [] },
    cappedItems,
    'BARISTA'
  );
  assert.deepEqual(alerts.outOfStock.map((a) => a.itemId), ['k-190']);

  const movs = filterMovementsByWorkspaceScope(
    [
      { _id: 'mv1', item: 'k-0', type: 'OUT' },
      { _id: 'mv2', item: 'k-190', type: 'IN' },
    ],
    cappedItems,
    'BARISTA',
    'ALL'
  );
  assert.deepEqual(movs.map((m) => m._id), ['mv2']);
});

test('WP-2Q Workflow 4-6: End-to-end DIRECT_ITEM -> partial PATCH -> RECIPE -> CAS -> soft DELETE', async () => {
  const { conn, getStored, audits } = makeStatefulRecipeConn();

  // 1. Create DIRECT_ITEM for BARISTA
  const vCreate = validateRecipeCreate({
    menuItemId: MENU_BARISTA_ID,
    type: 'DIRECT_ITEM',
    ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 1, unit: 'pcs' }],
  });
  assert.equal(vCreate.ok, true);
  const created = await createRecipe(conn, vCreate.data);
  assert.equal(created.doc.type, 'DIRECT_ITEM');
  assert.equal(isTrackedRecipeUsable(getStored()), true);

  // 2. Partial PATCH (ingredients-only): preserves DIRECT_ITEM, bumps __v 0 -> 1
  const vPatch1 = validateRecipeUpdate({
    ingredients: [{ inventoryItemId: INV_BARISTA_1, quantity: 2, unit: 'pcs' }],
    version: 0,
  });
  assert.equal(vPatch1.ok, true);
  const afterPatch1 = await updateRecipe(conn, RECIPE_ID, vPatch1.data);
  assert.equal(afterPatch1.type, 'DIRECT_ITEM');
  assert.equal(afterPatch1.__v, 1);
  assert.equal(afterPatch1.ingredients[0].quantity, 2);

  // 3. Partial PATCH (type-only DIRECT_ITEM -> RECIPE): bumps __v 1 -> 2
  const vPatch2 = validateRecipeUpdate({ type: 'RECIPE', version: 1 });
  assert.equal(vPatch2.ok, true);
  const afterPatch2 = await updateRecipe(conn, RECIPE_ID, vPatch2.data);
  assert.equal(afterPatch2.type, 'RECIPE');
  assert.equal(afterPatch2.__v, 2);

  // 4. Add second ingredient as RECIPE: bumps __v 2 -> 3
  const vPatch3 = validateRecipeUpdate({
    ingredients: [
      { inventoryItemId: INV_BARISTA_1, quantity: 2, unit: 'pcs' },
      { inventoryItemId: INV_BARISTA_2, quantity: 30, unit: 'ml' },
    ],
    version: 2,
  });
  assert.equal(vPatch3.ok, true);
  const afterPatch3 = await updateRecipe(conn, RECIPE_ID, vPatch3.data);
  assert.equal(afterPatch3.__v, 3);
  assert.equal(afterPatch3.ingredients.length, 2);

  // 5. Partial PATCH (type-only RECIPE -> DIRECT_ITEM while 2 ingredients exist) -> 400
  const vPatch4 = validateRecipeUpdate({ type: 'DIRECT_ITEM', version: 3 });
  assert.equal(vPatch4.ok, true);
  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, vPatch4.data),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 400 &&
      err.code === DIRECT_ITEM_SINGLE_INGREDIENT
  );
  assert.equal(getStored().__v, 3, 'failed validation must not bump __v');

  // 6. Stale CAS PATCH rejected with 409 RECIPE_VERSION_CONFLICT
  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, { isActive: false, version: 2 }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 409 &&
      err.code === RECIPE_VERSION_CONFLICT
  );

  // 7. Version-aware soft DELETE -> isActive: false, __v: 4, durable audit
  const deactivated = await deactivateRecipe(conn, RECIPE_ID, {
    version: 3,
    actor: { staffId: STAFF_ID, role: 'MANAGER' },
  });
  assert.equal(deactivated.isActive, false);
  assert.equal(deactivated.__v, 4);
  assert.equal(audits.length, 1);

  // 8. Duplicate DELETE -> 409 RECIPE_ALREADY_INACTIVE
  await assert.rejects(
    () => deactivateRecipe(conn, RECIPE_ID, { version: 4, actor: { staffId: STAFF_ID } }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 409 &&
      err.code === RECIPE_ALREADY_INACTIVE
  );
});

test('WP-2Q Draft minimal-PATCH & Serialization preserve legacy Recipe type', () => {
  const legacyRecipe = {
    _id: RECIPE_ID,
    menuItemId: MENU_KITCHEN_ID,
    isActive: true,
    __v: 0,
    ingredients: [{ inventoryItemId: INV_KITCHEN_1, quantity: 1, unit: 'kg' }],
  };
  const s = serializeRecipe(legacyRecipe, new Map(), new Map());
  assert.equal(s.type, null);

  // Opening legacy recipe in UI (form.type defaults to 'RECIPE') and toggling isActive
  // must NOT inject `type` into the minimal PATCH payload
  const built = buildRecipeEditPatch({
    current: s,
    form: {
      menuItemId: MENU_KITCHEN_ID,
      type: 'RECIPE',
      ingredients: [{ inventoryItemId: INV_KITCHEN_1, quantity: '1', unit: 'kg' }],
      isActive: false,
    },
  });
  assert.equal(built.ok, true);
  assert.equal('type' in built.payload, false);
});

test('WP-2Q Workflow 7-8: Order snapshot, reservation, and lifecycle contracts remain intact', () => {
  const orderSvc = read('lib/orderService.js');
  const resSvc = read('lib/inventoryReservationService.js');

  assert.match(orderSvc, /buildInventoryRecipeSnapshot/);
  assert.match(orderSvc, /isTrackedRecipeUsable/);
  assert.match(resSvc, /StockMovement/);
  assert.match(resSvc, /INVENTORY_UNRESOLVED/);
  // Filter recipes by station using canonical MenuItem resolver
  const menuMap = new Map([[MENU_BARISTA_ID, { _id: MENU_BARISTA_ID, station: 'BARISTA' }]]);
  assert.equal(
    filterRecipesByWorkspaceScope([{ _id: RECIPE_ID, menuItemId: MENU_BARISTA_ID }], menuMap, 'KITCHEN').length,
    0
  );
  assert.equal(
    filterRecipesByWorkspaceScope([{ _id: RECIPE_ID, menuItemId: MENU_BARISTA_ID }], menuMap, 'BARISTA').length,
    1
  );
});
