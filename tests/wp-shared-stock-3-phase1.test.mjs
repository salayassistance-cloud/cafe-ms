import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  STOCK_GROUP,
  STOCK_ACCESS,
  STOCK_ACCESS_VALUES,
  normalizeStockAccess,
  isStockAccessEligibleGroup,
  canStationUseInventoryItem,
  stockGroupForStation,
} = await import("../lib/inventoryCategories.js");
const {
  InventoryItemSchema,
  STOCK_ACCESS: MODEL_STOCK_ACCESS,
  STOCK_ACCESS_VALUES: MODEL_STOCK_ACCESS_VALUES,
} = await import("../lib/models/InventoryItem.js");
const {
  validateInventoryItemCreate,
  validateInventoryItemUpdate,
  evaluateInventoryAccessAndGroupChange,
  STOCK_ACCESS_IN_USE_CODE,
  STOCK_ACCESS_INELIGIBLE_CODE,
  STOCK_GROUP_IN_USE_CODE,
} = await import("../lib/inventoryValidation.js");
const { serializeInventoryItem } = await import("../lib/inventoryService.js");

test("WP-SHARED-STOCK-3 Phase 1: Schema & Constants", async (t) => {
  await t.test("InventoryItemSchema defines stockAccess with enum and OWN_STATION default, preserving strict: true", () => {
    const stockAccessPath = InventoryItemSchema.path("stockAccess");
    assert.ok(stockAccessPath, "stockAccess path must exist on InventoryItemSchema");
    assert.equal(stockAccessPath.options.default, "OWN_STATION");
    assert.deepEqual(stockAccessPath.enumValues, ["OWN_STATION", "SHARED"]);
    assert.equal(InventoryItemSchema.options.strict, true);
    assert.deepEqual(MODEL_STOCK_ACCESS, STOCK_ACCESS);
    assert.deepEqual(MODEL_STOCK_ACCESS_VALUES, STOCK_ACCESS_VALUES);
  });

  await t.test("Missing or legacy stockAccess normalizes safely to OWN_STATION at runtime and serializer", () => {
    assert.equal(normalizeStockAccess(undefined), "OWN_STATION");
    assert.equal(normalizeStockAccess(null), "OWN_STATION");
    assert.equal(normalizeStockAccess(""), "OWN_STATION");
    assert.equal(normalizeStockAccess("INVALID_VALUE"), "OWN_STATION");
    assert.equal(normalizeStockAccess("shared"), "SHARED");
    assert.equal(normalizeStockAccess("  SHARED  "), "SHARED");

    const serializedLegacy = serializeInventoryItem({
      _id: "507f1f77bcf86cd799439011",
      name: "Legacy Sugar",
      category: "Dry Goods",
      stockGroup: "KITCHEN",
      unit: "kg",
      currentStock: 5,
      reservedStock: 1,
      minimumStock: 2,
      cost: 10,
      status: "In Stock",
    });
    assert.equal(serializedLegacy.stockAccess, "OWN_STATION");
  });
});

test("WP-SHARED-STOCK-3 Phase 1: Eligibility Helpers", async (t) => {
  await t.test("isStockAccessEligibleGroup allows only KITCHEN, BARISTA, JEBENA", () => {
    assert.equal(isStockAccessEligibleGroup("KITCHEN"), true);
    assert.equal(isStockAccessEligibleGroup("BARISTA"), true);
    assert.equal(isStockAccessEligibleGroup("JEBENA"), true);
    assert.equal(isStockAccessEligibleGroup("kitchen"), true);

    assert.equal(isStockAccessEligibleGroup("EXTRA"), false);
    assert.equal(isStockAccessEligibleGroup(null), false);
    assert.equal(isStockAccessEligibleGroup(undefined), false);
    assert.equal(isStockAccessEligibleGroup("UNASSIGNED"), false);
    assert.equal(isStockAccessEligibleGroup("UNKNOWN"), false);
  });

  await t.test("OWN_STATION allows owner group only and rejects cross-station", () => {
    const kitchenItem = { stockGroup: "KITCHEN" }; // missing stockAccess -> OWN_STATION
    assert.equal(canStationUseInventoryItem(kitchenItem, "KITCHEN"), true);
    assert.equal(canStationUseInventoryItem(kitchenItem, "BARISTA"), false);
    assert.equal(canStationUseInventoryItem(kitchenItem, "JEBENA"), false);

    const explicitOwn = { stockGroup: "BARISTA", stockAccess: "OWN_STATION" };
    assert.equal(canStationUseInventoryItem(explicitOwn, "BARISTA"), true);
    assert.equal(canStationUseInventoryItem(explicitOwn, "KITCHEN"), false);
  });

  await t.test("SHARED allows KITCHEN, BARISTA, and HOT_DRINK/JEBENA", () => {
    const sharedMilk = { stockGroup: "KITCHEN", stockAccess: "SHARED" };
    assert.equal(canStationUseInventoryItem(sharedMilk, stockGroupForStation("KITCHEN")), true);
    assert.equal(canStationUseInventoryItem(sharedMilk, stockGroupForStation("BARISTA")), true);
    assert.equal(canStationUseInventoryItem(sharedMilk, stockGroupForStation("HOT_DRINK")), true);
    assert.equal(canStationUseInventoryItem(sharedMilk, "JEBENA"), true);
  });

  await t.test("Both owner and target groups are validated before equality can return true", () => {
    assert.equal(canStationUseInventoryItem({ stockGroup: "EXTRA", stockAccess: "SHARED" }, "EXTRA"), false);
    assert.equal(canStationUseInventoryItem({ stockGroup: "EXTRA", stockAccess: "OWN_STATION" }, "EXTRA"), false);
    assert.equal(canStationUseInventoryItem({ stockGroup: null, stockAccess: "SHARED" }, null), false);
    assert.equal(canStationUseInventoryItem({ stockGroup: undefined, stockAccess: "OWN_STATION" }, undefined), false);
    assert.equal(canStationUseInventoryItem({ stockGroup: "UNASSIGNED", stockAccess: "SHARED" }, "UNASSIGNED"), false);
    assert.equal(canStationUseInventoryItem({ stockGroup: "UNKNOWN", stockAccess: "OWN_STATION" }, "UNKNOWN"), false);
    assert.equal(canStationUseInventoryItem({ stockGroup: "KITCHEN", stockAccess: "SHARED" }, "EXTRA"), false);
    assert.equal(canStationUseInventoryItem({ stockGroup: "KITCHEN", stockAccess: "SHARED" }, "UNASSIGNED"), false);
  });
});

test("WP-SHARED-STOCK-3 Phase 1: Create & Update Validation", async (t) => {
  await t.test("Create accepts valid OWN_STATION / SHARED for eligible groups and rejects invalid explicit values", () => {
    const okShared = validateInventoryItemCreate({
      name: "Whole Milk",
      category: "Dairy",
      unit: "liter",
      stockGroup: "KITCHEN",
      stockAccess: "shared",
    });
    assert.equal(okShared.ok, true);
    assert.equal(okShared.data.stockAccess, "SHARED");

    const badValue = validateInventoryItemCreate({
      name: "Whole Milk",
      category: "Dairy",
      unit: "liter",
      stockGroup: "KITCHEN",
      stockAccess: "ALL_STATIONS",
    });
    assert.equal(badValue.ok, undefined);
    assert.match(badValue.error, /OWN_STATION, SHARED/);

    const badEmpty = validateInventoryItemCreate({
      name: "Whole Milk",
      category: "Dairy",
      unit: "liter",
      stockGroup: "KITCHEN",
      stockAccess: "",
    });
    assert.equal(badEmpty.ok, undefined);
    assert.match(badEmpty.error, /OWN_STATION, SHARED/);

    const sharedUnassigned = validateInventoryItemCreate({
      name: "Legacy Item",
      category: "Misc",
      unit: "pcs",
      stockAccess: "SHARED",
    });
    assert.equal(sharedUnassigned.ok, undefined);
    assert.equal(sharedUnassigned.code, STOCK_ACCESS_INELIGIBLE_CODE);

    const sharedExtra = validateInventoryItemCreate({
      name: "Extra Water",
      category: "Beverages",
      unit: "pcs",
      stockGroup: "EXTRA",
      stockAccess: "SHARED",
    });
    assert.equal(sharedExtra.ok, undefined);
  });

  await t.test("Update validates explicit stockAccess and rejects SHARED with ineligible stockGroup", () => {
    const okPatch = validateInventoryItemUpdate({ stockAccess: "SHARED" });
    assert.equal(okPatch.ok, true);
    assert.equal(okPatch.data.stockAccess, "SHARED");

    const badPatch = validateInventoryItemUpdate({ stockAccess: "BOGUS" });
    assert.equal(badPatch.ok, undefined);
    assert.match(badPatch.error, /OWN_STATION, SHARED/);

    const badCombo = validateInventoryItemUpdate({ stockGroup: null, stockAccess: "SHARED" });
    assert.equal(badCombo.ok, undefined);
    assert.equal(badCombo.code, STOCK_ACCESS_INELIGIBLE_CODE);
  });
});

test("WP-SHARED-STOCK-3 Phase 1: Downgrade & stockGroup Change Guards", async (t) => {
  await t.test("Safe SHARED stockGroup change (KITCHEN -> BARISTA) preserves eligibility for all 3 stations", () => {
    const res = evaluateInventoryAccessAndGroupChange({
      currentStockGroup: "KITCHEN",
      nextStockGroup: "BARISTA",
      currentStockAccess: "SHARED",
      nextStockAccess: undefined,
      activeRecipes: [
        { menuItem: { name: "Pasta", station: "KITCHEN" } },
        { menuItem: { name: "Latte", station: "BARISTA" } },
        { menuItem: { name: "Spiced Tea", station: "HOT_DRINK" } },
      ],
    });
    assert.equal(res.blocked, false);
    assert.equal(res.changed, true);
  });

  await t.test("SHARED -> OWN_STATION downgrade is blocked with STOCK_ACCESS_IN_USE when non-owner active recipe references item", () => {
    const res = evaluateInventoryAccessAndGroupChange({
      currentStockGroup: "KITCHEN",
      nextStockGroup: undefined,
      currentStockAccess: "SHARED",
      nextStockAccess: "OWN_STATION",
      activeRecipes: [
        { menuItem: { name: "Omelette", station: "KITCHEN" } },
        { menuItem: { name: "Cappuccino", station: "BARISTA" } },
      ],
    });
    assert.equal(res.blocked, true);
    assert.equal(res.code, STOCK_ACCESS_IN_USE_CODE);
    assert.equal(res.station, "BARISTA");
    assert.match(res.error, /Cappuccino/);
  });

  await t.test("SHARED -> OWN_STATION downgrade succeeds when only owner recipes or no recipes reference item", () => {
    const ownerOnly = evaluateInventoryAccessAndGroupChange({
      currentStockGroup: "KITCHEN",
      nextStockGroup: undefined,
      currentStockAccess: "SHARED",
      nextStockAccess: "OWN_STATION",
      activeRecipes: [{ menuItem: { name: "Omelette", station: "KITCHEN" } }],
    });
    assert.equal(ownerOnly.blocked, false);

    const noRecipes = evaluateInventoryAccessAndGroupChange({
      currentStockGroup: "KITCHEN",
      nextStockGroup: undefined,
      currentStockAccess: "SHARED",
      nextStockAccess: "OWN_STATION",
      activeRecipes: [],
    });
    assert.equal(noRecipes.blocked, false);
  });

  await t.test("Setting stockGroup to null on a SHARED item is blocked with STOCK_ACCESS_INELIGIBLE", () => {
    const res = evaluateInventoryAccessAndGroupChange({
      currentStockGroup: "KITCHEN",
      nextStockGroup: null,
      currentStockAccess: "SHARED",
      nextStockAccess: undefined,
      activeRecipes: [],
    });
    assert.equal(res.blocked, true);
    assert.equal(res.code, STOCK_ACCESS_INELIGIBLE_CODE);
  });

  await t.test("Write service and API route preserve MANAGER authorization, CAS, and unitRevision", () => {
    const writeSvc = fs.readFileSync(
      path.join(process.cwd(), "lib", "inventoryItemWriteService.js"),
      "utf8"
    );
    assert.ok(writeSvc.includes("evaluateInventoryAccessAndGroupChange"));
    assert.ok(writeSvc.includes("filter.stockAccess"));
    assert.ok(writeSvc.includes("isStockAccessChanged"));
    assert.ok(writeSvc.includes("$inc: { unitRevision: 1 }"));

    const itemsRoute = fs.readFileSync(
      path.join(process.cwd(), "app", "api", "inventory", "items", "route.js"),
      "utf8"
    );
    assert.ok(itemsRoute.includes('requireAuth(request, ["MANAGER"])'));
    assert.ok(itemsRoute.includes('can(auth.payload.role, "inventory:mutate")'));

    const itemPatchRoute = fs.readFileSync(
      path.join(process.cwd(), "app", "api", "inventory", "items", "[id]", "route.js"),
      "utf8"
    );
    assert.ok(itemPatchRoute.includes('requireAuth(request, ["MANAGER"])'));
    assert.ok(itemPatchRoute.includes('can(auth.payload.role, "inventory:mutate")'));
  });
});
