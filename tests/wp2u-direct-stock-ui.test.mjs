// tests/wp2u-direct-stock-ui.test.mjs — WP-2U DIRECT_ITEM Manager Direct-Stock Workspace & UI tests (DB-free)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRecipeEditPatch,
  resolveDirectStockContext,
  buildDirectStockPayload,
  DIRECT_STOCK_MENU_REQUIRED,
  DIRECT_STOCK_UNIT_REQUIRED,
  DIRECT_STOCK_UNIT_INVALID,
  DIRECT_STOCK_QTY_INVALID,
  DIRECT_STOCK_SHARED_ITEM_REQUIRED,
} from "../lib/recipeEditDraft.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

const MENU_ID = "507f1f77bcf86cd7994390aa";
const INV_ID = "507f1f77bcf86cd7994390b1";

test("WP-2U context resolution: resolves station & stockGroup from MenuItem and detects existing DIRECT_ITEM without fabricating fields", () => {
  const barista = resolveDirectStockContext({
    menuItem: { _id: MENU_ID, station: "BARISTA", targetStation: "BARISTA" },
    recipe: null,
    items: [],
  });
  assert.equal(barista.station, "BARISTA");
  assert.equal(barista.stockGroup, "BARISTA");
  assert.equal(barista.stockAreaLabel, "Barista Stock");
  assert.equal(barista.hasExistingDirectItem, false);
  assert.equal(barista.isUnitLocked, false);

  const jebena = resolveDirectStockContext({
    menuItem: { _id: MENU_ID, categoryType: "HOT_DRINK" },
    recipe: null,
    items: [],
  });
  assert.equal(jebena.station, "HOT_DRINK");
  assert.equal(jebena.stockGroup, "JEBENA");
  assert.equal(jebena.stockAreaLabel, "Jebena Buna Stock");

  const existing = resolveDirectStockContext({
    menuItem: { _id: MENU_ID, station: "KITCHEN" },
    recipe: {
      type: "DIRECT_ITEM",
      ingredients: [{ inventoryItemId: INV_ID, quantity: 1, unit: "pcs", inventoryItem: { _id: INV_ID, name: "Water", unit: "pcs", currentStock: 12 } }],
    },
    items: [{ _id: INV_ID, name: "Water", unit: "pcs", currentStock: 12, reservedStock: 2, minimumStock: 5, cost: 10 }],
  });
  assert.equal(existing.hasExistingDirectItem, true);
  assert.equal(existing.linkedInventoryId, INV_ID);
  assert.equal(existing.linkedInventoryItem.reservedStock, 2);
  assert.equal(existing.isUnitLocked, true);
});

test("WP-2U payload builder: new provisioning sends WP-2T fields without client station/stockGroup; existing DIRECT_ITEM never sends initialStock", () => {
  assert.equal(buildDirectStockPayload({ menuItemId: "", form: { unit: "pcs" } }).code, DIRECT_STOCK_MENU_REQUIRED);
  assert.equal(buildDirectStockPayload({ menuItemId: MENU_ID, form: { unit: "" } }).code, DIRECT_STOCK_UNIT_REQUIRED);
  assert.equal(buildDirectStockPayload({ menuItemId: MENU_ID, form: { unit: "bottle" } }).code, DIRECT_STOCK_UNIT_INVALID);
  assert.equal(buildDirectStockPayload({ menuItemId: MENU_ID, form: { unit: "pcs", quantityPerSale: "0" } }).code, DIRECT_STOCK_QTY_INVALID);

  const fresh = buildDirectStockPayload({
    menuItemId: MENU_ID,
    form: { unit: "pcs", quantityPerSale: "", initialStock: "24", minimumStock: "6", cost: "15.5" },
    existingRecipe: null,
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.isProvisioningNew, true);
  assert.deepEqual(fresh.payload, {
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 1,
    initialStock: 24,
    minimumStock: 6,
    cost: 15.5,
  });
  assert.equal("station" in fresh.payload, false);
  assert.equal("stockGroup" in fresh.payload, false);
  assert.equal("currentStock" in fresh.payload, false);
  assert.equal("reservedStock" in fresh.payload, false);

  const existing = buildDirectStockPayload({
    menuItemId: MENU_ID,
    form: { unit: "pcs", quantityPerSale: "2", initialStock: "999" },
    existingRecipe: { type: "DIRECT_ITEM", version: 4, ingredients: [{ inventoryItemId: INV_ID, quantity: 1, unit: "pcs" }] },
  });
  assert.equal(existing.ok, true);
  assert.equal(existing.isProvisioningNew, false);
  assert.deepEqual(existing.payload, {
    menuItemId: MENU_ID,
    unit: "pcs",
    quantityPerSale: 2,
    version: 4,
  });
  assert.equal("initialStock" in existing.payload, false);
  assert.equal("minimumStock" in existing.payload, false);
  assert.equal("cost" in existing.payload, false);

  const sharedMissing = buildDirectStockPayload({
    menuItemId: MENU_ID,
    form: { unit: "pcs", quantityPerSale: "1", useSharedStock: true, sharedInventoryItemId: "" },
  });
  assert.equal(sharedMissing.ok, false);
  assert.equal(sharedMissing.code, DIRECT_STOCK_SHARED_ITEM_REQUIRED);

  const sharedOk = buildDirectStockPayload({
    menuItemId: MENU_ID,
    form: { unit: "pcs", quantityPerSale: "1", useSharedStock: true, sharedInventoryItemId: INV_ID },
  });
  assert.equal(sharedOk.ok, true);
  assert.equal(sharedOk.isProvisioningNew, false);
  assert.equal(sharedOk.payload.inventoryItemId, INV_ID);
  assert.equal("initialStock" in sharedOk.payload, false);
});

test("WP-2U RECIPE regression: multi-ingredient buildRecipeEditPatch and CAS remain intact", () => {
  const patch = buildRecipeEditPatch({
    current: {
      menuItemId: MENU_ID,
      type: "RECIPE",
      ingredients: [{ inventoryItemId: INV_ID, quantity: 100, unit: "g" }],
      isActive: true,
    },
    form: {
      menuItemId: MENU_ID,
      type: "RECIPE",
      ingredients: [
        { inventoryItemId: INV_ID, quantity: "100", unit: "g" },
        { inventoryItemId: "507f1f77bcf86cd7994390b2", quantity: "50", unit: "ml" },
      ],
      isActive: true,
    },
  });
  assert.equal(patch.ok, true);
  assert.equal(patch.ingredientsChanged, true);
  assert.equal(patch.payload.ingredients.length, 2);
});

test("WP-2U InventoryUI integration: DirectStockPanel replaces ingredient builder in DIRECT_ITEM, uses /api/recipes/direct-stock, and preserves safety guards", () => {
  const uiSrc = read("app/components/InventoryUI.jsx");

  // DirectStockPanel exists and uses current configuration fields & copy
  const recipesListSrc = read("app/components/RecipesMenuInventoryList.jsx");
  assert.match(uiSrc, /function DirectStockPanel\(/);
  assert.match(uiSrc, /Track this menu item directly as a stocked product\. Configure the stock unit and quantity deducted per sale\./);
  assert.match(uiSrc, /Track this MenuItem through ingredients used to prepare it\./);

  // Create & Edit conditionally render DirectStockPanel for DIRECT_ITEM and hide ingredient builder
  assert.match(uiSrc, /recipeForm\.type === 'DIRECT_ITEM' \? \(\s*<DirectStockPanel/);
  assert.match(uiSrc, /editRecipeForm\.type === 'DIRECT_ITEM' \? \(\s*<DirectStockPanel/);

  // Calls WP-2T endpoint with safeFetchJson
  assert.match(uiSrc, /safeFetchJson\('\/api\/recipes\/direct-stock'/);

  // Double-submit guards and accessible error alerts
  assert.match(uiSrc, /if \(recipeBusy\) return;/);
  assert.match(uiSrc, /if \(!editRecipe \|\| editRecipeBusy\) return;/);
  assert.match(uiSrc, /role="alert"/);

  // Backend error mappings
  assert.match(uiSrc, /DIRECT_ITEM_UNIT_MISMATCH/);
  assert.match(uiSrc, /DIRECT_ITEM_EXISTING_RECIPE_CONFLICT/);
  assert.match(uiSrc, /DIRECT_ITEM_REQUIRES_TRACKED_POLICY/);
  assert.match(uiSrc, /RECIPE_STOCK_AREA_MISMATCH/);
  assert.match(uiSrc, /RECIPE_VERSION_CONFLICT/);

  // Preserves WP-2P & WP-1 compatibility
  assert.match(uiSrc, /Direct Item \(1:1 Packaged Stock\)/);
  assert.match(recipesListSrc, /1:1 Direct Item/);
  assert.match(uiSrc, /Return to Menu/);
});
