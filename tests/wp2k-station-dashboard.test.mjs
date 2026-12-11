// tests/wp2k-station-dashboard.test.mjs — WP-2K Station Operational Dashboard tests (DB-free)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  INVENTORY_ATTENTION_REASON,
  evaluateStationInventoryItem,
  summarizeStationInventory,
  computeStationCoverageSummary,
} from '../lib/stationDashboardService.js';
import { filterStationInventory } from '../lib/stationWorkspaceUi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

describe('WP-2K Inventory Metric & Threshold Semantics', () => {
  test('availableStock uses currentStock - reservedStock and respects minimumStock=0', () => {
    const okZeroMin = evaluateStationInventoryItem({
      _id: '1',
      name: 'Salt',
      stockGroup: 'KITCHEN',
      unit: 'KG',
      currentStock: 5,
      reservedStock: 2,
      minimumStock: 0,
      status: 'In Stock',
    });
    assert.equal(okZeroMin.availableStock, 3);
    assert.equal(okZeroMin.derivedStatus, 'In Stock');
    assert.equal(okZeroMin.needsAttention, false);
    assert.deepEqual(okZeroMin.reasons, []);

    const outZeroMin = evaluateStationInventoryItem({
      _id: '2',
      name: 'Sugar',
      stockGroup: 'KITCHEN',
      unit: 'KG',
      currentStock: 2,
      reservedStock: 2,
      minimumStock: 0,
      status: 'Out Of Stock',
    });
    assert.equal(outZeroMin.availableStock, 0);
    assert.equal(outZeroMin.derivedStatus, 'Out Of Stock');
    assert.equal(outZeroMin.needsAttention, true);
    assert.deepEqual(outZeroMin.reasons, [INVENTORY_ATTENTION_REASON.ZERO_AVAILABLE]);
  });

  test('detects BELOW_MINIMUM and STATUS_CONFLICT without silently reinterpreting stored status', () => {
    const low = evaluateStationInventoryItem({
      _id: '3',
      name: 'Flour',
      stockGroup: 'KITCHEN',
      unit: 'KG',
      currentStock: 10,
      reservedStock: 6,
      minimumStock: 5,
      status: 'In Stock', // stale persisted status conflicting with derived Low Stock
    });
    assert.equal(low.availableStock, 4);
    assert.equal(low.derivedStatus, 'Low Stock');
    assert.equal(low.persistedStatus, 'In Stock');
    assert.equal(low.statusConflict, true);
    assert.equal(low.needsAttention, true);
    assert.deepEqual(low.reasons, [
      INVENTORY_ATTENTION_REASON.BELOW_MINIMUM,
      INVENTORY_ATTENTION_REASON.STATUS_CONFLICT,
    ]);
  });

  test('summarizeStationInventory enforces stockGroup isolation and avoids double-counting', () => {
    const docs = [
      { _id: '1', name: 'Tomato', stockGroup: 'KITCHEN', unit: 'KG', currentStock: 0, reservedStock: 0, minimumStock: 5, status: 'Out Of Stock' },
      { _id: '2', name: 'Onion', stockGroup: 'KITCHEN', unit: 'KG', currentStock: 3, reservedStock: 0, minimumStock: 5, status: 'Low Stock' },
      { _id: '3', name: 'Rice', stockGroup: 'KITCHEN', unit: 'KG', currentStock: 20, reservedStock: 0, minimumStock: 5, status: 'In Stock' },
      // Cross-station / EXTRA / unassigned must be excluded
      { _id: '4', name: 'Milk', stockGroup: 'BARISTA', unit: 'L', currentStock: 0, reservedStock: 0, minimumStock: 5, status: 'Out Of Stock' },
      { _id: '5', name: 'Napkins', stockGroup: 'EXTRA', unit: 'PCS', currentStock: 0, reservedStock: 0, minimumStock: 10, status: 'Out Of Stock' },
      { _id: '6', name: 'Legacy', stockGroup: null, unit: 'KG', currentStock: 0, reservedStock: 0, minimumStock: 5, status: 'Out Of Stock' },
    ];

    const res = summarizeStationInventory(docs, 'KITCHEN', 50);
    assert.equal(res.summary.totalItems, 3);
    assert.equal(res.summary.zeroAvailableCount, 1);
    assert.equal(res.summary.lowStockCount, 1);
    assert.equal(res.summary.inStockCount, 1);
    assert.equal(res.summary.positiveAvailableCount, 2);
    assert.equal(res.summary.attentionCount, 2);
    assert.equal(res.attentionItems.length, 2);
    assert.equal(res.attentionItems[0].name, 'Tomato');
    assert.equal(res.attentionItems[1].name, 'Onion');
    assert.equal(res.attentionTruncated, false);
  });

  test('summarizeStationInventory marks attentionTruncated when exceeding limit', () => {
    const docs = [
      { _id: '1', name: 'A', stockGroup: 'BARISTA', unit: 'L', currentStock: 0, minimumStock: 2, status: 'Out Of Stock' },
      { _id: '2', name: 'B', stockGroup: 'BARISTA', unit: 'L', currentStock: 1, minimumStock: 2, status: 'Low Stock' },
    ];
    const res = summarizeStationInventory(docs, 'BARISTA', 1);
    assert.equal(res.summary.attentionCount, 2);
    assert.equal(res.attentionItems.length, 1);
    assert.equal(res.attentionTruncated, true);
  });
});

describe('WP-2K MenuItem & Recipe Coverage Metrics', () => {
  test('computeStationCoverageSummary preserves all canonical states and qualifies INVALID_RECIPE', () => {
    const menuDocs = [
      { _id: 'm1', name: { en: 'Shiro' }, station: 'KITCHEN', inventoryPolicy: 'TRACKED' },
      { _id: 'm2', name: { en: 'Tibs' }, station: 'KITCHEN', inventoryPolicy: 'TRACKED' },
      { _id: 'm3', name: { en: 'Pasta' }, station: 'KITCHEN', inventoryPolicy: 'TRACKED' },
      { _id: 'm4', name: { en: 'Soup' }, station: 'KITCHEN', inventoryPolicy: 'TRACKED' },
      { _id: 'm5', name: { en: 'Bread' }, station: 'KITCHEN', inventoryPolicy: 'UNTRACKED' },
      { _id: 'm6', name: { en: 'Legacy Dish' }, station: 'KITCHEN' }, // UNKNOWN policy
    ];
    const validInvId = '507f1f77bcf86cd799439011';
    const recipes = [
      {
        menuItemId: 'm1',
        isActive: true,
        ingredients: [{ inventoryItemId: validInvId, quantity: 1, unit: 'KG' }],
      },
      {
        menuItemId: 'm3',
        isActive: false,
        ingredients: [{ inventoryItemId: validInvId, quantity: 1, unit: 'KG' }],
      },
      {
        menuItemId: 'm4',
        isActive: true,
        ingredients: [], // structurally unusable
      },
    ];

    const cov = computeStationCoverageSummary(menuDocs, recipes, 50);
    assert.equal(cov.summary.totalMenuItems, 6);
    assert.equal(cov.summary.trackedCount, 4);
    assert.equal(cov.summary.coveredCount, 1);
    assert.equal(cov.summary.missingRecipeCount, 1);
    assert.equal(cov.summary.inactiveRecipeCount, 1);
    assert.equal(cov.summary.invalidRecipeCount, 1);
    assert.equal(cov.summary.needsRecipeAttentionCount, 3);
    assert.equal(cov.summary.untrackedCount, 1);
    assert.equal(cov.summary.unknownPolicyCount, 1);
    assert.equal(cov.summary.totalRecipes, 3);
    assert.equal(cov.summary.activeRecipesCount, 2);
    assert.equal(cov.summary.inactiveRecipesCount, 1);

    assert.equal(cov.attention.missingRecipeItems[0].id, 'm2');
    assert.equal(cov.attention.inactiveRecipeItems[0].id, 'm3');
    assert.equal(cov.attention.invalidRecipeItems[0].id, 'm4');
    assert.equal(cov.attention.unknownPolicyItems[0].id, 'm6');
    assert.match(cov.qualifications.invalidRecipeNote, /structural/i);
  });
});

describe('WP-2K API Security & Partial Failure Contract', () => {
  const routeSrc = read('app/api/station/dashboard/route.js');
  const serviceSrc = read('lib/stationDashboardService.js');

  test('dashboard route enforces station auth, server-derived scope, and read-only GET', () => {
    assert.match(routeSrc, /requireAuth\(request,\s*STATION_WORKSPACE_ROLES\)/);
    assert.match(routeSrc, /resolveStationScope\(auth\.payload\?\.role\)/);
    assert.match(routeSrc, /if \(!scope\) return fail\("Forbidden", 403\)/);
    assert.match(routeSrc, /export const GET = withApi\(/);
    assert.doesNotMatch(routeSrc, /export const (POST|PUT|PATCH|DELETE)\b/);
    for (const forbidden of ['searchParams.get("station")', 'searchParams.get("stockGroup")', 'searchParams.get("role")']) {
      assert.equal(routeSrc.includes(forbidden), false);
    }
  });

  test('dashboard service handles partial failures without fake zeros and excludes sensitive fields', () => {
    assert.match(serviceSrc, /Promise\.allSettled/);
    assert.match(serviceSrc, /partial:\s*!inventoryOk \|\| !coverageOk/);
    assert.match(serviceSrc, /inventory:\s*inventoryOk \? invResult\.value : null/);
    assert.match(serviceSrc, /coverage:\s*coverageOk \? covResult\.value : null/);
    const selectMatch = serviceSrc.match(/InventoryItem\.find\(\{ stockGroup \}\)\s*\.select\("([^"]+)"\)/);
    assert.ok(selectMatch, 'InventoryItem query must use explicit literal select');
    const selectedFields = new Set(selectMatch[1].split(/\s+/).filter(Boolean));
    for (const sensitive of ['cost', 'supplier', 'unitRevision', 'generation', 'margin', 'price']) {
      assert.equal(selectedFields.has(sensitive), false, `InventoryItem select must not include ${sensitive}`);
    }
  });
});

describe('WP-2K UI Integration & Filtering Contract', () => {
  test('filterStationInventory supports statusFilter alongside search query', () => {
    const items = [
      { id: '1', name: 'Salt', status: 'In Stock' },
      { id: '2', name: 'Flour', status: 'Low Stock' },
      { id: '3', name: 'Oil', status: 'Out Of Stock' },
    ];
    assert.equal(filterStationInventory(items, '', 'ALL').length, 3);
    assert.equal(filterStationInventory(items, '', 'OUT_OF_STOCK').map((i) => i.id).join(','), '3');
    assert.equal(filterStationInventory(items, '', 'LOW_STOCK').map((i) => i.id).join(','), '2');
    assert.equal(filterStationInventory(items, '', 'IN_STOCK').map((i) => i.id).join(','), '1');
  });

  test('StationWorkspaceClient integrates /api/station/dashboard with freshness, stale, and metric navigation', () => {
    const uiSrc = read('app/components/StationWorkspaceClient.jsx');
    assert.match(uiSrc, /\/api\/station\/dashboard/);
    assert.match(uiSrc, /dashboardRes\.stale/);
    assert.match(uiSrc, /dashboardRes\.refresh/);
    assert.match(uiSrc, /dashStaleWarning/);
    assert.match(uiSrc, /dashPartialWarning/);
    assert.match(uiSrc, /openInventoryFiltered/);
    assert.match(uiSrc, /openMenuFiltered/);
    // Still strictly read-only
    for (const forbidden of ['/api/inventory/items', '/api/recipes', 'POST', 'PATCH', 'DELETE']) {
      assert.equal(uiSrc.includes(forbidden), false);
    }
  });
});
