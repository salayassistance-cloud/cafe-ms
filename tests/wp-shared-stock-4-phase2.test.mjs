import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  resolveRecipeIngredientSelection,
  isRecipeIngredientCandidate,
  recipeInventoryItemId,
} from "../lib/recipeIngredientCandidates.js";
import {
  validateRecipeStockArea,
  RECIPE_STOCK_AREA_MISMATCH,
} from "../lib/recipeStockArea.js";

const MENU_KITCHEN = { _id: "m_k", name: "Pasta", station: "KITCHEN", categoryType: "FOOD" };
const MENU_BARISTA = { _id: "m_b", name: "Latte", station: "BARISTA", categoryType: "DRINK" };
const MENU_JEBENA = { _id: "m_j", name: "Spiced Tea", station: "HOT_DRINK", categoryType: "HOT_DRINK" };

const ITEMS = [
  { _id: "own_k", name: "Beef", stockGroup: "KITCHEN", stockAccess: "OWN_STATION", unit: "kg" },
  { _id: "own_b", name: "Espresso Beans", stockGroup: "BARISTA", stockAccess: "OWN_STATION", unit: "g" },
  { _id: "own_j", name: "Buna", stockGroup: "JEBENA", stockAccess: "OWN_STATION", unit: "g" },
  { _id: "legacy_k", name: "Legacy Flour", stockGroup: "KITCHEN", unit: "kg" }, // missing stockAccess -> OWN_STATION
  { _id: "shr_k", name: "Milk", stockGroup: "KITCHEN", stockAccess: "SHARED", unit: "ml" },
  { _id: "shr_b", name: "Syrup", stockGroup: "BARISTA", stockAccess: "SHARED", unit: "ml" },
  { _id: "shr_j", name: "Cardamom", stockGroup: "JEBENA", stockAccess: "SHARED", unit: "g" },
  { _id: "bad_extra", name: "Water", stockGroup: "EXTRA", stockAccess: "SHARED", unit: "pcs" },
  { _id: "bad_null", name: "Mystery", stockGroup: null, stockAccess: "SHARED", unit: "pcs" },
  { _id: "bad_unassigned", name: "Unassigned", stockGroup: "UNASSIGNED", stockAccess: "SHARED", unit: "pcs" },
  { _id: "bad_unknown", name: "Unknown", stockGroup: "WAREHOUSE", stockAccess: "OWN_STATION", unit: "pcs" },
];

const INV_MAP = new Map(ITEMS.map((it) => [it._id, it]));

function candidateIds(menuItem, items = ITEMS) {
  return resolveRecipeIngredientSelection({ items, menuItem }).candidates.map(recipeInventoryItemId);
}

test("WP-SHARED-STOCK-4 Phase 2: Recipe Access & Candidate Selector", async (t) => {
  await t.test("1-3. OWN_STATION items are selectable only in their owning station", () => {
    const kIds = candidateIds(MENU_KITCHEN);
    const bIds = candidateIds(MENU_BARISTA);
    const jIds = candidateIds(MENU_JEBENA);

    assert.equal(kIds.includes("own_k"), true);
    assert.equal(bIds.includes("own_k"), false);
    assert.equal(jIds.includes("own_k"), false);

    assert.equal(bIds.includes("own_b"), true);
    assert.equal(kIds.includes("own_b"), false);
    assert.equal(jIds.includes("own_b"), false);

    assert.equal(jIds.includes("own_j"), true);
    assert.equal(kIds.includes("own_j"), false);
    assert.equal(bIds.includes("own_j"), false);
  });

  await t.test("4-6. SHARED items from KITCHEN, BARISTA, and JEBENA are selectable in all three stations", () => {
    for (const menuItem of [MENU_KITCHEN, MENU_BARISTA, MENU_JEBENA]) {
      const ids = candidateIds(menuItem);
      assert.equal(ids.includes("shr_k"), true, `shr_k must be selectable for ${menuItem.station}`);
      assert.equal(ids.includes("shr_b"), true, `shr_b must be selectable for ${menuItem.station}`);
      assert.equal(ids.includes("shr_j"), true, `shr_j must be selectable for ${menuItem.station}`);
    }
  });

  await t.test("7. Missing stockAccess defaults safely to OWN_STATION", () => {
    assert.equal(candidateIds(MENU_KITCHEN).includes("legacy_k"), true);
    assert.equal(candidateIds(MENU_BARISTA).includes("legacy_k"), false);
    assert.equal(candidateIds(MENU_JEBENA).includes("legacy_k"), false);
  });

  await t.test("8. EXTRA, null, undefined, UNASSIGNED, and unknown groups are rejected", () => {
    for (const menuItem of [MENU_KITCHEN, MENU_BARISTA, MENU_JEBENA]) {
      const ids = candidateIds(menuItem);
      assert.equal(ids.includes("bad_extra"), false);
      assert.equal(ids.includes("bad_null"), false);
      assert.equal(ids.includes("bad_unassigned"), false);
      assert.equal(ids.includes("bad_unknown"), false);
    }
    assert.equal(isRecipeIngredientCandidate({ stockGroup: undefined, stockAccess: "SHARED" }, "KITCHEN"), false);
  });

  await t.test("9-10. Server-side validateRecipeStockArea matches candidate filtering and rejects forged cross-station OWN_STATION", () => {
    // SHARED accepted across stations
    for (const menuItem of [MENU_KITCHEN, MENU_BARISTA, MENU_JEBENA]) {
      const ok = validateRecipeStockArea({
        menuItem,
        ingredients: [{ inventoryItemId: "shr_k" }, { inventoryItemId: "shr_b" }, { inventoryItemId: "shr_j" }],
        inventoryById: INV_MAP,
      });
      assert.equal(ok.ok, true);
    }

    // Forged cross-station OWN_STATION rejected
    const forged = validateRecipeStockArea({
      menuItem: MENU_BARISTA,
      ingredients: [{ inventoryItemId: "own_k" }],
      inventoryById: INV_MAP,
    });
    assert.equal(forged.ok, false);
    assert.equal(forged.code, RECIPE_STOCK_AREA_MISMATCH);

    const forgedLegacy = validateRecipeStockArea({
      menuItem: MENU_JEBENA,
      ingredients: [{ inventoryItemId: "legacy_k" }],
      inventoryById: INV_MAP,
    });
    assert.equal(forgedLegacy.ok, false);
    assert.equal(forgedLegacy.code, RECIPE_STOCK_AREA_MISMATCH);
  });

  await t.test("11. SHARED selection retains canonical owner stockGroup and produces no duplicate candidate IDs", () => {
    const duplicatedInput = [...ITEMS, { ...ITEMS[4] }]; // duplicate shr_k
    const selection = resolveRecipeIngredientSelection({
      items: duplicatedInput,
      menuItem: MENU_JEBENA,
    });
    const shrKCandidates = selection.candidates.filter((c) => recipeInventoryItemId(c) === "shr_k");
    assert.equal(shrKCandidates.length, 1);
    assert.equal(shrKCandidates[0].stockGroup, "KITCHEN", "Owner stockGroup remains KITCHEN");
  });

  await t.test("12. recipeWriteService selects stockAccess in all InventoryItem queries and calls validateRecipeStockArea", () => {
    const writeSvc = fs.readFileSync(
      path.join(process.cwd(), "lib", "recipeWriteService.js"),
      "utf8"
    );
    const selectMatches = writeSvc.match(/\.select\([^)]*stockAccess[^)]*\)/g) || [];
    assert.equal(selectMatches.length, 3, "All 3 InventoryItem queries in recipeWriteService select stockAccess");
    assert.ok(writeSvc.includes("validateRecipeStockArea"));
  });
});
