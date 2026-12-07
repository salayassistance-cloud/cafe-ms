// tests/wp2n-manager-station-inventory.test.mjs — WP-2N Manager Station-Aware Inventory UI tests (DB-free)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  stationForWorkspaceScope,
  isPreparationStationScope,
  filterItemsByWorkspaceScope,
  computeWorkspaceSummaryMetrics,
  filterAlertsByWorkspaceScope,
  filterMovementsByWorkspaceScope,
  filterMenuItemsByWorkspaceScope,
  filterRecipesByWorkspaceScope,
} from '../lib/managerInventoryContext.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

const SAMPLE_ITEMS = [
  { _id: 'i1', name: 'Tomato', category: 'Produce', stockGroup: 'KITCHEN', unit: 'KG', currentStock: 10, reservedStock: 2, minimumStock: 5, cost: 50 }, // In Stock (avail 8), val 500
  { _id: 'i2', name: 'Oil', category: 'Pantry', stockGroup: 'KITCHEN', unit: 'L', currentStock: 5, reservedStock: 2, minimumStock: 4, cost: 200 }, // Low Stock (avail 3), val 1000
  { _id: 'i3', name: 'Milk', category: 'Dairy', stockGroup: 'BARISTA', unit: 'L', currentStock: 2, reservedStock: 2, minimumStock: 5, cost: 100 }, // Out Of Stock (avail 0), val 200
  { _id: 'i4', name: 'Buna', category: 'Coffee', stockGroup: 'JEBENA', unit: 'KG', currentStock: 6, reservedStock: 0, minimumStock: 2, cost: 400 }, // In Stock (avail 6), val 2400
  { _id: 'i5', name: 'Cup', category: 'Packaging', stockGroup: 'EXTRA', unit: 'PCS', currentStock: 100, reservedStock: 0, minimumStock: 20, cost: 5 }, // In Stock (avail 100), val 500
  { _id: 'i6', name: 'Legacy Spice', category: 'Spice', stockGroup: null, unit: 'KG', currentStock: 1, reservedStock: 0, minimumStock: 3, cost: 100 }, // Low Stock, val 100
];

describe('WP-2N Station Scope & EXTRA Boundary', () => {
  test('maps KITCHEN, BARISTA, JEBENA to canonical stations and keeps EXTRA/UNASSIGNED non-station', () => {
    assert.equal(stationForWorkspaceScope('KITCHEN'), 'KITCHEN');
    assert.equal(stationForWorkspaceScope('BARISTA'), 'BARISTA');
    assert.equal(stationForWorkspaceScope('JEBENA'), 'HOT_DRINK');
    assert.equal(stationForWorkspaceScope('EXTRA'), null);
    assert.equal(stationForWorkspaceScope('UNASSIGNED'), null);
    assert.equal(stationForWorkspaceScope('ALL'), null);

    assert.equal(isPreparationStationScope('KITCHEN'), true);
    assert.equal(isPreparationStationScope('BARISTA'), true);
    assert.equal(isPreparationStationScope('JEBENA'), true);
    assert.equal(isPreparationStationScope('EXTRA'), false);
    assert.equal(isPreparationStationScope('UNASSIGNED'), false);
  });
});

describe('WP-2N Station-Specific Summary Metrics & Stock List Filtering', () => {
  test('ALL uses authoritative server globalOverview when present', () => {
    const serverOverview = { totalItems: 250, lowStockCount: 12, outOfStockCount: 3, inventoryValue: 99999.5 };
    const m = computeWorkspaceSummaryMetrics(SAMPLE_ITEMS, 'ALL', serverOverview, true);
    assert.equal(m.source, 'server_overview');
    assert.equal(m.totalItems, 250);
    assert.equal(m.lowStockCount, 12);
    assert.equal(m.outOfStockCount, 3);
    assert.equal(m.inStockCount, 235);
    assert.equal(m.inventoryValue, 99999.5);
  });

  test('station-scoped summary metrics compute exact counts and valuation for KITCHEN, BARISTA, JEBENA, EXTRA', () => {
    const kitchen = computeWorkspaceSummaryMetrics(SAMPLE_ITEMS, 'KITCHEN', { totalItems: 999 });
    assert.equal(kitchen.source, 'scoped_items');
    assert.equal(kitchen.totalItems, 2);
    assert.equal(kitchen.inStockCount, 1);
    assert.equal(kitchen.lowStockCount, 1);
    assert.equal(kitchen.outOfStockCount, 0);
    assert.equal(kitchen.inventoryValue, 1500);

    const barista = computeWorkspaceSummaryMetrics(SAMPLE_ITEMS, 'BARISTA', null);
    assert.equal(barista.totalItems, 1);
    assert.equal(barista.outOfStockCount, 1);
    assert.equal(barista.inventoryValue, 200);

    const jebena = computeWorkspaceSummaryMetrics(SAMPLE_ITEMS, 'JEBENA', null);
    assert.equal(jebena.totalItems, 1);
    assert.equal(jebena.inStockCount, 1);
    assert.equal(jebena.inventoryValue, 2400);

    const extra = computeWorkspaceSummaryMetrics(SAMPLE_ITEMS, 'EXTRA', null);
    assert.equal(extra.totalItems, 1);
    assert.equal(extra.inventoryValue, 500);
  });

  test('filterItemsByWorkspaceScope filters by stockGroup, status, and search query', () => {
    assert.equal(filterItemsByWorkspaceScope(SAMPLE_ITEMS, 'KITCHEN', '', 'ALL').length, 2);
    assert.equal(filterItemsByWorkspaceScope(SAMPLE_ITEMS, 'KITCHEN', '', 'LOW_STOCK').map((i) => i._id).join(','), 'i2');
    assert.equal(filterItemsByWorkspaceScope(SAMPLE_ITEMS, 'BARISTA', '', 'OUT_OF_STOCK').map((i) => i._id).join(','), 'i3');
    assert.equal(filterItemsByWorkspaceScope(SAMPLE_ITEMS, 'KITCHEN', 'tom', 'ALL').map((i) => i._id).join(','), 'i1');
    assert.equal(filterItemsByWorkspaceScope(SAMPLE_ITEMS, 'UNASSIGNED', '', 'ALL').map((i) => i._id).join(','), 'i6');
  });

  test('filterAlertsByWorkspaceScope isolates server alerts to selected stockGroup', () => {
    const alerts = {
      outOfStock: [{ itemId: 'i3', name: 'Milk' }],
      lowStock: [{ itemId: 'i2', name: 'Oil' }, { itemId: 'i6', name: 'Legacy Spice' }],
    };
    const k = filterAlertsByWorkspaceScope(alerts, SAMPLE_ITEMS, 'KITCHEN');
    assert.equal(k.outOfStock.length, 0);
    assert.equal(k.lowStock.map((a) => a.itemId).join(','), 'i2');

    const u = filterAlertsByWorkspaceScope(alerts, SAMPLE_ITEMS, 'UNASSIGNED');
    assert.equal(u.lowStock.map((a) => a.itemId).join(','), 'i6');
  });
});

describe('WP-2N Movement & Recipe Station Filtering', () => {
  test('filterMovementsByWorkspaceScope scopes movements by item stockGroup and typeFilter', () => {
    const movements = [
      { _id: 'm1', item: 'i1', type: 'IN', storeId: 'MAIN' },
      { _id: 'm2', item: 'i2', type: 'OUT', storeId: 'KITCHEN' },
      { _id: 'm3', item: 'i3', type: 'OUT', storeId: 'BARISTA' },
      { _id: 'm4', item: 'i6', type: 'ADJUSTMENT', storeId: 'MAIN' },
    ];
    assert.equal(filterMovementsByWorkspaceScope(movements, SAMPLE_ITEMS, 'ALL', 'ALL').length, 4);
    assert.equal(filterMovementsByWorkspaceScope(movements, SAMPLE_ITEMS, 'KITCHEN', 'ALL').map((m) => m._id).join(','), 'm1,m2');
    assert.equal(filterMovementsByWorkspaceScope(movements, SAMPLE_ITEMS, 'KITCHEN', 'OUT').map((m) => m._id).join(','), 'm2');
    assert.equal(filterMovementsByWorkspaceScope(movements, SAMPLE_ITEMS, 'BARISTA', 'ALL').map((m) => m._id).join(','), 'm3');
    assert.equal(filterMovementsByWorkspaceScope(movements, SAMPLE_ITEMS, 'UNASSIGNED', 'ALL').map((m) => m._id).join(','), 'm4');
  });

  test('filterMenuItemsByWorkspaceScope & filterRecipesByWorkspaceScope use canonical station resolution', () => {
    const menu = [
      { _id: 'm1', name: { en: 'Shiro' }, station: 'KITCHEN', targetStation: 'KITCHEN' },
      { _id: 'm2', name: { en: 'Latte' }, station: 'BARISTA', targetStation: 'BARISTA' },
      { _id: 'm3', name: { en: 'Jebena' }, station: 'HOT_DRINK', targetStation: 'HOT_DRINK' },
    ];
    const menuMap = new Map(menu.map((m) => [m._id, m]));
    const recipes = [
      { _id: 'r1', menuItemId: 'm1' },
      { _id: 'r2', menuItemId: 'm2' },
      { _id: 'r3', menuItemId: 'm3' },
    ];

    assert.equal(filterMenuItemsByWorkspaceScope(menu, 'KITCHEN').map((m) => m._id).join(','), 'm1');
    assert.equal(filterMenuItemsByWorkspaceScope(menu, 'BARISTA').map((m) => m._id).join(','), 'm2');
    assert.equal(filterMenuItemsByWorkspaceScope(menu, 'JEBENA').map((m) => m._id).join(','), 'm3');
    assert.equal(filterMenuItemsByWorkspaceScope(menu, 'EXTRA').length, 0);

    assert.equal(filterRecipesByWorkspaceScope(recipes, menuMap, 'KITCHEN').map((r) => r._id).join(','), 'r1');
    assert.equal(filterRecipesByWorkspaceScope(recipes, menuMap, 'BARISTA').map((r) => r._id).join(','), 'r2');
    assert.equal(filterRecipesByWorkspaceScope(recipes, menuMap, 'JEBENA').map((r) => r._id).join(','), 'r3');
    assert.equal(filterRecipesByWorkspaceScope(recipes, menuMap, 'EXTRA').length, 0);
  });
});

describe('WP-2N InventoryUI Wiring & Preserved Protections', () => {
  const uiSrc = read('app/components/InventoryUI.jsx');

  test('InventoryUI imports and wires managerInventoryContext across Stock, Alerts, Movements, and Recipes', () => {
    assert.match(uiSrc, /from '@\/lib\/managerInventoryContext'/);
    assert.match(uiSrc, /computeWorkspaceSummaryMetrics\(/);
    assert.match(uiSrc, /filterAlertsByWorkspaceScope\(/);
    assert.match(uiSrc, /filterMovementsByWorkspaceScope\(/);
    assert.match(uiSrc, /filterMenuItemsByWorkspaceScope\(/);
    assert.match(uiSrc, /filterRecipesByWorkspaceScope\(/);
    // WP-2L version-aware DELETE and WP-2G CAS PATCH preserved
    assert.match(uiSrc, /handleDeactivateRecipe[\s\S]*body:\s*JSON\.stringify\(\{\s*version\s*\}\)/);
    assert.match(uiSrc, /buildRecipeEditPatch\(/);
  });
});
