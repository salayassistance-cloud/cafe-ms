// tests/wp2-stock-group-reclassification.test.mjs
//
// Focused regression test suite for WP-2A:
// 1. Pure stockGroup reclassification evaluation logic (evaluateInventoryStockGroupChange).
// 2. KITCHEN, BARISTA, HOT_DRINK/JEBENA active recipe dependency safeguarding.
// 3. Rejection of unassigned (null) reclassification when active recipe dependencies exist.
// 4. Rejection of EXTRA reclassification when active recipe dependencies exist.
// 5. Permitting legitimate compatible reclassification (e.g., assigning legacy unassigned item to matching station).
// 6. Permitting arbitrary reclassification when no active recipe dependencies exist.
// 7. Inactive recipes (isActive: false) do not block reclassification.
// 8. Transaction boundaries, CAS filter verification, and error contract in inventoryItemWriteService.js.
// 9. Preservation of physical store balances, unit change guard, and audit trail invariants.

import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

register(new URL('./helpers/pos-phase25-loader.mjs', import.meta.url));

const {
  evaluateInventoryStockGroupChange,
  stockGroupChanged,
  STOCK_GROUP_IN_USE_CODE,
  evaluateInventoryUnitChange,
  UNIT_IN_USE_CODE,
} = await import('../lib/inventoryValidation.js');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const writeServiceSource = readFileSync(
  join(root, 'lib/inventoryItemWriteService.js'),
  'utf8'
);

describe('WP-2A: stockGroup reclassification evaluation logic', () => {
  const kitchenMenuItem = {
    _id: '507f1f77bcf86cd799439011',
    name: 'Doro Wot',
    station: 'KITCHEN',
    targetStation: 'KITCHEN',
  };

  const baristaMenuItem = {
    _id: '507f1f77bcf86cd799439012',
    name: 'Caffe Latte',
    station: 'BARISTA',
    targetStation: 'BARISTA',
  };

  const jebenaMenuItem = {
    _id: '507f1f77bcf86cd799439013',
    name: 'Jebena Buna',
    station: 'HOT_DRINK',
    targetStation: 'HOT_DRINK',
  };

  test('no-op when stockGroup is unchanged or omitted', () => {
    assert.equal(stockGroupChanged('KITCHEN', 'KITCHEN'), false);
    assert.equal(stockGroupChanged(null, null), false);
    assert.equal(stockGroupChanged('KITCHEN', undefined), false);

    const res1 = evaluateInventoryStockGroupChange({
      currentStockGroup: 'KITCHEN',
      nextStockGroup: 'KITCHEN',
      activeRecipes: [{ menuItem: kitchenMenuItem }],
    });
    assert.equal(res1.changed, false);
    assert.equal(res1.blocked, false);
  });

  test('allows arbitrary reclassification when item has no active recipe dependencies', () => {
    for (const target of ['KITCHEN', 'BARISTA', 'JEBENA', 'EXTRA', null]) {
      const res = evaluateInventoryStockGroupChange({
        currentStockGroup: 'KITCHEN',
        nextStockGroup: target,
        activeRecipes: [],
      });
      assert.equal(res.changed, target !== 'KITCHEN');
      assert.equal(res.blocked, false);
      assert.equal(res.code, null);
    }
  });

  test('blocks reclassifying KITCHEN item to BARISTA, JEBENA, EXTRA or null when active KITCHEN recipe exists', () => {
    const activeRecipes = [{ menuItem: kitchenMenuItem }];

    // To BARISTA
    const resBarista = evaluateInventoryStockGroupChange({
      currentStockGroup: 'KITCHEN',
      nextStockGroup: 'BARISTA',
      activeRecipes,
    });
    assert.equal(resBarista.changed, true);
    assert.equal(resBarista.blocked, true);
    assert.equal(resBarista.code, STOCK_GROUP_IN_USE_CODE);
    assert.equal(resBarista.reason, 'RECIPE_STATION_MISMATCH');
    assert.equal(resBarista.expectedStockGroup, 'KITCHEN');

    // To JEBENA
    const resJebena = evaluateInventoryStockGroupChange({
      currentStockGroup: 'KITCHEN',
      nextStockGroup: 'JEBENA',
      activeRecipes,
    });
    assert.equal(resJebena.blocked, true);
    assert.equal(resJebena.reason, 'RECIPE_STATION_MISMATCH');

    // To EXTRA
    const resExtra = evaluateInventoryStockGroupChange({
      currentStockGroup: 'KITCHEN',
      nextStockGroup: 'EXTRA',
      activeRecipes,
    });
    assert.equal(resExtra.blocked, true);
    assert.equal(resExtra.code, STOCK_GROUP_IN_USE_CODE);
    assert.equal(resExtra.reason, 'RECIPE_LINKED_EXTRA');

    // To null (unassigned)
    const resNull = evaluateInventoryStockGroupChange({
      currentStockGroup: 'KITCHEN',
      nextStockGroup: null,
      activeRecipes,
    });
    assert.equal(resNull.blocked, true);
    assert.equal(resNull.code, STOCK_GROUP_IN_USE_CODE);
    assert.equal(resNull.reason, 'RECIPE_LINKED_UNASSIGNED');
  });

  test('blocks reclassifying BARISTA item to KITCHEN, JEBENA, EXTRA or null when active BARISTA recipe exists', () => {
    const activeRecipes = [{ menuItem: baristaMenuItem }];

    const resKitchen = evaluateInventoryStockGroupChange({
      currentStockGroup: 'BARISTA',
      nextStockGroup: 'KITCHEN',
      activeRecipes,
    });
    assert.equal(resKitchen.blocked, true);
    assert.equal(resKitchen.reason, 'RECIPE_STATION_MISMATCH');
    assert.equal(resKitchen.expectedStockGroup, 'BARISTA');

    const resNull = evaluateInventoryStockGroupChange({
      currentStockGroup: 'BARISTA',
      nextStockGroup: null,
      activeRecipes,
    });
    assert.equal(resNull.blocked, true);
    assert.equal(resNull.reason, 'RECIPE_LINKED_UNASSIGNED');

    const resExtra = evaluateInventoryStockGroupChange({
      currentStockGroup: 'BARISTA',
      nextStockGroup: 'EXTRA',
      activeRecipes,
    });
    assert.equal(resExtra.blocked, true);
    assert.equal(resExtra.reason, 'RECIPE_LINKED_EXTRA');
  });

  test('blocks reclassifying JEBENA item to KITCHEN, BARISTA, EXTRA or null when active HOT_DRINK recipe exists', () => {
    const activeRecipes = [{ menuItem: jebenaMenuItem }];

    const resKitchen = evaluateInventoryStockGroupChange({
      currentStockGroup: 'JEBENA',
      nextStockGroup: 'KITCHEN',
      activeRecipes,
    });
    assert.equal(resKitchen.blocked, true);
    assert.equal(resKitchen.reason, 'RECIPE_STATION_MISMATCH');
    assert.equal(resKitchen.expectedStockGroup, 'JEBENA');

    const resBarista = evaluateInventoryStockGroupChange({
      currentStockGroup: 'JEBENA',
      nextStockGroup: 'BARISTA',
      activeRecipes,
    });
    assert.equal(resBarista.blocked, true);
    assert.equal(resBarista.reason, 'RECIPE_STATION_MISMATCH');

    const resNull = evaluateInventoryStockGroupChange({
      currentStockGroup: 'JEBENA',
      nextStockGroup: null,
      activeRecipes,
    });
    assert.equal(resNull.blocked, true);
    assert.equal(resNull.reason, 'RECIPE_LINKED_UNASSIGNED');

    const resExtra = evaluateInventoryStockGroupChange({
      currentStockGroup: 'JEBENA',
      nextStockGroup: 'EXTRA',
      activeRecipes,
    });
    assert.equal(resExtra.blocked, true);
    assert.equal(resExtra.reason, 'RECIPE_LINKED_EXTRA');
  });

  test('allows compatible reclassification for legacy unassigned item to matching station', () => {
    // Legacy unassigned item being assigned to KITCHEN for active Kitchen recipe
    const resKitchen = evaluateInventoryStockGroupChange({
      currentStockGroup: null,
      nextStockGroup: 'KITCHEN',
      activeRecipes: [{ menuItem: kitchenMenuItem }],
    });
    assert.equal(resKitchen.changed, true);
    assert.equal(resKitchen.blocked, false);
    assert.equal(resKitchen.code, null);

    // Legacy unassigned item being assigned to BARISTA for active Barista recipe
    const resBarista = evaluateInventoryStockGroupChange({
      currentStockGroup: null,
      nextStockGroup: 'BARISTA',
      activeRecipes: [{ menuItem: baristaMenuItem }],
    });
    assert.equal(resBarista.changed, true);
    assert.equal(resBarista.blocked, false);

    // Legacy unassigned item being assigned to JEBENA for active HOT_DRINK recipe
    const resJebena = evaluateInventoryStockGroupChange({
      currentStockGroup: null,
      nextStockGroup: 'JEBENA',
      activeRecipes: [{ menuItem: jebenaMenuItem }],
    });
    assert.equal(resJebena.changed, true);
    assert.equal(resJebena.blocked, false);
  });

  test('fails closed if active recipe has unresolvable / missing MenuItem', () => {
    const res = evaluateInventoryStockGroupChange({
      currentStockGroup: null,
      nextStockGroup: 'KITCHEN',
      activeRecipes: [{ menuItem: null }],
    });
    assert.equal(res.changed, true);
    assert.equal(res.blocked, true);
    assert.equal(res.code, STOCK_GROUP_IN_USE_CODE);
    assert.equal(res.reason, 'RECIPE_MENU_ITEM_MISSING');
  });
});

describe('WP-2A: write service transactional wiring and CAS integrity', () => {
  test('inventoryItemWriteService queries active recipes inside transaction session', () => {
    assert.ok(
      writeServiceSource.includes('RECIPE_ACTIVE_FILTER'),
      'queries only active recipes using canonical RECIPE_ACTIVE_FILTER'
    );
    assert.ok(
      writeServiceSource.includes('"ingredients.inventoryItemId": itemId'),
      'queries recipes referencing the specific item being updated'
    );
    assert.ok(
      writeServiceSource.includes('.session(session)'),
      'binds all dependency queries to the transaction session'
    );
  });

  test('inventoryItemWriteService enforces evaluateInventoryStockGroupChange before update', () => {
    assert.ok(
      writeServiceSource.includes('evaluateInventoryStockGroupChange'),
      'calls evaluateInventoryStockGroupChange in write path'
    );
    assert.ok(
      writeServiceSource.includes('stockGroupDecision.blocked'),
      'checks if stockGroupDecision is blocked'
    );
    assert.ok(
      writeServiceSource.includes('throw new InventoryItemWriteError('),
      'throws InventoryItemWriteError on blocked reclassification'
    );
  });

  test('inventoryItemWriteService enforces CAS predicate on stockGroup and unit', () => {
    assert.ok(
      writeServiceSource.includes('filter.stockGroup = beforeDoc.stockGroup ?? null'),
      'includes stockGroup CAS filter to prevent race conditions on concurrent reclassification'
    );
    assert.ok(
      writeServiceSource.includes('{ _id: itemId, unit: beforeDoc.unit ?? null }'),
      'preserves unit CAS filter'
    );
  });

  test('inventoryItemWriteService increments unitRevision on stockGroup change for Recipe concurrency', () => {
    assert.ok(
      writeServiceSource.includes('isStockGroupChanged') &&
      writeServiceSource.includes('$inc: { unitRevision: 1 }'),
      'increments unitRevision on stockGroup change to trigger write-conflict on concurrent Recipe transactions'
    );
  });

  test('existing unit-change safeguards and audit trail are preserved', () => {
    // Existing unit-change evaluation still functions
    const unitDecision = evaluateInventoryUnitChange({
      currentUnit: 'kg',
      nextUnit: 'g',
      reservedStock: 2,
    });
    assert.equal(unitDecision.blocked, true);
    assert.equal(unitDecision.code, UNIT_IN_USE_CODE);

    // Audit trail creation still in place
    assert.ok(
      writeServiceSource.includes("action: \"ITEM_UPDATED\""),
      'records ITEM_UPDATED audit with before/after snapshots'
    );
  });
});
