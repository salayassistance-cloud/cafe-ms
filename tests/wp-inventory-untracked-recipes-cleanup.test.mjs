import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import ts from 'typescript';

import { translations } from '../lib/translations.js';
import { getLocalizedSingleString } from '../lib/displayName.js';
import * as managerUiSanitize from '../lib/managerUiSanitize.js';

const require = createRequire(import.meta.url);
const ROOT = process.cwd();

const EXTRA_APPROVAL_SENTENCE =
  'Approve existing Kitchen, Barista, or Jebena stock items for Waiter Extra selection. Extras use the canonical InventoryItem balance and unit.';
const EXAMPLE_ID = '6adb1f948b062aef28c08e7';
const OTHER_ID_1 = '6a9624fbba52f481a6966297';
const OTHER_ID_2 = '6a9e08fde181fd8bca085a3e';

function loadRecipesMenuInventoryListComponent() {
  const filePath = path.join(ROOT, 'app/components/RecipesMenuInventoryList.jsx');
  const source = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  }).outputText;

  const mod = { exports: {} };
  const customRequire = (specifier) => {
    if (specifier === 'react') return React;
    if (specifier === '@tabler/icons-react') {
      return {
        IconChefHat: (props) => React.createElement('svg', props),
      };
    }
    if (specifier === '@/lib/displayName') {
      return { getLocalizedSingleString };
    }
    if (specifier === '@/lib/managerUiSanitize') {
      return managerUiSanitize;
    }
    return require(specifier);
  };

  const fn = new vm.Script(transpiled, { filename: filePath }).runInThisContext;
  // Execute CJS wrapper in current context
  const wrapper = new Function('require', 'module', 'exports', transpiled);
  wrapper(customRequire, mod, mod.exports);
  void fn;
  return mod.exports.default;
}

function makeTranslator(lang = 'en') {
  const dict = translations[lang] || translations.en;
  return (key) => dict[key] ?? translations.en[key] ?? key;
}

function getMenuDisplayName(m, lang = 'en', fallback = '—') {
  if (!m) return fallback;
  const resolved = getLocalizedSingleString(m.name || m.title || m.displayName, lang);
  return managerUiSanitize.safeManagerText(resolved, fallback, [m._id, m.id]);
}

test('WP-INVENTORY-UNTRACKED-RECIPES: translations define invAlertsHint in EN and AM so raw key never renders', () => {
  const tEn = makeTranslator('en');
  const tAm = makeTranslator('am');

  assert.notEqual(tEn('invAlertsHint'), 'invAlertsHint');
  assert.ok(tEn('invAlertsHint').length > 0);
  assert.notEqual(tAm('invAlertsHint'), 'invAlertsHint');
  assert.ok(tAm('invAlertsHint').length > 0);
});

test('WP-INVENTORY-UNTRACKED-RECIPES: InventoryUI.jsx removes Extra approval sentence and uses sanitized RecipesMenuInventoryList', () => {
  const invSrc = fs.readFileSync(path.join(ROOT, 'app/components/InventoryUI.jsx'), 'utf8');
  const listSrc = fs.readFileSync(path.join(ROOT, 'app/components/RecipesMenuInventoryList.jsx'), 'utf8');

  assert.equal(invSrc.includes(EXTRA_APPROVAL_SENTENCE), false);
  assert.equal(listSrc.includes(EXTRA_APPROVAL_SENTENCE), false);
  assert.ok(invSrc.includes('<RecipesMenuInventoryList'));
  assert.equal(invSrc.includes(': editRecipe.menuItemId'), false);
});

test('WP-INVENTORY-UNTRACKED-RECIPES: UNTRACKED table renders valid names, hides raw ObjectIds & unresolved refs, and preserves internal IDs', () => {
  const RecipesMenuInventoryList = loadRecipesMenuInventoryListComponent();
  const t = makeTranslator('en');

  const untrackedItems = [
    {
      _id: OTHER_ID_1,
      name: { en: 'Spiced Macchiato', am: 'ማኪያቶ' },
      category: { _id: OTHER_ID_2, name: { en: 'Hot Drinks' } },
      price: 95,
    },
    {
      _id: EXAMPLE_ID,
      name: EXAMPLE_ID,
      category: EXAMPLE_ID,
      price: 120,
    },
    {
      _id: OTHER_ID_2,
      name: OTHER_ID_2,
      category: null,
      price: 50,
    },
    {
      _id: '6b0123456789abcdef012345',
      name: undefined,
      category: undefined,
      price: 40,
    },
  ];

  const createdPayloads = [];
  const html = ReactDOMServer.renderToStaticMarkup(
    React.createElement(RecipesMenuInventoryList, {
      recipeClassificationFilter: 'UNTRACKED',
      unknownItems: [],
      unknownCount: 0,
      untrackedItems,
      loadingRecipes: false,
      scopedRecipes: [],
      policyOfMenuId: () => 'UNTRACKED',
      hasRecipeIssue: () => false,
      getMenuDisplayName,
      fmtCost: (v) => `${v} ETB`,
      lang: 'en',
      t,
      onCreateRecipeFor: (item) => createdPayloads.push(String(item._id || item.id)),
      onEditRecipe: () => {},
      onDeactivateRecipe: () => {},
    })
  );

  // None of the three unwanted strings or other raw ObjectIds appear in rendered HTML
  assert.equal(html.includes(EXTRA_APPROVAL_SENTENCE), false);
  assert.equal(html.includes('invAlertsHint'), false);
  assert.equal(html.includes(EXAMPLE_ID), false);
  assert.equal(html.includes(OTHER_ID_1), false);
  assert.equal(html.includes(OTHER_ID_2), false);
  assert.equal(html.includes('6b0123456789abcdef012345'), false);

  // Valid names & categories still render; unresolved references use neutral fallback
  assert.ok(html.includes('Spiced Macchiato'));
  assert.ok(html.includes('Hot Drinks'));
  assert.ok(html.includes(t('invUnavailable') || 'Unavailable'));
  assert.ok(html.includes('General'));

  // Internal IDs remain intact on item objects for action callbacks
  assert.equal(String(untrackedItems[1]._id), EXAMPLE_ID);
  assert.equal(String(untrackedItems[0]._id), OTHER_ID_1);
});

test('WP-INVENTORY-UNTRACKED-RECIPES: Recipes table renders resolved InventoryItem names and never leaks raw ObjectIds on unresolved/null refs', () => {
  const RecipesMenuInventoryList = loadRecipesMenuInventoryListComponent();
  const t = makeTranslator('en');

  const scopedRecipes = [
    {
      _id: OTHER_ID_1,
      menuItemId: OTHER_ID_2,
      menuItem: { _id: OTHER_ID_2, name: { en: 'Jebena Buna' } },
      isActive: true,
      ingredients: [
        {
          inventoryItemId: '6b0123456789abcdef012345',
          inventoryItem: { _id: '6b0123456789abcdef012345', name: 'Ethiopian Yirgacheffe Beans' },
          quantity: 18,
          unit: 'g',
        },
        {
          inventoryItemId: EXAMPLE_ID,
          inventoryItem: null,
          quantity: 1,
          unit: 'pcs',
        },
        {
          inventoryItemId: OTHER_ID_1,
          inventoryItem: undefined,
          quantity: 2,
          unit: 'ml',
        },
      ],
    },
    {
      _id: OTHER_ID_2,
      menuItemId: EXAMPLE_ID,
      menuItem: null,
      isActive: true,
      ingredients: [],
    },
  ];

  const html = ReactDOMServer.renderToStaticMarkup(
    React.createElement(RecipesMenuInventoryList, {
      recipeClassificationFilter: 'ALL',
      unknownItems: [],
      unknownCount: 0,
      untrackedItems: [],
      loadingRecipes: false,
      scopedRecipes,
      policyOfMenuId: (id) => (id === OTHER_ID_2 ? 'TRACKED' : 'UNTRACKED'),
      hasRecipeIssue: () => false,
      getMenuDisplayName,
      fmtCost: (v) => `${v} ETB`,
      lang: 'en',
      t,
      onCreateRecipeFor: () => {},
      onEditRecipe: () => {},
      onDeactivateRecipe: () => {},
    })
  );

  assert.equal(html.includes(EXTRA_APPROVAL_SENTENCE), false);
  assert.equal(html.includes('invAlertsHint'), false);
  assert.equal(html.includes(EXAMPLE_ID), false);
  assert.equal(html.includes(OTHER_ID_1), false);
  assert.equal(html.includes(OTHER_ID_2), false);
  assert.equal(html.includes('6b0123456789abcdef012345'), false);

  assert.ok(html.includes('Jebena Buna'));
  assert.ok(html.includes('Ethiopian Yirgacheffe Beans'));
  assert.ok(html.includes(t('invUnavailable') || 'Unavailable'));
  assert.ok(html.includes('Tracked'));
  assert.ok(html.includes('Untracked'));
});
