import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  eligibleExtraStockCandidates,
  availableExtraDesignationCandidates,
  resolveExtraWaiterDisplayUnit,
  buildEditExtraFormDraft,
  validateExtraDesignationDraft,
  buildExtraDesignationPayload,
  formatExtraApiError,
} from "../lib/managerInventoryContext.js";

const ROOT = process.cwd();
const inventoryUi = fs.readFileSync(
  path.join(ROOT, "app", "components", "InventoryUI.jsx"),
  "utf8",
);

test("1-3. Candidate list includes active KITCHEN, BARISTA, JEBENA (recipe-backed & DIRECT_ITEM) and excludes EXTRA/unassigned/inactive/deleted", () => {
  const items = [
    { _id: "k1", name: "Cheese", stockGroup: "KITCHEN", unit: "kg" },
    { _id: "b1", name: "Milk", stockGroup: "BARISTA", unit: "L" },
    { _id: "j1", name: "Ginger", stockGroup: "JEBENA", unit: "pcs", isDirectItem: true },
    { _id: "e1", name: "Old Extra", stockGroup: "EXTRA", unit: "pcs" },
    { _id: "u1", name: "Unassigned", stockGroup: "UNASSIGNED", unit: "pcs" },
    { _id: "d1", name: "Deleted", stockGroup: "KITCHEN", unit: "g", isDeleted: true },
    { _id: "i1", name: "Inactive", stockGroup: "BARISTA", unit: "ml", isActive: false },
  ];

  const eligible = eligibleExtraStockCandidates(items);
  assert.deepEqual(
    eligible.map((it) => it._id),
    ["b1", "j1", "k1"],
  );
  assert.equal(resolveExtraWaiterDisplayUnit("kg"), "g");
  assert.equal(resolveExtraWaiterDisplayUnit("L"), "ml");
  assert.equal(resolveExtraWaiterDisplayUnit("pcs"), "pcs");
});

test("4-5. Designation validation & payload emit P1 contract without sellingPrice, stockQuantity, or menuItemIds", () => {
  assert.ok(validateExtraDesignationDraft({ inventoryItemId: "" }));
  assert.equal(validateExtraDesignationDraft({ inventoryItemId: "inv-1" }), "");

  const createPayload = buildExtraDesignationPayload({ inventoryItemId: "inv-1", isAvailable: true });
  assert.deepEqual(createPayload, { inventoryItemId: "inv-1", isAvailable: true });
  assert.equal("sellingPrice" in createPayload, false);
  assert.equal("stockQuantity" in createPayload, false);
  assert.equal("menuItemIds" in createPayload, false);

  const editDraft = buildEditExtraFormDraft({
    _id: "ex-1",
    inventoryItemId: "inv-1",
    isAvailable: false,
  });
  assert.deepEqual(editDraft, { inventoryItemId: "inv-1", isAvailable: false });
});

test("6. Duplicate prevention excludes already-designated items in UI and formats 409 EXTRA_ITEM_DUPLICATE_INVENTORY", () => {
  const items = [
    { _id: "inv-1", name: "Milk", stockGroup: "BARISTA", unit: "L" },
    { _id: "inv-2", name: "Cheese", stockGroup: "KITCHEN", unit: "kg" },
  ];
  const extras = [{ _id: "ex-1", inventoryItemId: "inv-1", isAvailable: true }];

  assert.deepEqual(
    availableExtraDesignationCandidates(items, extras).map((it) => it._id),
    ["inv-2"],
  );
  // Editing ex-1 keeps inv-1 selectable for itself
  assert.deepEqual(
    availableExtraDesignationCandidates(items, extras, "ex-1").map((it) => it._id),
    ["inv-1", "inv-2"],
  );

  assert.equal(
    formatExtraApiError({ code: "EXTRA_ITEM_DUPLICATE_INVENTORY", status: 409 }),
    "This InventoryItem is already designated as a Sellable Extra.",
  );
});

test("7-8. InventoryUI renders localized names safely and has no Manager price/stockQuantity/parent MenuItem controls", () => {
  assert.ok(inventoryUi.includes("Sellable Extras"));
  assert.ok(inventoryUi.includes("validateExtraDesignationDraft("));
  assert.ok(inventoryUi.includes("buildExtraDesignationPayload("));
  assert.ok(inventoryUi.includes("formatExtraApiError("));
  assert.ok(inventoryUi.includes("getLocalizedSingleString(inv?.name || ex.name, lang)"));
  assert.ok(!inventoryUi.includes("Parent Menu Items"));
  assert.ok(!inventoryUi.includes("Stock Quantity per 1 Extra"));
  assert.ok(!inventoryUi.includes("extraForm.sellingPrice"));
  assert.ok(!inventoryUi.includes("{ key: 'extras', label: 'Extra Items' }"));
});
