// tests/wp2i-station-recipe-access.test.mjs — WP-2I Recipe + catalog projection
//
// DB-free. Verifies canonical station resolution, operational-only Recipe
// projection (no price/cost/version), honest Recipe coverage classification,
// and station-scoped MenuItem catalog filtering/projection.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import mongoose from "mongoose";

const {
  RECIPE_COVERAGE,
  resolveRecipeStation,
  isRecipeOwnedByStation,
  classifyRecipeCoverage,
  serializeStationRecipe,
  STATION_RECIPE_FIELDS,
  STATION_RECIPE_INGREDIENT_FIELDS,
} = await import("../lib/stationRecipeAccess.js");
const {
  filterMenuItemsForStation,
  serializeStationMenuItem,
  STATION_MENU_ITEM_FIELDS,
} = await import("../lib/stationMenuCatalog.js");

const INV_ID = "a".repeat(24);

function menuItem(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    name: { am: "ቡና", en: "Coffee", om: "Buna" },
    category: new mongoose.Types.ObjectId(),
    categoryType: "HOT_DRINK",
    station: "HOT_DRINK",
    targetStation: "HOT_DRINK",
    isAvailable: true,
    isDeleted: false,
    inventoryPolicy: "TRACKED",
    price: 999,
    description: { am: "secret", en: "secret", om: "secret" },
    ...overrides,
  };
}

function recipe(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    menuItemId: new mongoose.Types.ObjectId(),
    ingredients: [{ inventoryItemId: INV_ID, quantity: 12, unit: "g" }],
    isActive: true,
    __v: 4,
    ...overrides,
  };
}

describe("WP-2I station Recipe station resolution", () => {
  test("targetStation wins, then station, then categoryType fallback", () => {
    assert.equal(
      resolveRecipeStation(menuItem({ targetStation: "BARISTA", station: "KITCHEN" })),
      "BARISTA"
    );
    assert.equal(
      resolveRecipeStation(menuItem({ targetStation: null, station: "BARISTA" })),
      "BARISTA"
    );
    assert.equal(
      resolveRecipeStation(
        menuItem({ targetStation: null, station: null, categoryType: "HOT_DRINK" })
      ),
      "HOT_DRINK"
    );
    assert.equal(
      resolveRecipeStation(
        menuItem({ targetStation: null, station: null, categoryType: "DRINK" })
      ),
      "BARISTA"
    );
    assert.equal(
      resolveRecipeStation(
        menuItem({ targetStation: null, station: null, categoryType: "FOOD" })
      ),
      "KITCHEN"
    );
  });

  test("invalid or missing MenuItem fails closed", () => {
    assert.equal(resolveRecipeStation(null), null);
    assert.equal(resolveRecipeStation({ targetStation: 42, station: null, categoryType: null }), null);
    assert.equal(isRecipeOwnedByStation(null, "KITCHEN"), false);
    assert.equal(isRecipeOwnedByStation(menuItem(), null), false);
  });

  test("ownership compares the authoritative station only", () => {
    assert.equal(isRecipeOwnedByStation(menuItem(), "HOT_DRINK"), true);
    assert.equal(isRecipeOwnedByStation(menuItem(), "KITCHEN"), false);
    assert.equal(isRecipeOwnedByStation(menuItem(), "BARISTA"), false);
    assert.equal(isRecipeOwnedByStation(menuItem(), "EXTRA"), false);
  });
});

describe("WP-2I station Recipe coverage classification", () => {
  test("TRACKED with a usable active Recipe is COVERED", () => {
    assert.deepEqual(classifyRecipeCoverage(menuItem(), recipe()), {
      policy: "TRACKED",
      status: RECIPE_COVERAGE.COVERED,
    });
  });

  test("TRACKED without a Recipe is MISSING_RECIPE", () => {
    assert.equal(
      classifyRecipeCoverage(menuItem(), null).status,
      RECIPE_COVERAGE.MISSING_RECIPE
    );
  });

  test("explicitly inactive Recipe is INACTIVE_RECIPE", () => {
    assert.equal(
      classifyRecipeCoverage(menuItem(), recipe({ isActive: false })).status,
      RECIPE_COVERAGE.INACTIVE_RECIPE
    );
  });

  test("active but unusable Recipe is INVALID_RECIPE (never COVERED)", () => {
    assert.equal(
      classifyRecipeCoverage(menuItem(), recipe({ ingredients: [] })).status,
      RECIPE_COVERAGE.INVALID_RECIPE
    );
    assert.equal(
      classifyRecipeCoverage(
        menuItem(),
        recipe({ ingredients: [{ inventoryItemId: "bad", quantity: 1, unit: "g" }] })
      ).status,
      RECIPE_COVERAGE.INVALID_RECIPE
    );
  });

  test("UNTRACKED never requires a Recipe", () => {
    assert.deepEqual(
      classifyRecipeCoverage(menuItem({ inventoryPolicy: "UNTRACKED" }), null),
      { policy: "UNTRACKED", status: RECIPE_COVERAGE.UNTRACKED }
    );
  });

  test("UNKNOWN and historical EXTERNAL are not inferred", () => {
    for (const inventoryPolicy of [null, undefined, "", "EXTERNAL", "weird"]) {
      assert.deepEqual(
        classifyRecipeCoverage(menuItem({ inventoryPolicy }), recipe()),
        { policy: "UNKNOWN", status: RECIPE_COVERAGE.UNKNOWN_POLICY },
        String(inventoryPolicy)
      );
    }
  });
});

describe("WP-2I station Recipe projection", () => {
  test("emits exactly the approved operational allowlist", () => {
    const out = serializeStationRecipe(recipe(), menuItem(), new Map());
    assert.deepEqual(Object.keys(out).sort(), [...STATION_RECIPE_FIELDS].sort());
    assert.deepEqual(
      Object.keys(out.ingredients[0]).sort(),
      [...STATION_RECIPE_INGREDIENT_FIELDS].sort()
    );
  });

  test("never exposes price, cost, version or description", () => {
    const out = serializeStationRecipe(recipe(), menuItem(), new Map());
    for (const forbidden of ["price", "cost", "version", "__v", "description", "margin"]) {
      assert.equal(forbidden in out, false, `recipe field ${forbidden}`);
      assert.equal(forbidden in (out.menuItem || {}), false, `menu field ${forbidden}`);
    }
  });

  test("localizes the MenuItem name and keeps the canonical station", () => {
    const out = serializeStationRecipe(recipe(), menuItem(), new Map());
    assert.equal(out.menuItem.name, "ቡና");
    assert.equal(out.station, "HOT_DRINK");
    assert.equal(out.menuItem.isAvailable, true);
  });

  test("legacy recipe is active when isActive is absent", () => {
    const legacy = recipe({ isActive: undefined });
    assert.equal(serializeStationRecipe(legacy, menuItem(), new Map()).isActive, true);
  });

  test("inactive recipe is reported inactive", () => {
    assert.equal(
      serializeStationRecipe(recipe({ isActive: false }), menuItem(), new Map()).isActive,
      false
    );
  });

  test("missing inventory reference is reported honestly, not fabricated", () => {
    const out = serializeStationRecipe(recipe(), menuItem(), new Map());
    assert.equal(out.ingredients[0].name, null);
    assert.equal(out.ingredients[0].inventoryItemId, INV_ID);
    assert.equal(out.ingredients[0].quantity, 12);
    assert.equal(out.ingredients[0].unit, "g");
  });

  test("known inventory reference includes only the canonical name", () => {
    const inventoryMap = new Map([
      [INV_ID, { _id: INV_ID, name: "Green Coffee", unit: "g", stockGroup: "JEBENA", cost: 50 }],
    ]);
    const out = serializeStationRecipe(recipe(), menuItem(), inventoryMap);
    assert.deepEqual(out.ingredients[0], {
      inventoryItemId: INV_ID,
      name: "Green Coffee",
      quantity: 12,
      unit: "g",
    });
    assert.equal("cost" in out.ingredients[0], false);
  });
});

describe("WP-2I station MenuItem catalog", () => {
  test("filters by authoritative station and excludes soft-deleted rows", () => {
    const kitchen = menuItem({ targetStation: "KITCHEN", station: "KITCHEN", categoryType: "FOOD" });
    const barista = menuItem({ targetStation: "BARISTA", station: "BARISTA", categoryType: "DRINK" });
    const hot = menuItem({ targetStation: null, station: null, categoryType: "HOT_DRINK" });
    const legacy = menuItem({ targetStation: null, station: null, categoryType: "FOOD" });
    const deleted = menuItem({ isDeleted: true, targetStation: "KITCHEN" });

    const all = [kitchen, barista, hot, legacy, deleted, null];

    assert.deepEqual(
      filterMenuItemsForStation(all, "KITCHEN").map((item) => item._id),
      [kitchen._id, legacy._id]
    );
    assert.deepEqual(
      filterMenuItemsForStation(all, "BARISTA").map((item) => item._id),
      [barista._id]
    );
    assert.deepEqual(
      filterMenuItemsForStation(all, "HOT_DRINK").map((item) => item._id),
      [hot._id]
    );
  });

  test("unknown requested station yields an empty catalog", () => {
    assert.deepEqual(filterMenuItemsForStation([menuItem()], "EXTRA"), []);
    assert.deepEqual(filterMenuItemsForStation([menuItem()], null), []);
  });

  test("catalog projection is operational-only and carries coverage", () => {
    const out = serializeStationMenuItem(menuItem(), recipe());
    assert.deepEqual(Object.keys(out).sort(), [...STATION_MENU_ITEM_FIELDS].sort());
    assert.equal(out.name, "ቡና");
    assert.equal(out.station, "HOT_DRINK");
    assert.equal(out.inventoryPolicy, "TRACKED");
    assert.equal(out.recipeCoverage, RECIPE_COVERAGE.COVERED);
    for (const forbidden of ["price", "description", "imageUrl", "cost", "margin"]) {
      assert.equal(forbidden in out, false, `must not expose ${forbidden}`);
    }
  });

  test("catalog coverage distinguishes every required state", () => {
    const states = {
      covered: serializeStationMenuItem(menuItem(), recipe()).recipeCoverage,
      missing: serializeStationMenuItem(menuItem(), null).recipeCoverage,
      inactive: serializeStationMenuItem(menuItem(), recipe({ isActive: false })).recipeCoverage,
      invalid: serializeStationMenuItem(menuItem(), recipe({ ingredients: [] })).recipeCoverage,
      untracked: serializeStationMenuItem(menuItem({ inventoryPolicy: "UNTRACKED" }), null).recipeCoverage,
      unknown: serializeStationMenuItem(menuItem({ inventoryPolicy: null }), recipe()).recipeCoverage,
    };
    assert.deepEqual(states, {
      covered: RECIPE_COVERAGE.COVERED,
      missing: RECIPE_COVERAGE.MISSING_RECIPE,
      inactive: RECIPE_COVERAGE.INACTIVE_RECIPE,
      invalid: RECIPE_COVERAGE.INVALID_RECIPE,
      untracked: RECIPE_COVERAGE.UNTRACKED,
      unknown: RECIPE_COVERAGE.UNKNOWN_POLICY,
    });
  });
});
