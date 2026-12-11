// tests/wp2o-server-station-aggregation.test.mjs — WP-2O Server-Side Exact Station Metrics tests (DB-free)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

register(new URL('./helpers/pos-phase25-loader.mjs', import.meta.url));

const {
  DASHBOARD_SCOPES,
  parseDashboardStockGroupParam,
  formatOverviewByScope,
  getInventoryOverviewByScope,
  getInventoryOverview,
} = await import('../lib/inventoryDashboardService.js');
const { computeWorkspaceSummaryMetrics } = await import('../lib/managerInventoryContext.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('WP-2O: parseDashboardStockGroupParam validates allowed scopes and rejects invalid inputs', () => {
  assert.deepEqual(parseDashboardStockGroupParam(null), { ok: true, scope: 'ALL' });
  assert.deepEqual(parseDashboardStockGroupParam(''), { ok: true, scope: 'ALL' });
  for (const s of DASHBOARD_SCOPES) {
    assert.deepEqual(parseDashboardStockGroupParam(s.toLowerCase()), { ok: true, scope: s });
  }
  assert.equal(parseDashboardStockGroupParam('HOT_DRINK').ok, false);
  assert.equal(parseDashboardStockGroupParam('BOGUS').ok, false);
});

test('WP-2O: formatOverviewByScope handles empty, all 6 scopes, malformed keys, and zero double-counting', () => {
  const empty = formatOverviewByScope([]);
  for (const s of DASHBOARD_SCOPES) {
    assert.deepEqual(empty[s], {
      totalItems: 0,
      lowStockCount: 0,
      outOfStockCount: 0,
      inStockCount: 0,
      inventoryValue: 0,
    });
  }

  const buckets = [
    { _id: 'KITCHEN', totalItems: 250, lowStockCount: 10, outOfStockCount: 5, inStockCount: 235, inventoryValue: 12345.678 },
    { _id: 'BARISTA', totalItems: 120, lowStockCount: 4, outOfStockCount: 2, inStockCount: 114, inventoryValue: 5000.111 },
    { _id: 'JEBENA', totalItems: 30, lowStockCount: 1, outOfStockCount: 0, inStockCount: 29, inventoryValue: 900.2 },
    { _id: 'EXTRA', totalItems: 45, lowStockCount: 2, outOfStockCount: 1, inStockCount: 42, inventoryValue: 450.0 },
    { _id: 'UNASSIGNED', totalItems: 8, lowStockCount: 3, outOfStockCount: 1, inStockCount: 4, inventoryValue: 100.0 },
    // Any malformed key collapses into UNASSIGNED without double-counting
    { _id: 'LEGACY_BAD', totalItems: 2, lowStockCount: 0, outOfStockCount: 1, inStockCount: 1, inventoryValue: 25.0 },
  ];

  const out = formatOverviewByScope(buckets);
  assert.equal(out.KITCHEN.totalItems, 250);
  assert.equal(out.KITCHEN.inventoryValue, 12345.68);
  assert.equal(out.BARISTA.totalItems, 120);
  assert.equal(out.JEBENA.totalItems, 30);
  // Legacy EXTRA and malformed scopes collapse into UNASSIGNED; they are never
  // a supported dashboard scope and are never counted twice.
  assert.equal(out.EXTRA, undefined);
  assert.equal(out.UNASSIGNED.totalItems, 55);
  assert.equal(out.UNASSIGNED.lowStockCount, 5);
  assert.equal(out.UNASSIGNED.outOfStockCount, 3);
  assert.equal(out.UNASSIGNED.inStockCount, 47);
  assert.equal(out.UNASSIGNED.inventoryValue, 575);

  // ALL equals the exact disjoint sum of supported stock areas only.
  assert.equal(out.ALL.totalItems, 400);
  assert.equal(out.ALL.lowStockCount, 15);
  assert.equal(out.ALL.outOfStockCount, 7);
  assert.equal(out.ALL.inStockCount, 378);
  assert.equal(out.ALL.inventoryValue, 18245.99);
});

test('WP-2O: getInventoryOverviewByScope runs single-pass MongoDB aggregation with canonical rules', async () => {
  let capturedPipeline = null;
  const conn = {
    models: {
      InventoryItem: {
        aggregate: async (pipeline) => {
          capturedPipeline = pipeline;
          return [
            { _id: 'KITCHEN', totalItems: 210, lowStockCount: 5, outOfStockCount: 2, inStockCount: 203, inventoryValue: 4200 },
            { _id: 'UNASSIGNED', totalItems: 3, lowStockCount: 1, outOfStockCount: 0, inStockCount: 2, inventoryValue: 30 },
          ];
        },
      },
    },
  };

  const byScope = await getInventoryOverviewByScope(conn);
  assert.ok(Array.isArray(capturedPipeline));
  assert.equal(capturedPipeline.length, 2);
  assert.ok(capturedPipeline[0].$addFields.availableStock);
  assert.ok(capturedPipeline[0].$addFields.resolvedScope);
  assert.ok(capturedPipeline[1].$group);
  assert.equal(byScope.KITCHEN.totalItems, 210);
  // ALL counts supported stock areas only; UNASSIGNED stays outside ALL.
  assert.equal(byScope.ALL.totalItems, 210);

  const kitchenOnly = await getInventoryOverview(conn, { stockGroup: 'KITCHEN' });
  assert.equal(kitchenOnly.totalItems, 210);
  assert.equal(kitchenOnly.inventoryValue, 4200);
});

test('WP-2O: computeWorkspaceSummaryMetrics uses overviewByScope even when loaded items < total (>200 dataset)', () => {
  const cappedItems = Array.from({ length: 200 }, (_, i) => ({
    _id: String(i),
    stockGroup: 'KITCHEN',
    currentStock: 10,
    reservedStock: 0,
    minimumStock: 2,
    cost: 10,
  }));
  const overviewByScope = {
    ALL: { totalItems: 420, lowStockCount: 15, outOfStockCount: 5, inStockCount: 400, inventoryValue: 50000 },
    KITCHEN: { totalItems: 260, lowStockCount: 10, outOfStockCount: 2, inStockCount: 248, inventoryValue: 30000 },
    BARISTA: { totalItems: 100, lowStockCount: 3, outOfStockCount: 2, inStockCount: 95, inventoryValue: 12000 },
    JEBENA: { totalItems: 40, lowStockCount: 1, outOfStockCount: 1, inStockCount: 38, inventoryValue: 6000 },
    EXTRA: { totalItems: 20, lowStockCount: 1, outOfStockCount: 0, inStockCount: 19, inventoryValue: 2000 },
    UNASSIGNED: { totalItems: 0, lowStockCount: 0, outOfStockCount: 0, inStockCount: 0, inventoryValue: 0 },
  };

  const kitchen = computeWorkspaceSummaryMetrics(cappedItems, 'KITCHEN', overviewByScope, true);
  assert.equal(kitchen.source, 'server_overview');
  assert.equal(kitchen.truncated, false);
  assert.equal(kitchen.totalItems, 260);
  assert.equal(kitchen.inventoryValue, 30000);

  // Fallback when server aggregation is unavailable
  const fallback = computeWorkspaceSummaryMetrics(cappedItems, 'KITCHEN', null, true);
  assert.equal(fallback.source, 'scoped_items');
  assert.equal(fallback.truncated, true);
  assert.equal(fallback.totalItems, 200);
});

test('WP-2O: API route and InventoryUI security/integration contracts', () => {
  const routeSrc = read('app/api/manager/inventory-dashboard/route.js');
  assert.match(routeSrc, /requireAuth\(request,\s*\["MANAGER"\]\)/);
  assert.match(routeSrc, /can\(auth\.payload\.role,\s*"inventory:read"\)/);
  assert.match(routeSrc, /parseDashboardStockGroupParam/);
  assert.match(routeSrc, /getInventoryOverviewByScope/);
  assert.match(routeSrc, /isDbError\(err\)/);
  assert.doesNotMatch(routeSrc, /export const (POST|PUT|PATCH|DELETE)\b/);

  const uiSrc = read('app/components/InventoryUI.jsx');
  assert.match(uiSrc, /overviewByScope/);
  assert.match(uiSrc, /loadingKpis/);
  assert.match(uiSrc, /dashboardError/);
});
