// tests/wp2r-runtime-readiness-hardening.test.mjs — WP-2R Runtime Readiness & UI Hardening (DB-free)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  computeWorkspaceSummaryMetrics,
  filterItemsByWorkspaceScope,
  filterMovementsByWorkspaceScope,
  filterMenuItemsByWorkspaceScope,
  filterRecipesByWorkspaceScope,
} from '../lib/managerInventoryContext.js';
import { buildRecipeEditPatch } from '../lib/recipeEditDraft.js';
import { validateRecipeCreate, validateRecipeUpdate, validateRecipeDelete } from '../lib/recipeValidation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('WP-2R: InventoryUI declares recipe state hooks before deep-link effect and defers deep-link state updates', () => {
  const uiSrc = read('app/components/InventoryUI.jsx');

  const showRecipeAddDecl = uiSrc.indexOf('const [showRecipeAdd, setShowRecipeAdd]');
  const recipeFormDecl = uiSrc.indexOf('const [recipeForm, setRecipeForm]');
  const deepLinkEffect = uiSrc.indexOf("const tabParam = params.get('tab');");

  assert.ok(showRecipeAddDecl > -1, 'showRecipeAdd state must exist');
  assert.ok(recipeFormDecl > -1, 'recipeForm state must exist');
  assert.ok(deepLinkEffect > showRecipeAddDecl, 'deep-link effect must run after showRecipeAdd declaration');
  assert.ok(deepLinkEffect > recipeFormDecl, 'deep-link effect must run after recipeForm declaration');
  assert.match(uiSrc, /movementSeqRef/);
  assert.match(uiSrc, /role="dialog" aria-modal="true" aria-label=\{t\('invEditRecipe'\)\}/);
});

test('WP-2R: Workspace switching isolates metrics, stock list, movements, and recipes without leakage', () => {
  const items = [
    { _id: '1', name: 'Flour', stockGroup: 'KITCHEN', unit: 'kg', currentStock: 10, reservedStock: 0, minimumStock: 2, cost: 50 },
    { _id: '2', name: 'Milk', stockGroup: 'BARISTA', unit: 'L', currentStock: 1, reservedStock: 1, minimumStock: 3, cost: 80 },
    { _id: '3', name: 'Napkin', stockGroup: 'EXTRA', unit: 'pcs', currentStock: 50, reservedStock: 0, minimumStock: 10, cost: 2 },
  ];
  const overviewByScope = {
    ALL: { totalItems: 3, lowStockCount: 0, outOfStockCount: 1, inStockCount: 2, inventoryValue: 680 },
    KITCHEN: { totalItems: 1, lowStockCount: 0, outOfStockCount: 0, inStockCount: 1, inventoryValue: 500 },
    BARISTA: { totalItems: 1, lowStockCount: 0, outOfStockCount: 1, inStockCount: 0, inventoryValue: 80 },
    JEBENA: { totalItems: 0, lowStockCount: 0, outOfStockCount: 0, inStockCount: 0, inventoryValue: 0 },
    EXTRA: { totalItems: 1, lowStockCount: 0, outOfStockCount: 0, inStockCount: 1, inventoryValue: 100 },
    UNASSIGNED: { totalItems: 0, lowStockCount: 0, outOfStockCount: 0, inStockCount: 0, inventoryValue: 0 },
  };

  assert.equal(computeWorkspaceSummaryMetrics(items, 'BARISTA', overviewByScope, false).outOfStockCount, 1);
  assert.equal(computeWorkspaceSummaryMetrics(items, 'EXTRA', overviewByScope, false).inventoryValue, 100);
  assert.equal(filterItemsByWorkspaceScope(items, 'BARISTA', '', 'OUT_OF_STOCK').length, 1);
  assert.equal(filterItemsByWorkspaceScope(items, 'KITCHEN', '', 'OUT_OF_STOCK').length, 0);

  const movements = [
    { _id: 'm1', item: '1', type: 'IN' },
    { _id: 'm2', item: '2', type: 'OUT' },
  ];
  assert.deepEqual(filterMovementsByWorkspaceScope(movements, items, 'KITCHEN', 'ALL').map((m) => m._id), ['m1']);
  assert.deepEqual(filterMovementsByWorkspaceScope(movements, items, 'BARISTA', 'ALL').map((m) => m._id), ['m2']);

  // EXTRA never leaks preparation menus or recipes
  const menus = [{ _id: 'menu1', station: 'BARISTA' }];
  const menuMap = new Map(menus.map((m) => [m._id, m]));
  assert.equal(filterMenuItemsByWorkspaceScope(menus, 'EXTRA').length, 0);
  assert.equal(filterRecipesByWorkspaceScope([{ _id: 'r1', menuItemId: 'menu1' }], menuMap, 'EXTRA').length, 0);
});

test('WP-2R: Recipe validation + draft minimal-PATCH contracts for RECIPE, DIRECT_ITEM, and DELETE', () => {
  const validDirect = validateRecipeCreate({
    menuItemId: '507f1f77bcf86cd7994390a1',
    type: 'DIRECT_ITEM',
    ingredients: [{ inventoryItemId: '507f1f77bcf86cd7994390b1', quantity: 1, unit: 'pcs' }],
  });
  assert.equal(validDirect.ok, true);

  const invalidPartial = validateRecipeUpdate({
    type: 'DIRECT_ITEM',
    ingredients: [
      { inventoryItemId: '507f1f77bcf86cd7994390b1', quantity: 1, unit: 'pcs' },
      { inventoryItemId: '507f1f77bcf86cd7994390b2', quantity: 2, unit: 'ml' },
    ],
    version: 1,
  });
  assert.equal(invalidPartial.code, 'DIRECT_ITEM_REQUIRES_SINGLE_INGREDIENT');

  const delCheck = validateRecipeDelete({ version: 2 });
  assert.deepEqual(delCheck, { ok: true, data: { version: 2 } });
  assert.equal(validateRecipeDelete({}).code, 'RECIPE_VERSION_REQUIRED');

  const patch = buildRecipeEditPatch({
    current: {
      menuItemId: '507f1f77bcf86cd7994390a1',
      type: 'DIRECT_ITEM',
      isActive: true,
      ingredients: [{ inventoryItemId: '507f1f77bcf86cd7994390b1', quantity: 1, unit: 'pcs' }],
    },
    form: {
      menuItemId: '507f1f77bcf86cd7994390a1',
      type: 'DIRECT_ITEM',
      isActive: true,
      ingredients: [{ inventoryItemId: '507f1f77bcf86cd7994390b1', quantity: '2', unit: 'pcs' }],
    },
  });
  assert.equal(patch.ok, true);
  assert.equal('type' in patch.payload, false, 'unchanged DIRECT_ITEM type should not be re-emitted');
  assert.equal(patch.payload.ingredients[0].quantity, 2);
});
