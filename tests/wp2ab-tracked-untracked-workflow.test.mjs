// tests/wp2ab-tracked-untracked-workflow.test.mjs — WP-2AB TRACKED / UNTRACKED Workflow Tests (DB-free)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  validateOrderLineInventoryPolicy,
  resolveEditClassificationActions,
  INVENTORY_POLICY,
  INVENTORY_POLICY_BLOCK_REASONS,
} = await import("../lib/inventoryPolicy.js");
const { classifyMenuItemInventoryPolicy, MENU_POLICY_ERROR_CODES } = await import(
  "../lib/menuInventoryPolicyService.js"
);
const { prepareInventoryDeduction } = await import("../lib/inventoryDeductionService.js");
const { resolveOrderLineStation } = await import("../lib/menuStation.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

const MENU_ID = "507f1f77bcf86cd7994390aa";
const INV_ID = "507f1f77bcf86cd7994390b1";

test("WP-2AB 1-4: MenuCrudClient hides Save/Create when TRACKED is selected, persists TRACKED before navigating, and does not navigate on failure", () => {
  const src = read("app/manager/menu-crud/MenuCrudClient.jsx");

  // Create mode: delegates label/action to resolveCreateClassificationAction (TRACKED -> Configure Recipe, UNTRACKED -> Save Application)
  assert.match(src, /resolveCreateClassificationAction\(form\.inventoryPolicy\)/);
  assert.match(src, /\{t\('inventoryPolicyConfigureRecipe'\) \|\| 'Configure Recipe'\}/);
  assert.match(src, /inventoryPolicySaveApplication/);

  // Edit classification mode: delegates visibility to resolveEditClassificationActions
  assert.match(src, /resolveEditClassificationActions\(\{\s*savedPolicy,\s*classificationDraft,\s*\}\)/);
  assert.match(src, /showSaveClassification &&/);
  assert.match(src, /handleSaveClassification/);
  assert.match(src, /setMenuItemInventoryPolicy/);
  assert.match(src, /inventoryPolicyRecipeRequiredPrompt/);

  // Create persists MenuItem as TRACKED before navigating; failure stops at setFormError(...)
  assert.match(src, /buildMenuItemFormData\(priceNum, \{ includePolicy: !editingId \}\)/);
  assert.match(src, /if \(includePolicy\) fd\.set\('inventoryPolicy', form\.inventoryPolicy\);/);
  assert.match(src, /res = await createMenuItem\(null, fd\);/);
  assert.match(src, /if \(!res\?\.success\) \{\s*setFormError\(res\?\.error \|\| 'Failed to save menu item'\);/);
  assert.match(src, /runCreateTrackedNavigation\(/);
  assert.match(
    src,
    /router\.push\(`\/manager\/inventory\?tab=recipes&createMenuId=\$\{id\}&returnTo=\$\{encodeURIComponent\('\/manager\/menu-crud'\)\}`\)/
  );
});

test("WP-2AB 5-6: TRACKED without valid active Recipe is unorderable; TRACKED with active Recipe is orderable and deducts stock", async () => {
  const noRecipe = validateOrderLineInventoryPolicy({
    inventoryPolicy: INVENTORY_POLICY.TRACKED,
    recipe: null,
  });
  assert.equal(noRecipe.ok, false);
  assert.equal(noRecipe.code, "ITEM_NOT_ORDERABLE");
  assert.equal(noRecipe.reason, INVENTORY_POLICY_BLOCK_REASONS.TRACKED_RECIPE);

  const inactiveRecipe = validateOrderLineInventoryPolicy({
    inventoryPolicy: INVENTORY_POLICY.TRACKED,
    recipe: { isActive: false, ingredients: [{ inventoryItemId: INV_ID, quantity: 1, unit: "pcs" }] },
  });
  assert.equal(inactiveRecipe.ok, false);
  assert.equal(inactiveRecipe.code, "ITEM_NOT_ORDERABLE");

  const activeRecipe = {
    _id: "507f1f77bcf86cd799439012",
    type: "DIRECT_ITEM",
    isActive: true,
    ingredients: [{ inventoryItemId: INV_ID, quantity: 1, unit: "pcs" }],
  };
  const orderable = validateOrderLineInventoryPolicy({
    inventoryPolicy: INVENTORY_POLICY.TRACKED,
    recipe: activeRecipe,
  });
  assert.equal(orderable.ok, true);
  assert.equal(orderable.policy, "TRACKED");

  const plan = await prepareInventoryDeduction(
    {
      _id: "507f1f77bcf86cd7994390dd",
      items: [{ itemId: MENU_ID, quantity: 2, name: "Water", inventoryPolicySnapshot: "TRACKED" }],
      inventoryRecipeSnapshot: {
        capturedAt: new Date(),
        recipes: [{ menuItemId: MENU_ID, recipeId: activeRecipe._id, ingredients: activeRecipe.ingredients }],
      },
    },
    { connection: { models: {} } }
  );
  assert.equal(plan.unresolved.length, 0);
  assert.equal(plan.ingredients.length, 1);
  assert.equal(plan.ingredients[0].quantity, 2);
});

test("WP-2AB 7: Edit/reclassification retains open-order guard, policyVersion CAS, and audit trail", () => {
  const svc = read("lib/menuInventoryPolicyService.js");
  assert.match(svc, /buildOpenOrderFilter/);
  assert.match(svc, /bumpMenuItemPolicyVersions/);
  assert.match(svc, /createInventoryAudit/);
});

test("WP-2AB 8-9: UNTRACKED skips stock deduction and preserves station routing without touching Direct Item or ExtraItem", async () => {
  const untrackedOrderable = validateOrderLineInventoryPolicy({
    inventoryPolicy: INVENTORY_POLICY.UNTRACKED,
    recipe: null,
  });
  assert.equal(untrackedOrderable.ok, true);
  assert.equal(untrackedOrderable.policy, "UNTRACKED");

  const plan = await prepareInventoryDeduction(
    {
      _id: "507f1f77bcf86cd7994390ee",
      items: [{ itemId: MENU_ID, quantity: 4, name: "Untracked Dish", inventoryPolicySnapshot: "UNTRACKED" }],
    },
    { connection: { models: {} } }
  );
  assert.equal(plan.unresolved.length, 0);
  assert.equal(plan.ingredients.length, 0);

  assert.equal(resolveOrderLineStation({ targetStation: "HOT_DRINK" }), "HOT_DRINK");
  assert.equal(resolveOrderLineStation({ station: "BARISTA" }), "BARISTA");
  assert.equal(resolveOrderLineStation({ categoryType: "FOOD" }), "KITCHEN");
});

test("WP-2AB-F: Edit classification visibility rules & authoritative backend reclassification behavior", async () => {
  // 1. Existing UNTRACKED -> select TRACKED: Configure Recipe only (no competing Save button)
  assert.deepEqual(
    resolveEditClassificationActions({ savedPolicy: "UNTRACKED", classificationDraft: "TRACKED" }),
    { showSaveClassification: false, showConfigureRecipe: true }
  );

  // 2. Existing UNKNOWN / empty -> select TRACKED: Configure Recipe only
  assert.deepEqual(
    resolveEditClassificationActions({ savedPolicy: "UNKNOWN", classificationDraft: "TRACKED" }),
    { showSaveClassification: false, showConfigureRecipe: true }
  );
  assert.deepEqual(
    resolveEditClassificationActions({ savedPolicy: "", classificationDraft: "TRACKED" }),
    { showSaveClassification: false, showConfigureRecipe: true }
  );

  // 3. Existing TRACKED -> TRACKED: redundant Save classification hidden; Configure Recipe visible
  assert.deepEqual(
    resolveEditClassificationActions({ savedPolicy: "TRACKED", classificationDraft: "TRACKED" }),
    { showSaveClassification: false, showConfigureRecipe: true }
  );

  // 4. UNTRACKED Edit/reclassification: Save classification visible, Configure Recipe hidden
  assert.deepEqual(
    resolveEditClassificationActions({ savedPolicy: "TRACKED", classificationDraft: "UNTRACKED" }),
    { showSaveClassification: true, showConfigureRecipe: false }
  );
  assert.deepEqual(
    resolveEditClassificationActions({ savedPolicy: "UNTRACKED", classificationDraft: "UNTRACKED" }),
    { showSaveClassification: true, showConfigureRecipe: false }
  );

  // 5. Backend setMenuItemInventoryPolicy rejects TRACKED when Recipe is missing (no policy mutation, no audit)
  const chain = (doc) => {
    const q = {
      session() { return q; },
      select() { return q; },
      limit() { return q; },
      lean: async () => doc,
    };
    return q;
  };

  let auditCount = 0;
  let versionUpdates = 0;
  const makePolicyConn = (recipes = []) => ({
    models: {
      MenuItem: {
        findOne: () =>
          chain({
            _id: MENU_ID,
            name: { en: "Tea" },
            inventoryPolicy: "UNTRACKED",
            policyVersion: 2,
            station: "HOT_DRINK",
            isDeleted: false,
          }),
        findOneAndUpdate: () => {
          versionUpdates++;
          return chain({ _id: MENU_ID, inventoryPolicy: "TRACKED", policyVersion: 3 });
        },
        find: () => chain([]),
      },
      Order: { find: () => chain([]) },
      Recipe: { find: () => chain(recipes) },
      InventoryItem: {
        find: () => chain([{ _id: INV_ID, name: "Tea Leaves", unit: "g", stockGroup: "JEBENA" }]),
      },
      InventoryAudit: {
        create: async (docs) => {
          auditCount++;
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
  });

  await assert.rejects(
    () =>
      classifyMenuItemInventoryPolicy(makePolicyConn([]), {
        menuItemId: MENU_ID,
        requestedPolicy: "TRACKED",
        actor: { staffId: "507f1f77bcf86cd7994390cc", role: "MANAGER" },
      }),
    (err) => err?.code === MENU_POLICY_ERROR_CODES.TRACKED_RECIPE_MISSING
  );
  assert.equal(versionUpdates, 0);
  assert.equal(auditCount, 0);

  // 6. With valid active Recipe, UNTRACKED -> TRACKED succeeds via CAS + InventoryAudit
  const okRes = await classifyMenuItemInventoryPolicy(
    makePolicyConn([
      {
        _id: "507f1f77bcf86cd799439012",
        menuItemId: MENU_ID,
        isActive: true,
        ingredients: [{ inventoryItemId: INV_ID, quantity: 5, unit: "g" }],
      },
    ]),
    {
      menuItemId: MENU_ID,
      requestedPolicy: "TRACKED",
      actor: { staffId: "507f1f77bcf86cd7994390cc", role: "MANAGER" },
    }
  );
  assert.equal(okRes.changed, true);
  assert.equal(okRes.inventoryPolicy, "TRACKED");
  assert.equal(versionUpdates, 1);
  assert.equal(auditCount, 1);
});
