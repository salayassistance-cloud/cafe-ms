// tests/wp2j-station-workspace-ui.test.mjs — WP-2J Station Workspace UI tests (DB-free)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  STATION_WORKSPACE_CONFIG,
  workspaceHrefForKdsStation,
  getStationWorkspaceConfig,
  managerRecipeSetupHref,
  managerRecipeListHref,
  managerMenuPolicyHref,
  summarizeCoverageCounts,
  filterStationInventory,
  filterStationMenuItems,
  filterStationRecipes,
  classifyStationApiError,
  isRawBackendIdentifier,
  safeStationDisplayText,
  formatStationAttentionItemDisplay,
  formatStationInventoryDisplay,
  formatStationMenuItemDisplay,
  formatStationRecipeDisplay,
} from '../lib/stationWorkspaceUi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

describe('WP-2J Station Workspace Navigation & Route Guarding', () => {
  test('all three preparation stations have workspace routes under their guarded layouts', () => {
    assert.equal(workspaceHrefForKdsStation('FOOD'), '/kds/workspace');
    assert.equal(workspaceHrefForKdsStation('DRINK'), '/barista/workspace');
    assert.equal(workspaceHrefForKdsStation('HOT_DRINK'), '/jebena/workspace');
    assert.equal(workspaceHrefForKdsStation('UNKNOWN'), '/kds/workspace');

    const kdsPage = read('app/kds/workspace/page.js');
    const baristaPage = read('app/barista/workspace/page.js');
    const jebenaPage = read('app/jebena/workspace/page.js');

    assert.match(kdsPage, /station="KITCHEN"/);
    assert.match(kdsPage, /kdsHref="\/kds"/);
    assert.match(baristaPage, /station="BARISTA"/);
    assert.match(baristaPage, /kdsHref="\/barista"/);
    assert.match(jebenaPage, /station="HOT_DRINK"/);
    assert.match(jebenaPage, /kdsHref="\/jebena"/);

    // Server-side layout guards remain intact for all 3 stations
    assert.match(read('app/kds/layout.js'), /getPortalSession\("KITCHEN"\)/);
    assert.match(read('app/barista/layout.js'), /getPortalSession\("BARISTA"\)/);
    assert.match(read('app/jebena/layout.js'), /getPortalSession\("HOT_DRINK"\)/);

    // EXTRA must never have a station workspace
    assert.equal(STATION_WORKSPACE_CONFIG.EXTRA, undefined);
    assert.equal(fs.existsSync(path.join(root, 'app', 'extra', 'workspace', 'page.js')), false);
  });

  test('KitchenDisplay links to the station workspace without altering KDS order flow', () => {
    const kds = read('app/components/KitchenDisplay.js');
    assert.match(kds, /workspaceHrefForKdsStation\(station\)/);
    assert.match(kds, /Stock & Recipes/);
  });

  test('station workspace config maps canonical stockGroups and KDS links', () => {
    assert.equal(getStationWorkspaceConfig('KITCHEN').stockGroup, 'KITCHEN');
    assert.equal(getStationWorkspaceConfig('BARISTA').stockGroup, 'BARISTA');
    assert.equal(getStationWorkspaceConfig('HOT_DRINK').stockGroup, 'JEBENA');
  });
});

describe('WP-2J Pure Filtering, Coverage & Error Classification', () => {
  test('filterStationInventory searches operational fields only', () => {
    const items = [
      { id: '1', name: 'Tomatoes', category: 'Produce', unit: 'KG', status: 'In Stock' },
      { id: '2', name: 'Cooking Oil', category: 'Pantry', unit: 'L', status: 'Low Stock' },
    ];
    assert.equal(filterStationInventory(items, '').length, 2);
    assert.equal(filterStationInventory(items, 'tomato').length, 1);
    assert.equal(filterStationInventory(items, 'low stock').length, 1);
    assert.equal(filterStationInventory(items, 'missing').length, 0);
  });

  test('filterStationMenuItems filters by coverage status and search query', () => {
    const menu = [
      { id: 'm1', name: 'Shiro', category: 'Main', inventoryPolicy: 'TRACKED', recipeCoverage: 'COVERED' },
      { id: 'm2', name: 'Tibs', category: 'Grill', inventoryPolicy: 'TRACKED', recipeCoverage: 'MISSING_RECIPE' },
      { id: 'm3', name: 'Water', category: 'Drinks', inventoryPolicy: 'UNTRACKED', recipeCoverage: 'UNTRACKED' },
    ];
    assert.equal(filterStationMenuItems(menu, '', 'ALL').length, 3);
    assert.equal(filterStationMenuItems(menu, '', 'MISSING_RECIPE').map((m) => m.id).join(','), 'm2');
    assert.equal(filterStationMenuItems(menu, 'water', 'UNTRACKED').length, 1);
    assert.equal(filterStationMenuItems(menu, 'water', 'COVERED').length, 0);
  });

  test('filterStationRecipes filters by active state, menu name, and ingredient name', () => {
    const recipes = [
      {
        id: 'r1',
        isActive: true,
        menuItem: { name: 'Latte', category: 'Coffee' },
        ingredients: [{ name: 'Milk' }, { name: 'Espresso Beans' }],
      },
      {
        id: 'r2',
        isActive: false,
        menuItem: { name: 'Old Smoothie', category: 'Cold' },
        ingredients: [{ name: 'Mango' }],
      },
    ];
    assert.equal(filterStationRecipes(recipes, '', 'ALL').length, 2);
    assert.equal(filterStationRecipes(recipes, '', 'ACTIVE').length, 1);
    assert.equal(filterStationRecipes(recipes, '', 'INACTIVE').length, 1);
    assert.equal(filterStationRecipes(recipes, 'espresso', 'ALL').length, 1);
    assert.equal(filterStationRecipes(recipes, 'mango', 'ACTIVE').length, 0);
  });

  test('summarizeCoverageCounts returns raw page counts without misleading percentages', () => {
    const summary = summarizeCoverageCounts([
      { recipeCoverage: 'COVERED' },
      { recipeCoverage: 'MISSING_RECIPE' },
      { recipeCoverage: 'INACTIVE_RECIPE' },
      { recipeCoverage: 'INVALID_RECIPE' },
      { recipeCoverage: 'UNTRACKED' },
      { recipeCoverage: 'UNKNOWN_POLICY' },
    ]);
    assert.equal(summary.total, 6);
    assert.equal(summary.COVERED, 1);
    assert.equal(summary.MISSING_RECIPE, 1);
    assert.equal(summary.INACTIVE_RECIPE, 1);
    assert.equal(summary.INVALID_RECIPE, 1);
    assert.equal(summary.UNTRACKED, 1);
    assert.equal(summary.UNKNOWN_POLICY, 1);
    assert.equal('percentage' in summary, false);
  });

  test('Manager-authorized entry point URLs target protected Manager routes', () => {
    assert.equal(
      managerRecipeSetupHref('abc123'),
      '/manager/inventory?tab=recipes&createMenuId=abc123'
    );
    assert.equal(managerRecipeSetupHref(''), '/manager/inventory?tab=recipes');
    assert.equal(managerRecipeListHref(), '/manager/inventory?tab=recipes');
    assert.equal(managerMenuPolicyHref(), '/manager/menu-crud');
  });

  test('classifyStationApiError handles session expiry, 403, INVALID_CURSOR, 404, 429, 503', () => {
    assert.equal(
      classifyStationApiError({ status: 401, data: { code: 'SESSION_EXPIRED' } }).kind,
      'session'
    );
    assert.equal(classifyStationApiError({ status: 403 }).kind, 'forbidden');
    assert.equal(
      classifyStationApiError({ status: 400, data: { code: 'INVALID_CURSOR' } }).kind,
      'invalidCursor'
    );
    assert.equal(classifyStationApiError({ status: 404 }).kind, 'notFound');
    assert.equal(classifyStationApiError({ status: 429 }).kind, 'rateLimited');
    assert.equal(classifyStationApiError({ status: 503 }).kind, 'dbUnavailable');
  });
});

describe('WP-2J StationWorkspaceClient Security & Read-Only Contract', () => {
  const clientSrc = read('app/components/StationWorkspaceClient.jsx');

  test('uses only WP-2I station read endpoints and never calls Manager mutation endpoints', () => {
    assert.match(clientSrc, /\/api\/station\/inventory/);
    assert.match(clientSrc, /\/api\/station\/menu/);
    assert.match(clientSrc, /\/api\/station\/recipes/);

    for (const forbidden of [
      '/api/inventory/items',
      '/api/inventory/receive',
      '/api/inventory/waste',
      '/api/inventory/transfer',
      '/api/inventory/adjustment',
      '/api/recipes',
      '/api/menu',
      '/enable-stores',
      'POST',
      'PATCH',
      'DELETE',
    ]) {
      assert.equal(
        clientSrc.includes(forbidden),
        false,
        `StationWorkspaceClient must not reference ${forbidden}`
      );
    }
  });

  test('never exposes financial, supplier, or internal CAS fields', () => {
    for (const sensitive of ['unitRevision', 'supplier', 'margin', 'totalValue', 'cost']) {
      assert.equal(
        new RegExp(`\\bitem\\.${sensitive}\\b`).test(clientSrc) ||
          new RegExp(`\\brecipe\\.${sensitive}\\b`).test(clientSrc),
        false,
        `StationWorkspaceClient must not render ${sensitive}`
      );
    }
  });

  test('removes backend-oriented operational copy while preserving honest coverage semantics and Manager gating', () => {
    assert.equal(clientSrc.includes('Operational Read-Only'), false);
    assert.equal(
      clientSrc.includes('Stock mutations, recipe creation/editing, and policy changes require Manager authorization.'),
      false
    );
    assert.match(clientSrc, /mgrAuthRequiredHint/);
    assert.match(clientSrc, /covInvalidQualifier/);
    assert.match(clientSrc, /covUntrackedNote/);
    assert.match(clientSrc, /covUnknownNote/);
    assert.match(clientSrc, /searchPageScopeNote/);
    assert.match(clientSrc, /covCountsNote/);
  });

  test('renders neutral navigation container, neutral summary cards, top-right controls, and Ethiopian date/time across all three stations', () => {
    // All three station pages delegate to StationWorkspaceClient
    for (const pagePath of [
      'app/kds/workspace/page.js',
      'app/barista/workspace/page.js',
      'app/jebena/workspace/page.js',
    ]) {
      assert.match(read(pagePath), /StationWorkspaceClient/);
    }

    // All three stations share exact BONO pill tabs without isKdsWorkspace divergence
    assert.equal(clientSrc.includes('isKdsWorkspace'), false);
    assert.equal(clientSrc.includes('SettingsGear'), false);
    assert.equal(clientSrc.includes('dashSnapshotNote'), false);
    assert.match(clientSrc, /className="mt-3 flex flex-wrap gap-2"/);
    assert.match(
      clientSrc,
      /border-\[#FFD600\] bg-\[#FFD600\] text-\[#1E293B\].*dark:border-\[#FF5E00\] dark:bg-\[#FF5E00\] dark:text-white/
    );

    // All three station short titles (without Workspace)
    assert.match(clientSrc, /KITCHEN:\s*\{\s*en:\s*'Kitchen'/);
    assert.match(clientSrc, /BARISTA:\s*\{\s*en:\s*'Barista'/);
    assert.match(clientSrc, /HOT_DRINK:\s*\{\s*en:\s*'Jebena Buna'/);

    // Top-right language and theme controls together
    assert.match(
      clientSrc,
      /<div className="flex flex-wrap items-center justify-end gap-2">\s*<LanguageToggle \/>\s*<ThemeToggleHome \/>\s*<\/div>/
    );

    // Summary sections do not use colored metric tile backgrounds
    const invStart = clientSrc.indexOf('{/* B1. Inventory Overview */}');
    const invEnd = clientSrc.indexOf('{/* B2. Inventory Attention List */}');
    const covStart = clientSrc.indexOf('{/* B3. MenuItem & Recipe Coverage Overview */}');
    const covEnd = clientSrc.indexOf('{/* B4. Recipe Attention List */}');
    assert.ok(invStart > 0 && invEnd > invStart);
    assert.ok(covStart > 0 && covEnd > covStart);
    const summaryMarkup =
      clientSrc.slice(invStart, invEnd) + '\n' + clientSrc.slice(covStart, covEnd);
    for (const colored of ['#FEF2F2', '#FEF3C7', '#F0FDF4', 'bg-amber-50', 'bg-orange-50']) {
      assert.equal(
        summaryMarkup.includes(colored),
        false,
        `Summary sections must not include colored class ${colored}`
      );
    }
  });

  test('hides internal IDs and technical policy text in both English and Amharic', () => {
    assert.equal(clientSrc.includes('recipe.menuItemId'), false);
    assert.equal(clientSrc.includes('inspectRecipe.menuItemId'), false);
    assert.equal(clientSrc.includes('{item.inventoryPolicy}'), false);
    assert.equal(clientSrc.includes('Unknown Policy'), false);
    assert.equal(clientSrc.includes("policyUnknown: 'UNKNOWN'"), false);
    assert.match(clientSrc, /formatStationMenuItemDisplay/);
    assert.match(clientSrc, /unnamedMenuItem: 'Menu item'/);
    assert.match(clientSrc, /unnamedMenuItem: 'የምናሌ እቃ'/);
    assert.match(clientSrc, /policyTracked: 'Tracked'/);
    assert.match(clientSrc, /policyTracked: 'ክትትል የሚደረግበት'/);
  });

  test('WP-KDS-RAW-BACKEND-ID-LEAKAGE-FIX-1: sanitizes raw ObjectIds including 6a9624fbba52f481a6966297 across all workspace renderers while preserving internal IDs', () => {
    const id1 = '6a9624fbba52f481a6966297';
    const id2 = '6a9e08fde181fd8bca085a3e';
    const id3 = '6b0123456789abcdef012345';

    const copyEn = {
      unavailableLabel: 'Unavailable',
      generalCategory: 'General',
      unknownIngredient: 'Unnamed ingredient',
      policyTracked: 'Tracked',
      policyUntracked: 'Not tracked',
      statusFilterOut: 'Out Of Stock',
      statusFilterLow: 'Low Stock',
      statusFilterIn: 'In Stock',
    };
    const copyAm = {
      unavailableLabel: 'መረጃው አልተገኘም',
      generalCategory: 'አጠቃላይ',
      unknownIngredient: 'ያልተሰየመ ግብዓት',
      policyTracked: 'ክትትል የሚደረግበት',
      policyUntracked: 'ክትትል የሌለው',
      statusFilterOut: 'ክምችት አልቋል',
      statusFilterLow: 'ዝቅተኛ ክምችት',
      statusFilterIn: 'በክምችት ውስጥ',
    };

    // Legitimate business names are preserved (including words with hex chars)
    assert.equal(isRawBackendIdentifier('Cafe Tea'), false);
    assert.equal(safeStationDisplayText('Cafe Tea', 'Unavailable'), 'Cafe Tea');
    assert.equal(isRawBackendIdentifier(id1), true);
    assert.equal(isRawBackendIdentifier(`ObjectId("${id2}")`), true);

    // 1. Attention item with raw ObjectId name
    const attDispEn = formatStationAttentionItemDisplay(
      { itemId: id1, name: id1, derivedStatus: 'OUT_OF_STOCK', persistedStatus: 'IN_STOCK' },
      copyEn
    );
    const attDispAm = formatStationAttentionItemDisplay(
      { itemId: id1, name: id1, derivedStatus: 'OUT_OF_STOCK', persistedStatus: 'IN_STOCK' },
      copyAm
    );
    assert.equal(attDispEn.name, 'Unavailable');
    assert.equal(attDispAm.name, 'መረጃው አልተገኘም');

    // 2. Inventory item with raw ObjectId category (e.g., MenuItem/Inventory category ref)
    const invItem = { id: id2, name: 'Tomatoes', category: id1, unit: 'KG', status: 'IN_STOCK' };
    const invDisp = formatStationInventoryDisplay(invItem, copyEn);
    assert.equal(invDisp.name, 'Tomatoes');
    assert.equal(invDisp.category, '—');
    assert.equal(invItem.id, id2); // internal ID preserved

    // 3. Menu item with raw ObjectId category and UNKNOWN policy
    const menuItem = { id: id3, name: 'Shiro Wot', category: id1, inventoryPolicy: 'UNKNOWN' };
    const menuDisp = formatStationMenuItemDisplay(menuItem, copyEn);
    assert.equal(menuDisp.name, 'Shiro Wot');
    assert.equal(menuDisp.category, 'General');
    assert.equal(menuDisp.policyLabel, null);
    assert.equal(managerRecipeSetupHref(menuItem.id), `/manager/inventory?tab=recipes&createMenuId=${id3}`);

    // 4. Recipe with unresolved menuItem name (ObjectId), ObjectId category, and unresolved ingredient
    const recipe = {
      id: id3,
      menuItemId: id2,
      menuItem: { name: id2, category: id1 },
      ingredients: [
        { inventoryItemId: id1, name: id1, quantity: 2, unit: 'KG' },
        { inventoryItemId: 'ing-2', name: 'Cooking Oil', quantity: 1, unit: 'L' },
      ],
    };
    const recDisp = formatStationRecipeDisplay(recipe, copyEn);
    assert.equal(recDisp.menuName, 'Unavailable');
    assert.equal(recDisp.menuCategory, null);
    assert.equal(recDisp.ingredients[0].displayName, 'Unnamed ingredient');
    assert.equal(recDisp.ingredients[0].inventoryItemId, id1); // internal ID preserved
    assert.equal(recDisp.ingredients[1].displayName, 'Cooking Oil');

    const renderedText = [
      attDispEn.name,
      attDispAm.name,
      invDisp.name,
      invDisp.category,
      menuDisp.name,
      menuDisp.category,
      menuDisp.policyLabel || '',
      recDisp.menuName,
      recDisp.menuCategory || '',
      ...recDisp.ingredients.map((i) => `${i.displayName} ${i.displayUnit}`),
    ].join('\n');
    for (const rawId of [id1, id2, id3, id1.slice(0, 8), id2.slice(0, 8), id3.slice(0, 8)]) {
      assert.equal(
        renderedText.includes(rawId),
        false,
        `Rendered text must not contain raw or truncated ID ${rawId}`
      );
    }

    // Verify StationWorkspaceClient wires all four formatters
    assert.match(clientSrc, /formatStationAttentionItemDisplay\(it, c\)/);
    assert.match(clientSrc, /formatStationInventoryDisplay\(item, c\)/);
    assert.match(clientSrc, /formatStationMenuItemDisplay\(item, c\)/);
    assert.match(clientSrc, /formatStationRecipeDisplay\(recipe, c\)/);
    assert.match(clientSrc, /formatStationRecipeDisplay\(inspectRecipe, c\)/);
  });

  test('WP-KDS-STATION-LANGUAGE-TOGGLE-PARITY-1: LanguageToggle is enabled across all six station main and workspace routes', () => {
    const toggleSrc = read('app/components/LanguageToggle.jsx');
    const kdsBoardSrc = read('app/components/KitchenDisplay.js');

    // LanguageToggle must not hide on /kds, /kds/workspace, /barista, /barista/workspace, /jebena, /jebena/workspace
    const hiddenMatch = toggleSrc.match(/const HIDDEN_ROUTES\s*=\s*\[([^\]]*)\]/);
    assert.ok(hiddenMatch, 'HIDDEN_ROUTES must be defined in LanguageToggle.jsx');
    for (const route of ['/kds', '/barista', '/jebena']) {
      assert.equal(
        hiddenMatch[1].includes(route),
        false,
        `LanguageToggle must not suppress ${route}`
      );
    }

    // Main station boards (Kitchen, Barista, Jebena) render LanguageToggle
    assert.match(kdsBoardSrc, /import LanguageToggle from '@\/app\/components\/LanguageToggle'/);
    assert.match(kdsBoardSrc, /<LanguageToggle \/>/);

    // All three main pages mount KitchenDisplay and all three workspace pages mount StationWorkspaceClient
    for (const pagePath of ['app/kds/page.js', 'app/barista/page.js', 'app/jebena/page.js']) {
      assert.match(read(pagePath), /KitchenDisplay/);
    }
    for (const wsPath of [
      'app/kds/workspace/page.js',
      'app/barista/workspace/page.js',
      'app/jebena/workspace/page.js',
    ]) {
      assert.match(read(wsPath), /StationWorkspaceClient/);
    }
  });
});
