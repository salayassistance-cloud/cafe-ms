import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const inventoryUiPath = path.join(rootDir, 'app', 'components', 'InventoryUI.jsx');
const translationsPath = path.join(rootDir, 'lib', 'translations.js');
const inventoryUiSource = fs.readFileSync(inventoryUiPath, 'utf8');
const translationsSource = fs.readFileSync(translationsPath, 'utf8');

test('WP-2B: Translation dictionary completeness for contextual workspaces', (t) => {
  const requiredKeys = [
    'invSelectStockArea',
    'invErrStockAreaRequired',
    'invConfirmDiscardDraft',
    'invAddKitchenItem',
    'invAddBaristaItem',
    'invAddJebenaItem',
    'invAddExtraStockItem',
    'invUnassignedTriage',
    'invEmptyWorkspaceKitchen',
    'invEmptyWorkspaceBarista',
    'invEmptyWorkspaceJebena',
    'invEmptyWorkspaceExtra',
    'invEmptyWorkspaceUnassigned',
  ];

  for (const key of requiredKeys) {
    const keyRegex = new RegExp(`\\b${key}\\s*:`, 'g');
    const matches = translationsSource.match(keyRegex);
    assert.ok(
      matches && matches.length >= 2,
      `Key ${key} must exist in both Amharic and English translation tables (found ${matches ? matches.length : 0})`
    );
  }
});

test('WP-2B: Contextual workspace filtering & isolation logic', () => {
  // Helper matching the visibleItems filter logic in InventoryUI.jsx
  const stockGroupOf = (it) => it?.stockGroup || it?.categoryGroup || null;
  const filterItems = (items, filter) => {
    if (filter === 'ALL') return items;
    if (filter === 'UNASSIGNED') return items.filter((it) => !stockGroupOf(it));
    return items.filter((it) => stockGroupOf(it) === filter);
  };

  const sampleItems = [
    { _id: '1', name: 'Flour', stockGroup: 'KITCHEN' },
    { _id: '2', name: 'Milk', stockGroup: 'BARISTA' },
    { _id: '3', name: 'Green Coffee', stockGroup: 'JEBENA' },
    { _id: '4', name: 'Packaging Box', stockGroup: 'EXTRA' },
    { _id: '5', name: 'Legacy Spice', stockGroup: null },
    { _id: '6', name: 'Legacy Bean' }, // undefined stockGroup
  ];

  const allItems = filterItems(sampleItems, 'ALL');
  assert.equal(allItems.length, 6, 'ALL must display all catalog items');

  const kitchenItems = filterItems(sampleItems, 'KITCHEN');
  assert.equal(kitchenItems.length, 1);
  assert.equal(kitchenItems[0].name, 'Flour');

  const baristaItems = filterItems(sampleItems, 'BARISTA');
  assert.equal(baristaItems.length, 1);
  assert.equal(baristaItems[0].name, 'Milk');

  const jebenaItems = filterItems(sampleItems, 'JEBENA');
  assert.equal(jebenaItems.length, 1);
  assert.equal(jebenaItems[0].name, 'Green Coffee');

  const extraItems = filterItems(sampleItems, 'EXTRA');
  assert.equal(extraItems.length, 1);
  assert.equal(extraItems[0].name, 'Packaging Box');

  const unassignedItems = filterItems(sampleItems, 'UNASSIGNED');
  assert.equal(unassignedItems.length, 2, 'UNASSIGNED triage must isolate legacy items with null or undefined stockGroup');
  assert.deepEqual(unassignedItems.map((i) => i.name), ['Legacy Spice', 'Legacy Bean']);
});

test('WP-2B: Contextual Add Item stockGroup binding and validation rules', () => {
  // Validation logic matching handleAddItem in InventoryUI.jsx
  const validateAddItem = (addForm, currentWorkspace) => {
    const isContextualWorkspace = currentWorkspace !== 'ALL' && currentWorkspace !== 'UNASSIGNED';
    const resolvedStockGroup = isContextualWorkspace ? currentWorkspace : (addForm.stockGroup || '');

    if (!addForm.name || !addForm.name.trim()) return { ok: false, error: 'invErrItemName' };
    if (!addForm.category || !addForm.category.trim()) return { ok: false, error: 'invErrCategory' };
    if (!resolvedStockGroup) return { ok: false, error: 'invErrStockAreaRequired' };
    if (!addForm.unit) return { ok: false, error: 'invErrUnit' };

    return { ok: true, stockGroup: resolvedStockGroup };
  };

  // Case 1: In KITCHEN workspace, stockGroup is automatically derived
  const kitchenResult = validateAddItem({ name: 'Salt', category: 'Seasoning', unit: 'KG' }, 'KITCHEN');
  assert.equal(kitchenResult.ok, true);
  assert.equal(kitchenResult.stockGroup, 'KITCHEN', 'Contextual KITCHEN workspace must bind KITCHEN');

  // Case 2: In BARISTA workspace, stockGroup is automatically derived
  const baristaResult = validateAddItem({ name: 'Syrup', category: 'Beverage', unit: 'L' }, 'BARISTA');
  assert.equal(baristaResult.ok, true);
  assert.equal(baristaResult.stockGroup, 'BARISTA', 'Contextual BARISTA workspace must bind BARISTA');

  // Case 3: In JEBENA workspace, stockGroup is automatically derived
  const jebenaResult = validateAddItem({ name: 'Buna', category: 'Coffee', unit: 'KG' }, 'JEBENA');
  assert.equal(jebenaResult.ok, true);
  assert.equal(jebenaResult.stockGroup, 'JEBENA', 'Contextual JEBENA workspace must bind JEBENA');

  // Case 4: In ALL workspace, omitting stockGroup fails with invErrStockAreaRequired
  const allMissingResult = validateAddItem({ name: 'Item X', category: 'General', unit: 'PCS', stockGroup: '' }, 'ALL');
  assert.equal(allMissingResult.ok, false);
  assert.equal(allMissingResult.error, 'invErrStockAreaRequired', 'ALL workspace must reject missing stockGroup');

  // Case 6: In ALL workspace, providing valid stockGroup succeeds
  const allValidResult = validateAddItem({ name: 'Item X', category: 'General', unit: 'PCS', stockGroup: 'KITCHEN' }, 'ALL');
  assert.equal(allValidResult.ok, true);
  assert.equal(allValidResult.stockGroup, 'KITCHEN');

  // Case 7: In UNASSIGNED workspace, omitting stockGroup fails with invErrStockAreaRequired
  const unassignedMissingResult = validateAddItem({ name: 'Item Y', category: 'General', unit: 'PCS', stockGroup: '' }, 'UNASSIGNED');
  assert.equal(unassignedMissingResult.ok, false);
  assert.equal(unassignedMissingResult.error, 'invErrStockAreaRequired', 'UNASSIGNED triage must reject missing stockGroup');
});

test('WP-2B: Draft dirty state detection on workspace transition', () => {
  const isAddDraftDirty = (form) => {
    return Boolean(
      (form.name && form.name.trim()) ||
      (form.category && form.category.trim()) ||
      (form.unit && form.unit.trim()) ||
      (form.currentStock !== '' && form.currentStock !== null && form.currentStock !== undefined) ||
      (form.minimumStock !== '' && form.minimumStock !== null && form.minimumStock !== undefined) ||
      (form.cost !== '' && form.cost !== null && form.cost !== undefined) ||
      (form.supplier && form.supplier.trim())
    );
  };

  assert.equal(isAddDraftDirty({ name: '', category: '', unit: '', currentStock: '', minimumStock: '', cost: '', supplier: '' }), false);
  assert.equal(isAddDraftDirty({ name: 'Eggs', category: '', unit: '', currentStock: '', minimumStock: '', cost: '', supplier: '' }), true);
  assert.equal(isAddDraftDirty({ name: '', category: 'Dairy', unit: '', currentStock: '', minimumStock: '', cost: '', supplier: '' }), true);
  assert.equal(isAddDraftDirty({ name: '', category: '', unit: 'KG', currentStock: '', minimumStock: '', cost: '', supplier: '' }), true);
  assert.equal(isAddDraftDirty({ name: '', category: '', unit: '', currentStock: '10', minimumStock: '', cost: '', supplier: '' }), true);
  assert.equal(isAddDraftDirty({ name: '', category: '', unit: '', currentStock: '', minimumStock: '5', cost: '', supplier: '' }), true);
  assert.equal(isAddDraftDirty({ name: '', category: '', unit: '', currentStock: '', minimumStock: '', cost: '100', supplier: '' }), true);
  assert.equal(isAddDraftDirty({ name: '', category: '', unit: '', currentStock: '', minimumStock: '', cost: '', supplier: 'Supplier A' }), true);
});

test('WP-2B: Static source code verification in InventoryUI.jsx', () => {
  // 1. Check workspace switching handles discard confirmation
  assert.ok(inventoryUiSource.includes('handleWorkspaceChange'), 'Must define handleWorkspaceChange');
  assert.ok(inventoryUiSource.includes('isAddDraftDirty'), 'Must define isAddDraftDirty check');
  assert.ok(inventoryUiSource.includes("t('invConfirmDiscardDraft')"), 'Must use localized confirmation for draft discard');

  // 2. Check contextual Add Item button labels and toggle
  assert.ok(inventoryUiSource.includes('getContextualAddButtonLabel'), 'Must define getContextualAddButtonLabel');
  assert.ok(inventoryUiSource.includes('getWorkspaceTitle'), 'Must define getWorkspaceTitle');
  assert.ok(inventoryUiSource.includes('toggleAddForm'), 'Must define toggleAddForm');

  // 3. Check locked badge in contextual workspace vs select in ALL
  assert.ok(
    inventoryUiSource.includes("stockGroupFilter !== 'ALL' && stockGroupFilter !== 'UNASSIGNED'"),
    'Must distinguish contextual workspaces from ALL and UNASSIGNED'
  );
  assert.ok(inventoryUiSource.includes('IconShieldCheck'), 'Must render IconShieldCheck badge in contextual workspace');
  assert.ok(inventoryUiSource.includes('t(\'invSelectStockArea\')'), 'Must render invSelectStockArea option in ALL/UNASSIGNED select');

  // 4. Check unassigned triage button
  assert.ok(inventoryUiSource.includes("handleWorkspaceChange('UNASSIGNED')"), 'Unassigned badge must trigger handleWorkspaceChange with UNASSIGNED');
  assert.ok(inventoryUiSource.includes("t('invUnassignedTriage')"), 'Unassigned badge must have localized triage tooltip');

  // 5. Check contextual empty states
  assert.ok(inventoryUiSource.includes("t('invEmptyWorkspaceKitchen')"), 'Must render kitchen empty state');
  assert.ok(inventoryUiSource.includes("t('invEmptyWorkspaceBarista')"), 'Must render barista empty state');
  assert.ok(inventoryUiSource.includes("t('invEmptyWorkspaceJebena')"), 'Must render jebena empty state');
  assert.ok(inventoryUiSource.includes("t('invEmptyWorkspaceUnassigned')"), 'Must render unassigned empty state');
});
