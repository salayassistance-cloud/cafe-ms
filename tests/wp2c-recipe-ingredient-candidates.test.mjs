// WP-2C — Recipe ingredient candidate filtering & integrity (DB-free).
//
// Production filter: lib/recipeIngredientCandidates.js
// Canonical helpers: lib/menuStation.js + lib/inventoryCategories.js
// Backend authority: lib/recipeStockArea.js + lib/recipeWriteService.js
// Edit payload preservation: lib/recipeEditDraft.js
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  isRecipeIngredientCandidate,
  recipeInventoryItemId,
  recipeStationStockGroup,
  resolveRecipeIngredientSelection,
} from "../lib/recipeIngredientCandidates.js";
import { stockGroupForStation, STOCK_GROUP } from "../lib/inventoryCategories.js";
import { resolveMenuItemStation } from "../lib/menuStation.js";
import { validateRecipeStockArea } from "../lib/recipeStockArea.js";
import { buildRecipeEditPatch } from "../lib/recipeEditDraft.js";
import { translations, translate } from "../lib/translations.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p) => readFileSync(join(root, p), "utf8");

const KITCHEN_ITEM = { _id: "inv_k", name: "Rice", unit: "g", stockGroup: STOCK_GROUP.KITCHEN };
const BARISTA_ITEM = { _id: "inv_b", name: "Milk", unit: "ml", stockGroup: STOCK_GROUP.BARISTA };
const JEBENA_ITEM = { _id: "inv_j", name: "Coffee Beans", unit: "g", stockGroup: STOCK_GROUP.JEBENA };
const EXTRA_ITEM = { _id: "inv_e", name: "Extra Injera", unit: "pcs", stockGroup: STOCK_GROUP.EXTRA };
const UNASSIGNED_ITEM = { _id: "inv_u", name: "Legacy Spice", unit: "g", stockGroup: null };
const UNDEFINED_GROUP_ITEM = { _id: "inv_ud", name: "Legacy Bean", unit: "g" };
const UNKNOWN_GROUP_ITEM = { _id: "inv_x", name: "Unknown Group", unit: "g", stockGroup: "PANTRY" };
const LOWER_GROUP_ITEM = { _id: "inv_l", name: "Lowercase Kitchen", unit: "g", stockGroup: "kitchen" };

const INVENTORY = [
  KITCHEN_ITEM,
  BARISTA_ITEM,
  JEBENA_ITEM,
  EXTRA_ITEM,
  UNASSIGNED_ITEM,
  UNDEFINED_GROUP_ITEM,
  UNKNOWN_GROUP_ITEM,
  LOWER_GROUP_ITEM,
];

const inventoryById = new Map(INVENTORY.map((item) => [String(item._id), item]));
const candidateIds = (items, menuItem) =>
  resolveRecipeIngredientSelection({ items, menuItem }).candidates.map(recipeInventoryItemId);

const KITCHEN_MENU = {
  _id: "menu_k",
  name: { en: "Kitchen Menu" },
  targetStation: "KITCHEN",
  station: "KITCHEN",
  categoryType: "FOOD",
};
const BARISTA_MENU = {
  _id: "menu_b",
  name: { en: "Barista Menu" },
  station: "BARISTA",
  categoryType: "DRINK",
};
const JEBENA_MENU = {
  _id: "menu_j",
  name: { en: "Jebena Menu" },
  categoryType: "HOT_DRINK",
};

const NEW_KEYS = [
  "invRecipeSelectMenuItemHint",
  "invRecipeNoEligibleItems",
  "invRecipeLegacyIngredientOption",
  "invRecipeLegacyIngredientWarning",
];

describe("WP-2C — station-specific candidate filtering", () => {
  test("KITCHEN Recipes only offer KITCHEN inventory", () => {
    assert.deepEqual(candidateIds(INVENTORY, KITCHEN_MENU), ["inv_k", "inv_l"]);
  });

  test("BARISTA Recipes only offer BARISTA inventory", () => {
    assert.deepEqual(candidateIds(INVENTORY, BARISTA_MENU), ["inv_b"]);
  });

  test("HOT_DRINK/JEBENA Recipes only offer JEBENA inventory", () => {
    assert.deepEqual(candidateIds(INVENTORY, JEBENA_MENU), ["inv_j"]);
  });

  test("station priority and category fallbacks stay canonical", () => {
    const explicitWins = { targetStation: "BARISTA", station: "KITCHEN", categoryType: "FOOD" };
    assert.equal(recipeStationStockGroup(explicitWins).station, "BARISTA");
    assert.equal(candidateIds(INVENTORY, explicitWins).includes("inv_b"), true);
    assert.equal(candidateIds(INVENTORY, explicitWins).includes("inv_k"), false);

    assert.equal(candidateIds(INVENTORY, { categoryType: "DRINK" }).includes("inv_b"), true);
    assert.equal(candidateIds(INVENTORY, { categoryType: "HOT_DRINK" }).includes("inv_j"), true);
    assert.equal(candidateIds(INVENTORY, { categoryType: "FOOD" }).includes("inv_k"), true);
  });

  test("no selected menu item yields no candidates instead of an unfiltered list", () => {
    assert.deepEqual(candidateIds(INVENTORY, null), []);
    assert.deepEqual(candidateIds(INVENTORY, undefined), []);
  });
});

describe("WP-2C — canonical mapping reuse", () => {
  test("the helper output matches resolveMenuItemStation + stockGroupForStation", () => {
    for (const menuItem of [KITCHEN_MENU, BARISTA_MENU, JEBENA_MENU]) {
      const expected = stockGroupForStation(resolveMenuItemStation(menuItem));
      assert.equal(recipeStationStockGroup(menuItem).stockGroup, expected);
    }
  });

  test("the helper imports the canonical modules and defines no parallel mapping", () => {
    const helper = src("lib/recipeIngredientCandidates.js");
    assert.ok(helper.includes('from "./menuStation.js"'));
    assert.ok(helper.includes('from "./inventoryCategories.js"'));
    assert.ok(helper.includes("resolveMenuItemStation"));
    assert.ok(helper.includes("stockGroupForStation"));
    assert.equal(helper.includes("STATION_STOCK_GROUP"), false);
    assert.equal(helper.includes('KITCHEN: "KITCHEN"'), false);
    assert.equal(helper.includes("HOT_DRINK: STOCK_GROUP.JEBENA"), false);
  });
});

describe("WP-2C — EXTRA and unassigned stock exclusion", () => {
  test("EXTRA, null, undefined and unknown stock groups are never candidates", () => {
    for (const menuItem of [KITCHEN_MENU, BARISTA_MENU, JEBENA_MENU]) {
      const ids = candidateIds(INVENTORY, menuItem);
      assert.equal(ids.includes("inv_e"), false, "EXTRA must never be offered");
      assert.equal(ids.includes("inv_u"), false, "null stockGroup must never be offered");
      assert.equal(ids.includes("inv_ud"), false, "undefined stockGroup must never be offered");
      assert.equal(ids.includes("inv_x"), false, "unknown stockGroup must never be offered");
    }
  });

  test("compatibility is exact after normalization (case/space tolerant stockGroup)", () => {
    assert.equal(isRecipeIngredientCandidate(KITCHEN_ITEM, STOCK_GROUP.KITCHEN), true);
    assert.equal(isRecipeIngredientCandidate(LOWER_GROUP_ITEM, STOCK_GROUP.KITCHEN), true);
    assert.equal(isRecipeIngredientCandidate(EXTRA_ITEM, STOCK_GROUP.EXTRA), false);
    assert.equal(isRecipeIngredientCandidate(UNASSIGNED_ITEM, STOCK_GROUP.KITCHEN), false);
    assert.equal(isRecipeIngredientCandidate(KITCHEN_ITEM, null), false);
  });
});

describe("WP-2C — legacy/incompatible Recipe ingredients are preserved", () => {
  test("an incompatible selected id stays visible as a legacy selection", () => {
    const selection = resolveRecipeIngredientSelection({
      items: INVENTORY,
      menuItem: KITCHEN_MENU,
      selectedId: "inv_e",
    });
    assert.equal(selection.isSelectedLegacy, true);
    assert.equal(selection.isSelectedCompatible, false);
    assert.equal(selection.selectedItem?.name, "Extra Injera");
    assert.equal(selection.selectedId, "inv_e");
    assert.equal(selection.candidates.some((it) => recipeInventoryItemId(it) === "inv_e"), false);
  });

  test("a selected id missing from the inventory page is still preserved", () => {
    const selection = resolveRecipeIngredientSelection({
      items: INVENTORY,
      menuItem: KITCHEN_MENU,
      selectedId: "deleted_inventory_item",
    });
    assert.equal(selection.isSelectedLegacy, true);
    assert.equal(selection.selectedItem, null);
    assert.equal(selection.selectedId, "deleted_inventory_item");
  });

  test("a compatible selected id is not marked legacy", () => {
    const selection = resolveRecipeIngredientSelection({
      items: INVENTORY,
      menuItem: KITCHEN_MENU,
      selectedId: "inv_k",
    });
    assert.equal(selection.isSelectedLegacy, false);
    assert.equal(selection.isSelectedCompatible, true);
    assert.equal(selection.selectedItem?.name, "Rice");
  });

  test("an unrelated edit sends no ingredients and cannot delete a legacy row", () => {
    const legacyRecipe = {
      _id: "recipe_legacy",
      menuItemId: KITCHEN_MENU._id,
      isActive: true,
      ingredients: [
        { inventoryItemId: "inv_e", quantity: 2, unit: "pcs" },
        { inventoryItemId: "inv_k", quantity: 10, unit: "g" },
      ],
    };
    const built = buildRecipeEditPatch({
      current: legacyRecipe,
      form: {
        menuItemId: KITCHEN_MENU._id,
        isActive: false,
        ingredients: legacyRecipe.ingredients.map((row) => ({ ...row, quantity: String(row.quantity) })),
      },
    });
    assert.equal(built.ok, true);
    assert.equal(built.ingredientsChanged, false);
    assert.equal("ingredients" in built.payload, false);
  });

  test("changing only the menu never rewrites or drops legacy rows", () => {
    const legacyRecipe = {
      _id: "recipe_legacy",
      menuItemId: KITCHEN_MENU._id,
      isActive: true,
      ingredients: [
        { inventoryItemId: "inv_e", quantity: 2, unit: "pcs" },
        { inventoryItemId: "inv_k", quantity: 10, unit: "g" },
      ],
    };
    const built = buildRecipeEditPatch({
      current: legacyRecipe,
      form: {
        menuItemId: BARISTA_MENU._id,
        isActive: true,
        ingredients: legacyRecipe.ingredients.map((row) => ({ ...row, quantity: String(row.quantity) })),
      },
    });
    assert.equal(built.ok, true);
    assert.equal(built.ingredientsChanged, false);
    assert.equal(built.payload.menuItemId, BARISTA_MENU._id);
    assert.equal("ingredients" in built.payload, false);
  });

  test("changing quantities or adding a row keeps every existing line unchanged", () => {
    const legacyRecipe = {
      _id: "recipe_legacy",
      menuItemId: KITCHEN_MENU._id,
      isActive: true,
      ingredients: [
        { inventoryItemId: "inv_e", quantity: 2, unit: "pcs" },
        { inventoryItemId: "inv_k", quantity: 10, unit: "g" },
      ],
    };
    const built = buildRecipeEditPatch({
      current: legacyRecipe,
      form: {
        menuItemId: KITCHEN_MENU._id,
        isActive: true,
        ingredients: [
          { inventoryItemId: "inv_e", quantity: "2", unit: "pcs" },
          { inventoryItemId: "inv_k", quantity: "12.5", unit: "g" },
          { inventoryItemId: "inv_l", quantity: "1", unit: "g" },
        ],
      },
    });
    assert.equal(built.ok, true);
    assert.deepEqual(built.payload.ingredients, [
      { inventoryItemId: "inv_e", quantity: 2, unit: "pcs" },
      { inventoryItemId: "inv_k", quantity: 12.5, unit: "g" },
      { inventoryItemId: "inv_l", quantity: 1, unit: "g" },
    ]);
  });

  test("filtering never mutates inventory records or the caller's list", () => {
    const items = Object.freeze(INVENTORY.map((item) => Object.freeze({ ...item })));
    const before = JSON.stringify(items);
    const selection = resolveRecipeIngredientSelection({
      items,
      menuItem: KITCHEN_MENU,
      selectedId: "inv_e",
    });
    assert.equal(JSON.stringify(items), before);
    assert.equal(items.length, INVENTORY.length);
    assert.notEqual(selection.candidates, items);
    assert.equal(selection.candidates.every((it) => it.stockGroup !== STOCK_GROUP.EXTRA), true);
  });
});

describe("WP-2C — UI filtering matches backend validation", () => {
  const ingredient = (item) => ({
    inventoryItemId: String(item._id),
    quantity: 1,
    unit: "g",
  });

  test("the backend accepts every UI candidate and rejects every excluded item", () => {
    for (const menuItem of [KITCHEN_MENU, BARISTA_MENU, JEBENA_MENU]) {
      const candidates = resolveRecipeIngredientSelection({ items: INVENTORY, menuItem }).candidates;
      const candidateIdSet = new Set(candidates.map(recipeInventoryItemId));

      for (const item of INVENTORY) {
        const result = validateRecipeStockArea({
          menuItem,
          ingredients: [ingredient(item)],
          inventoryById,
        });
        if (candidateIdSet.has(recipeInventoryItemId(item))) {
          assert.equal(result.ok, true, `${item._id} should be accepted by the backend`);
        } else {
          assert.equal(result.ok, false, `${item._id} should be rejected by the backend`);
        }
      }
    }
  });

  test("recipeWriteService still owns stock-area validation (UI filtering is not authoritative)", () => {
    const service = src("lib/recipeWriteService.js");
    assert.ok(service.includes("validateRecipeStockArea"));
    assert.ok(service.includes("requiresStockAreaRevalidation"));
    assert.ok(service.includes("if (!stockArea.ok)"));
    assert.ok(service.includes("RecipeWriteError(stockArea.error, 400, stockArea.code)"));
  });

  test("InventoryUI still routes Recipe edits through the no-drop payload builder", () => {
    const ui = src("app/components/InventoryUI.jsx");
    assert.ok(ui.includes("buildRecipeEditPatch"));
    assert.ok(ui.includes("recipeEditErrorMessage(built, t)"));
    assert.ok(ui.includes("const payload = built.payload"));
  });
});

describe("WP-2C — Add/Edit UI wiring and source integrity", () => {
  const ui = src("app/components/InventoryUI.jsx");
  const addBlock = ui.slice(
    ui.indexOf("{showRecipeAdd && ("),
    ui.indexOf("{recipeClassificationFilter === 'UNKNOWN'")
  );
  const editBlock = ui.slice(
    ui.indexOf("{/* Edit Recipe Modal */}"),
    ui.indexOf(") : activeTab === 'reports'")
  );

  test("both Add and Edit use the shared candidate picker", () => {
    assert.ok(ui.includes("resolveRecipeIngredientSelection"));
    assert.ok(addBlock.includes("<RecipeIngredientItemSelect"));
    assert.ok(addBlock.includes("menuItem={recipeMenuOf(recipeForm.menuItemId)}"));
    assert.ok(editBlock.includes("<RecipeIngredientItemSelect"));
    assert.ok(editBlock.includes("menuItem={recipeMenuOf(editRecipeForm.menuItemId)}"));
  });

  test("neither Recipe form can fall back to an unfiltered inventory list", () => {
    assert.equal(addBlock.includes("{items.map("), false);
    assert.equal(editBlock.includes("{items.map("), false);
    assert.equal(addBlock.includes("<option key={it._id || it.id}"), false);
    assert.equal(editBlock.includes("<option key={it._id || it.id}"), false);
  });

  test("the edit draft keeps a saved ingredient label and the selected value", () => {
    assert.ok(ui.includes("inventoryItemName: ing.inventoryItem?.name || ''"));
    assert.ok(ui.includes("fallbackLabel={row.inventoryItemName || ''}"));
    assert.ok(ui.includes("value={row.inventoryItemId}"));
    assert.ok(ui.includes("selection.isSelectedLegacy"));
  });
});

describe("WP-2C — Amharic and English translation completeness", () => {
  test("every new UI key exists in both dictionaries and is actually translated", () => {
    for (const key of NEW_KEYS) {
      assert.ok(translations.am[key], `${key} missing in Amharic`);
      assert.ok(translations.en[key], `${key} missing in English`);
      assert.notEqual(translations.am[key], translations.en[key], `${key} is not translated in Amharic`);
      assert.equal(translate("am", key), translations.am[key]);
      assert.equal(translate("en", key), translations.en[key]);
    }
  });

  test("the UI references every new translation key", () => {
    const ui = src("app/components/InventoryUI.jsx");
    for (const key of NEW_KEYS) {
      assert.ok(ui.includes(`t('${key}')`), `${key} is not wired into InventoryUI`);
    }
  });
});
