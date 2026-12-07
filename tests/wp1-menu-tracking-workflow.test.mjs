// tests/wp1-menu-tracking-workflow.test.mjs
//
// Focused regression test suite for WP-1:
// 1. Menu Management inventory tracking selection (exactly two choices: TRACK STOCK vs DO NOT TRACK STOCK).
// 2. Absence of ambiguous placeholder option as a selectable third choice.
// 3. New MenuItem TRACK STOCK guided recipe workflow trigger and parameter building.
// 4. Existing MenuItem TRACK STOCK workflow, valid active Recipe preservation, and recipe-required prompt.
// 5. Backend policy safety, preservation of order-time snapshots, and authoritative enforcement.
// 6. InventoryUI deep-link query parameter parsing for recipe handoff.

import assert from 'node:assert/strict';
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INVENTORY_POLICY,
  INVENTORY_POLICY_VALUES,
  INVENTORY_POLICY_UNKNOWN,
  INVENTORY_POLICY_HISTORICAL_EXTERNAL,
  validateExplicitInventoryPolicy,
  resolveInventoryPolicy,
  resolveSavedMenuItemPolicy,
  isTrackedRecipeUsable,
  validateOrderLineInventoryPolicy,
  resolveEditClassificationActions,
  resolveCreateClassificationAction,
  hasPendingMenuItemEdits,
} from '../lib/inventoryPolicy.js';
import { translations } from '../lib/translations.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(join(root, p), 'utf8');

describe('WP-1: Menu Management Tracking Selection UI', () => {
  const menuCrudSource = src('app/manager/menu-crud/MenuCrudClient.jsx');

  test('MenuCrudClient renders exactly two tracking choices (TRACK STOCK and DO NOT TRACK STOCK)', () => {
    // Both create and edit forms use role="radiogroup" with two choices
    const radioGroups = (menuCrudSource.match(/role="radiogroup"/g) || []).length;
    assert.ok(radioGroups >= 2, 'at least create and edit radiogroups present');

    assert.ok(
      menuCrudSource.includes("inventoryPolicyTrackStock"),
      'uses inventoryPolicyTrackStock translation key'
    );
    assert.ok(
      menuCrudSource.includes("inventoryPolicyUntracked"),
      'uses inventoryPolicyUntracked translation key'
    );
    assert.ok(
      menuCrudSource.includes("TRACK STOCK"),
      'includes TRACK STOCK literal fallback'
    );
    assert.ok(
      menuCrudSource.includes("DO NOT TRACK STOCK"),
      'includes DO NOT TRACK STOCK literal fallback'
    );
  });

  test('MenuCrudClient does not present empty placeholder as a selectable third option', () => {
    assert.equal(
      menuCrudSource.includes('<option value="">{t(\'inventoryPolicySelect\')}</option>'),
      false,
      'old select with placeholder option is completely eliminated'
    );
  });

  test('MenuCrudClient sets form.inventoryPolicy on create and classificationDraft on edit', () => {
    assert.ok(
      menuCrudSource.includes("setForm(f => ({ ...f, inventoryPolicy: 'TRACKED' }))"),
      'sets TRACKED on create'
    );
    assert.ok(
      menuCrudSource.includes("setForm(f => ({ ...f, inventoryPolicy: 'UNTRACKED' }))"),
      'sets UNTRACKED on create'
    );
    assert.ok(
      menuCrudSource.includes("setClassificationDraft('TRACKED')"),
      'sets TRACKED on edit draft'
    );
    assert.ok(
      menuCrudSource.includes("setClassificationDraft('UNTRACKED')"),
      'sets UNTRACKED on edit draft'
    );
  });
});

describe('WP-1: Guided Recipe Setup Workflow Integration', () => {
  const menuCrudSource = src('app/manager/menu-crud/MenuCrudClient.jsx');
  const inventoryUiSource = src('app/components/InventoryUI.jsx');

  test('MenuCrudClient routes to Recipe creator when new item is created with TRACK STOCK', () => {
    assert.ok(
      menuCrudSource.includes("form.inventoryPolicy === 'TRACKED'"),
      'checks if TRACK STOCK was selected on create'
    );
    assert.ok(
      menuCrudSource.includes("/manager/inventory?tab=recipes&createMenuId="),
      'constructs deep-link URL to inventory recipes tab with created itemId'
    );
    assert.ok(
      menuCrudSource.includes("returnTo="),
      'passes returnTo parameter for return workflow'
    );
  });

  test('MenuCrudClient handles missing recipe on edit with recipe configuration prompt and direct link', () => {
    assert.ok(
      menuCrudSource.includes("inventoryPolicyRecipeRequiredPrompt"),
      'prompts manager when TRACKED requires active recipe'
    );
    assert.ok(
      menuCrudSource.includes("inventoryPolicyConfigureRecipe"),
      'renders Configure Recipe button in edit classification view'
    );
    assert.ok(
      menuCrudSource.includes("classificationDraft === 'TRACKED' &&"),
      'strictly gates Configure Recipe button so it only appears when TRACK STOCK is selected'
    );
  });

  test('InventoryUI handles deep-link handoff for tab=recipes and createMenuId', () => {
    assert.ok(
      inventoryUiSource.includes("params.get('tab')"),
      'reads tab parameter'
    );
    assert.ok(
      inventoryUiSource.includes("params.get('createMenuId')"),
      'reads createMenuId parameter'
    );
    assert.ok(
      inventoryUiSource.includes("setShowRecipeAdd(true)"),
      'automatically opens recipe creation form'
    );
    assert.ok(
      inventoryUiSource.includes("setRecipeForm((prev) => ({ ...prev, menuItemId: createMenuId }))"),
      'pre-fills menuItemId with handoff ID'
    );
    assert.ok(
      inventoryUiSource.includes("Return to Menu"),
      'provides return to menu button'
    );
    assert.ok(
      inventoryUiSource.includes("trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\\\')"),
      'hardens returnTo parameter against open redirects, protocol-relative, and backslash paths'
    );
  });

  test('returnTo validation safely accepts valid internal paths and rejects unsafe URLs', () => {
    const isSafeReturn = (raw) => {
      if (raw && typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
          return true;
        }
      }
      return false;
    };

    assert.equal(isSafeReturn('/manager/menu-crud'), true);
    assert.equal(isSafeReturn('/manager/inventory?tab=stock'), true);
    assert.equal(isSafeReturn('//evil.com/phish'), false);
    assert.equal(isSafeReturn('https://evil.com'), false);
    assert.equal(isSafeReturn('javascript:alert(1)'), false);
    assert.equal(isSafeReturn('/\\evil.com'), false);
    assert.equal(isSafeReturn(''), false);
    assert.equal(isSafeReturn(null), false);
  });
});

describe('WP-1: Authoritative Policy Validation & Enforcement', () => {
  test('validateExplicitInventoryPolicy accepts only TRACKED and UNTRACKED', () => {
    assert.deepEqual(validateExplicitInventoryPolicy('TRACKED'), { ok: true, policy: 'TRACKED' });
    assert.deepEqual(validateExplicitInventoryPolicy('UNTRACKED'), { ok: true, policy: 'UNTRACKED' });

    assert.equal(validateExplicitInventoryPolicy('').ok, false);
    assert.equal(validateExplicitInventoryPolicy(null).ok, false);
    assert.equal(validateExplicitInventoryPolicy('UNKNOWN').ok, false);
    assert.equal(validateExplicitInventoryPolicy('EXTERNAL').ok, false);
  });

  test('resolveInventoryPolicy preserves legacy UNKNOWN and historical EXTERNAL without mutating them', () => {
    assert.equal(resolveInventoryPolicy(null), INVENTORY_POLICY_UNKNOWN);
    assert.equal(resolveInventoryPolicy(''), INVENTORY_POLICY_UNKNOWN);
    assert.equal(resolveInventoryPolicy('EXTERNAL'), INVENTORY_POLICY_HISTORICAL_EXTERNAL);
    assert.equal(resolveInventoryPolicy('TRACKED'), INVENTORY_POLICY.TRACKED);
    assert.equal(resolveInventoryPolicy('UNTRACKED'), INVENTORY_POLICY.UNTRACKED);
  });

  test('TRACKED policy cannot become orderable without a valid active recipe', () => {
    const itemWithoutRecipe = { inventoryPolicy: 'TRACKED' };
    const check1 = validateOrderLineInventoryPolicy({ doc: itemWithoutRecipe, recipe: null });
    assert.equal(check1.ok, false);
    assert.equal(check1.reason, 'TRACKED_RECIPE_INVALID');

    const itemWithInactiveRecipe = { inventoryPolicy: 'TRACKED' };
    const check2 = validateOrderLineInventoryPolicy({ doc: itemWithInactiveRecipe, recipe: { isActive: false, ingredients: [{ inventoryItemId: '1', quantity: 1, unit: 'g' }] } });
    assert.equal(check2.ok, false);
    assert.equal(check2.reason, 'TRACKED_RECIPE_INVALID');

    const validOid = '507f1f77bcf86cd799439011';
    const itemWithValidRecipe = { inventoryPolicy: 'TRACKED' };
    const check3 = validateOrderLineInventoryPolicy({
      doc: itemWithValidRecipe,
      recipe: { isActive: true, ingredients: [{ inventoryItemId: validOid, quantity: 1, unit: 'g' }] },
    });
    assert.equal(check3.ok, true);
    assert.equal(check3.policy, 'TRACKED');
  });

  test('UNTRACKED policy is orderable without a recipe', () => {
    const untrackedItem = { inventoryPolicy: 'UNTRACKED' };
    const check = validateOrderLineInventoryPolicy({ doc: untrackedItem, recipe: null });
    assert.equal(check.ok, true);
    assert.equal(check.policy, 'UNTRACKED');
  });
});

describe('WP-MENU-TRACKING-2: Create and Edit Classification Parity', () => {
  const menuCrudSource = src('app/manager/menu-crud/MenuCrudClient.jsx');
  const actionsSource = src('app/manager/menu-crud/actions.js');
  const policyServiceSource = src('lib/menuInventoryPolicyService.js');

  test('TRACKED resolves to Configure Recipe only in both Create and Edit modes', () => {
    assert.deepEqual(resolveCreateClassificationAction('TRACKED'), {
      action: 'CONFIGURE_RECIPE',
      labelKey: 'inventoryPolicyConfigureRecipe',
    });
    for (const savedPolicy of ['TRACKED', 'UNTRACKED', 'UNKNOWN', '']) {
      assert.deepEqual(
        resolveEditClassificationActions({ savedPolicy, classificationDraft: 'TRACKED' }),
        { showSaveClassification: false, showConfigureRecipe: true }
      );
    }
  });

  test('UNTRACKED resolves to Save Application only in both Create and Edit modes', () => {
    assert.deepEqual(resolveCreateClassificationAction('UNTRACKED'), {
      action: 'SAVE_APPLICATION',
      labelKey: 'inventoryPolicySaveApplication',
    });
    for (const savedPolicy of ['TRACKED', 'UNTRACKED', 'UNKNOWN', '']) {
      assert.deepEqual(
        resolveEditClassificationActions({ savedPolicy, classificationDraft: 'UNTRACKED' }),
        { showSaveClassification: true, showConfigureRecipe: false }
      );
    }
    assert.equal(translations.en.inventoryPolicySaveApplication, 'Save Application');
    assert.ok(translations.am.inventoryPolicySaveApplication);
  });

  test('hasPendingMenuItemEdits detects unsaved edits and preserves unchanged state', () => {
    const baseItem = {
      nameEn: 'Injera',
      nameAm: 'እንጀራ',
      nameOm: 'Buddeena',
      descriptionEn: 'Fresh',
      descriptionAm: '',
      descriptionOm: '',
      price: 120,
      category: 'cat1',
      targetStation: 'KITCHEN',
      isSpecial: false,
      isNew: false,
      isAvailable: true,
      isFasting: true,
      isNonFasting: false,
    };
    const matchingForm = {
      nameEn: 'Injera',
      nameAm: 'እንጀራ',
      nameOm: 'Buddeena',
      descriptionEn: 'Fresh',
      descriptionAm: '',
      descriptionOm: '',
      price: '120',
      category: 'cat1',
      isSpecial: false,
      isNew: false,
      isAvailable: true,
      isFasting: true,
      isNonFasting: false,
    };
    assert.equal(hasPendingMenuItemEdits(baseItem, matchingForm, 'KITCHEN', null), false);
    assert.equal(hasPendingMenuItemEdits(baseItem, { ...matchingForm, price: '150' }, 'KITCHEN', null), true);
    assert.equal(hasPendingMenuItemEdits(baseItem, { ...matchingForm, nameEn: 'Doro' }, 'KITCHEN', null), true);
    assert.equal(hasPendingMenuItemEdits(baseItem, matchingForm, 'BARISTA', null), true);
    assert.equal(hasPendingMenuItemEdits(baseItem, matchingForm, 'KITCHEN', { name: 'img.png' }), true);
  });

  test('Create and Edit TRACKED workflows persist before navigating and guard against failures and duplicate clicks', () => {
    // Edit-mode Configure Recipe is a button invoking handleConfigureRecipe, never a bare <Link>
    assert.equal(menuCrudSource.includes('onClick={handleConfigureRecipe}'), true);
    assert.equal(menuCrudSource.includes('<Link\n                          href={`/manager/inventory?tab=recipes'), false);

    // Duplicate click guards
    assert.ok(menuCrudSource.includes('if (isPending || submitInFlight.current) return;'));
    assert.ok(menuCrudSource.includes('if (!editingId || isPending || classificationInFlight.current) return;'));

    // handleSubmit wraps Server Actions in try/catch and surfaces formError without navigating on failure
    const submitStart = menuCrudSource.indexOf('async function handleSubmit');
    const submitEnd = menuCrudSource.indexOf('const handleEditItem');
    const submitBlock = menuCrudSource.slice(submitStart, submitEnd);
    assert.ok(submitBlock.includes('try {'));
    assert.ok(submitBlock.includes('catch (err)'));
    assert.match(submitBlock, /if \(!res\?\.success\) \{\s*setFormError\(res\?\.error \|\| 'Failed to save menu item'\);\s*return;\s*\}/);
    assert.ok(submitBlock.includes('runCreateTrackedNavigation('));

    // handleConfigureRecipe saves pending edits via updateMenuItem, persists TRACKED via beginMenuItemTrackedRecipeSetup, then navigates
    const cfgStart = menuCrudSource.indexOf('async function handleConfigureRecipe');
    const cfgEnd = menuCrudSource.indexOf('async function handleDelete(', cfgStart);
    const cfgBlock = menuCrudSource.slice(cfgStart, cfgEnd);
    assert.ok(cfgBlock.includes('hasPendingMenuItemEdits(editingItem, form, activeTab, imageFile)'));
    const updateIdx = cfgBlock.indexOf('updateMenuItem(null, itemFd)');
    const beginIdx = cfgBlock.indexOf('beginMenuItemTrackedRecipeSetup(null, policyFd)');
    const pushIdx = cfgBlock.indexOf('router.push(`/manager/inventory?tab=recipes&createMenuId=${targetId}');
    assert.ok(updateIdx > 0 && beginIdx > updateIdx && pushIdx > beginIdx);
  });

  test('Backend beginTrackedRecipeSetup and ordinary updateMenuItem preserve auth, transaction, audit, and policy guards', () => {
    assert.ok(actionsSource.includes('export async function beginMenuItemTrackedRecipeSetup'));
    assert.ok(actionsSource.includes('beginTrackedRecipeSetup(conn'));
    assert.ok(actionsSource.includes('Inventory tracking can only be changed through the inventory review workflow.'));
    assert.ok(policyServiceSource.includes('export async function beginTrackedRecipeSetup'));
    assert.ok(policyServiceSource.includes('runPolicyVersionedTransaction'));
    assert.ok(policyServiceSource.includes('buildOpenOrderFilter'));
    assert.ok(policyServiceSource.includes('bumpMenuItemPolicyVersions'));
    assert.ok(policyServiceSource.includes('createInventoryAudit'));
  });
});
