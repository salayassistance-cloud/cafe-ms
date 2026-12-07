// tests/wp2w-direct-item-polish.test.mjs — WP-2W LOW #1 & LOW #2 Regression Tests (DB-free)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { buildDirectStockPayload, resolveDirectStockContext } = await import(
  "../lib/recipeEditDraft.js"
);
const { serializeRecipe } = await import("../lib/recipeService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

const MENU_ID_ORIG = "507f1f77bcf86cd7994390aa";
const MENU_ID_OTHER = "507f1f77bcf86cd7994390bb";
const RECIPE_ID = "507f1f77bcf86cd799439012";
const INV_ID = "507f1f77bcf86cd7994390cc";

test("WP-2W LOW #1: buildDirectStockPayload enforces persisted DIRECT_ITEM menuItemId against substitution", () => {
  const existingRecipe = {
    _id: RECIPE_ID,
    menuItemId: MENU_ID_ORIG,
    type: "DIRECT_ITEM",
    version: 2,
    ingredients: [{ inventoryItemId: INV_ID, quantity: 1, unit: "pcs" }],
  };

  // Attempted substitution with MENU_ID_OTHER must still emit MENU_ID_ORIG
  const first = buildDirectStockPayload({
    menuItemId: MENU_ID_OTHER,
    form: { unit: "pcs", quantityPerSale: "2" },
    existingRecipe,
  });
  assert.equal(first.ok, true);
  assert.equal(first.payload.menuItemId, MENU_ID_ORIG);
  assert.equal(first.payload.version, 2);

  // Retry after failed request preserves original identity
  const retry = buildDirectStockPayload({
    menuItemId: MENU_ID_OTHER,
    form: { unit: "pcs", quantityPerSale: "3" },
    existingRecipe,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.payload.menuItemId, MENU_ID_ORIG);
  assert.equal(retry.payload.quantityPerSale, 3);
});

test("WP-2W LOW #1: InventoryUI disables Edit menuItemId for DIRECT_ITEM while preserving Create and RECIPE Edit", () => {
  const uiSrc = read("app/components/InventoryUI.jsx");

  // Edit modal disables menuItemId select when persisted type is DIRECT_ITEM
  assert.match(uiSrc, /disabled=\{editRecipe\?\.type === 'DIRECT_ITEM'\}/);
  assert.match(uiSrc, /MenuItem identity is locked for an existing Direct Item\./);

  // handleEditRecipe uses persistedDirectMenuId
  assert.match(uiSrc, /const persistedDirectMenuId = editRecipe\.type === 'DIRECT_ITEM'/);

  // Create modal menuItemId select remains enabled (no disabled prop on recipeForm.menuItemId select)
  assert.match(uiSrc, /<select value=\{recipeForm\.menuItemId\} onChange=\{/);
});

test("WP-2W LOW #2: serializeRecipe projects linked InventoryItem details without fabricating absent fields or exposing internals", () => {
  const doc = {
    _id: RECIPE_ID,
    menuItemId: MENU_ID_ORIG,
    type: "DIRECT_ITEM",
    isActive: true,
    __v: 1,
    ingredients: [{ inventoryItemId: INV_ID, quantity: 1, unit: "pcs" }],
  };
  const menuMap = new Map([
    [MENU_ID_ORIG, { _id: MENU_ID_ORIG, name: { en: "Bottled Water" }, price: 25, isAvailable: true }],
  ]);

  // Case 1: Full fields including true numeric zero
  const fullInvMap = new Map([
    [
      INV_ID,
      {
        _id: INV_ID,
        name: "Bottled Water",
        category: "Barista Stock",
        stockGroup: "BARISTA",
        unit: "pcs",
        currentStock: 10,
        reservedStock: 0,
        minimumStock: 0,
        cost: 0,
        status: "In Stock",
        supplier: "507f1f77bcf86cd7994390dd",
        stores: { MAIN: { onHand: 10, reserved: 0, generation: 0 } },
        unitRevision: 3,
      },
    ],
  ]);
  const serializedFull = serializeRecipe(doc, menuMap, fullInvMap);
  const linkedFull = serializedFull.ingredients[0].inventoryItem;
  assert.equal(linkedFull.stockGroup, "BARISTA");
  assert.equal(linkedFull.currentStock, 10);
  assert.equal(linkedFull.reservedStock, 0);
  assert.equal(linkedFull.availableStock, 10);
  assert.equal(linkedFull.minimumStock, 0);
  assert.equal(linkedFull.cost, 0);
  assert.equal("supplier" in linkedFull, false);
  assert.equal("stores" in linkedFull, false);
  assert.equal("unitRevision" in linkedFull, false);

  // Case 2: Optional fields absent -> must NOT fabricate 0
  const partialInvMap = new Map([
    [INV_ID, { _id: INV_ID, name: "Legacy Item", category: "Barista Stock", unit: "pcs", currentStock: 5, status: "In Stock" }],
  ]);
  const serializedPartial = serializeRecipe(doc, menuMap, partialInvMap);
  const linkedPartial = serializedPartial.ingredients[0].inventoryItem;
  assert.equal("reservedStock" in linkedPartial, false);
  assert.equal("availableStock" in linkedPartial, false);
  assert.equal("minimumStock" in linkedPartial, false);
  assert.equal("cost" in linkedPartial, false);

  // Case 3: Linked item beyond the first 200 items in InventoryUI (`items` does not contain INV_ID)
  const ctx = resolveDirectStockContext({
    menuItem: { _id: MENU_ID_ORIG, station: "BARISTA" },
    recipe: serializedFull,
    items: [], // simulates item outside loaded 200-item page
  });
  assert.equal(ctx.hasExistingDirectItem, true);
  assert.equal(ctx.linkedInventoryItem.currentStock, 10);
  assert.equal(ctx.linkedInventoryItem.reservedStock, 0);
  assert.equal(ctx.linkedInventoryItem.minimumStock, 0);
  assert.equal(ctx.linkedInventoryItem.cost, 0);
});

test("WP-2W LOW #2: /api/recipes GET and PATCH project linked InventoryItem stock details", () => {
  const getRoute = read("app/api/recipes/route.js");
  const patchRoute = read("app/api/recipes/[id]/route.js");
  assert.match(getRoute, /\.select\("name category stockGroup unit currentStock reservedStock minimumStock cost status"\)/);
  assert.match(patchRoute, /\.select\("name category stockGroup unit currentStock reservedStock minimumStock cost status"\)/);
});
