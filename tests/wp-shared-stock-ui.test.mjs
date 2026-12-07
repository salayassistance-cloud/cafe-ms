import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  resolveFormStockAccess,
  buildAddInventoryPayload,
  buildEditFormInitialState,
  buildEditInventoryPayload,
  isSharedStockBadgeVisible,
  formatRecipeIngredientOptionLabel,
} from "../lib/inventorySharedStockUi.js";
import { resolveRecipeIngredientSelection } from "../lib/recipeIngredientCandidates.js";
import { translations } from "../lib/translations.js";

test("WP-SHARED-STOCK-UI-1: Add & Edit State and Payloads", async (t) => {
  await t.test("Add defaults to OWN_STATION and includes SHARED in POST payload when eligible", () => {
    const defaultPayload = buildAddInventoryPayload({
      addForm: {
        name: "Flour",
        category: "Dry",
        stockGroup: "KITCHEN",
        stockAccess: "OWN_STATION",
        unit: "kg",
        currentStock: "10",
        minimumStock: "2",
        cost: "50",
        supplier: "",
      },
      stockGroupFilter: "ALL",
    });
    assert.equal(defaultPayload.stockAccess, "OWN_STATION");

    const sharedPayload = buildAddInventoryPayload({
      addForm: {
        name: "Milk",
        category: "Dairy",
        stockGroup: "",
        stockAccess: "SHARED",
        unit: "l",
        currentStock: "5",
        minimumStock: "1",
        cost: "80",
        supplier: "",
      },
      stockGroupFilter: "KITCHEN",
    });
    assert.equal(sharedPayload.stockGroup, "KITCHEN");
    assert.equal(sharedPayload.stockAccess, "SHARED");
  });

  await t.test("Edit missing legacy stockAccess normalizes to OWN_STATION and includes SHARED in PATCH payload", () => {
    const legacyState = buildEditFormInitialState({
      _id: "item1",
      name: "Legacy Sugar",
      category: "Dry",
      stockGroup: "KITCHEN",
      unit: "kg",
      minimumStock: 2,
      cost: 40,
      status: "In Stock",
    });
    assert.equal(legacyState.stockAccess, "OWN_STATION");

    const patch = buildEditInventoryPayload({
      editForm: {
        ...legacyState,
        stockAccess: "SHARED",
      },
      beforeSupplier: "",
    });
    assert.equal(patch.stockAccess, "SHARED");
  });

  await t.test("Ineligible owner stockGroup cannot retain SHARED", () => {
    assert.equal(resolveFormStockAccess("", "SHARED"), "OWN_STATION");
    assert.equal(resolveFormStockAccess(null, "SHARED"), "OWN_STATION");
    assert.equal(resolveFormStockAccess("EXTRA", "SHARED"), "OWN_STATION");
    assert.equal(resolveFormStockAccess("UNASSIGNED", "SHARED"), "OWN_STATION");

    const addPayload = buildAddInventoryPayload({
      addForm: {
        name: "Extra Item",
        category: "Extra",
        stockGroup: "EXTRA",
        stockAccess: "SHARED",
        unit: "pcs",
        currentStock: "1",
        minimumStock: "0",
        cost: "10",
        supplier: "",
      },
      stockGroupFilter: "ALL",
    });
    assert.equal(addPayload.stockAccess, "OWN_STATION");

    const editPayload = buildEditInventoryPayload({
      editForm: {
        name: "Item",
        category: "Cat",
        stockGroup: "",
        stockAccess: "SHARED",
        unit: "pcs",
        minimumStock: "0",
        cost: "10",
        supplier: "",
      },
    });
    assert.equal(editPayload.stockGroup, null);
    assert.equal(editPayload.stockAccess, "OWN_STATION");
  });

  await t.test("InventoryUI Add/Edit handlers only set success after server confirmation and surface 409 errors", () => {
    const uiSrc = fs.readFileSync(
      path.join(process.cwd(), "app", "components", "InventoryUI.jsx"),
      "utf8"
    );
    assert.ok(uiSrc.includes("buildAddInventoryPayload"));
    assert.ok(uiSrc.includes("buildEditFormInitialState"));
    assert.ok(uiSrc.includes("buildEditInventoryPayload"));

    const addBlock = uiSrc.slice(
      uiSrc.indexOf("const handleAddItem"),
      uiSrc.indexOf("const openEdit")
    );
    assert.ok(addBlock.indexOf("setSuccessMsg") > addBlock.indexOf("await safeFetchJson"));
    assert.ok(addBlock.includes("setAddError(err?.message || t('invErrAddItem'))"));

    const editBlock = uiSrc.slice(
      uiSrc.indexOf("const handleEditItem"),
      uiSrc.indexOf("const openEnableStoresModal")
    );
    assert.ok(editBlock.indexOf("setSuccessMsg") > editBlock.indexOf("await safeFetchJson"));
    assert.ok(editBlock.includes("setEditError(err?.message || t('invErrUpdateItem'))"));
  });
});

test("WP-SHARED-STOCK-UI-1: Stock List Badge & Recipe Owner Labels", async (t) => {
  await t.test("SHARED badge renders only for eligible SHARED items, never OWN_STATION or legacy", () => {
    assert.equal(isSharedStockBadgeVisible({ stockGroup: "KITCHEN", stockAccess: "SHARED" }), true);
    assert.equal(isSharedStockBadgeVisible({ stockGroup: "BARISTA", stockAccess: "SHARED" }), true);
    assert.equal(isSharedStockBadgeVisible({ stockGroup: "JEBENA", stockAccess: "SHARED" }), true);
    assert.equal(isSharedStockBadgeVisible({ stockGroup: "KITCHEN", stockAccess: "OWN_STATION" }), false);
    assert.equal(isSharedStockBadgeVisible({ stockGroup: "KITCHEN" }), false);
    assert.equal(isSharedStockBadgeVisible({ stockGroup: "EXTRA", stockAccess: "SHARED" }), false);
  });

  await t.test("Recipe selector appends canonical owner stockGroup for cross-station SHARED items and omits it for own-station", () => {
    const milk = { _id: "m1", name: "Milk", unit: "ml", stockGroup: "KITCHEN", stockAccess: "SHARED" };
    const beans = { _id: "b1", name: "Beans", unit: "g", stockGroup: "BARISTA", stockAccess: "OWN_STATION" };
    const extra = { _id: "e1", name: "Water", unit: "pcs", stockGroup: "EXTRA", stockAccess: "SHARED" };

    // In BARISTA Recipe: Milk (owned by KITCHEN) shows owner stockGroup; Beans does not repeat owner label
    assert.equal(
      formatRecipeIngredientOptionLabel(milk, "BARISTA"),
      "Milk (ml) — Shared · Kitchen Stock"
    );
    assert.equal(formatRecipeIngredientOptionLabel(beans, "BARISTA"), "Beans (g)");
    // In KITCHEN Recipe: Milk is owned by KITCHEN so no redundant label
    assert.equal(formatRecipeIngredientOptionLabel(milk, "KITCHEN"), "Milk (ml)");

    // Candidate resolution preserves canonical ID/unit and excludes EXTRA
    const selection = resolveRecipeIngredientSelection({
      items: [milk, beans, extra],
      menuItem: { _id: "menu1", station: "BARISTA", categoryType: "DRINK" },
    });
    assert.deepEqual(
      selection.candidates.map((c) => c._id),
      ["m1", "b1"]
    );
  });
});

test("WP-SHARED-STOCK-UI-1: English & Amharic Translation Parity", () => {
  const requiredKeys = [
    "invStockAccess",
    "invStockAccessOwn",
    "invStockAccessShared",
    "invStockAccessOwnHint",
    "invStockAccessSharedHint",
    "invStockAccessIneligibleHint",
    "invStockAccessSharedBadge",
    "invStockAccessOwnerLabel",
    "invStockAccessConflictHint",
  ];
  const uiSrc = fs.readFileSync(
    path.join(process.cwd(), "app", "components", "InventoryUI.jsx"),
    "utf8"
  );
  for (const key of requiredKeys) {
    assert.ok(translations.en[key], `Missing English key: ${key}`);
    assert.ok(translations.am[key], `Missing Amharic key: ${key}`);
    assert.ok(uiSrc.includes(`t('${key}')`), `InventoryUI must reference translation key: ${key}`);
  }
});
