import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { getLocalizedSingleString } from "../lib/displayName.js";

const ROOT = process.cwd();
const inventoryUi = fs.readFileSync(
  path.join(ROOT, "app", "components", "InventoryUI.jsx"),
  "utf8",
);

test("1-4. Localized {en, am, om}, missing/null, and plain string values resolve safely as strings", () => {
  const localized = { en: "Extra Cheese", am: "ተጨማሪ አይብ", om: "Ayibii Dabalaa" };

  assert.equal(getLocalizedSingleString(localized, "en"), "Extra Cheese");
  assert.equal(getLocalizedSingleString(localized, "am"), "ተጨማሪ አይብ");
  assert.equal(getLocalizedSingleString(localized, "om"), "Ayibii Dabalaa");

  assert.equal(getLocalizedSingleString("Plain Name", "en"), "Plain Name");
  assert.equal(getLocalizedSingleString(null, "en"), "");
  assert.equal(getLocalizedSingleString(undefined, "am"), "");
  assert.equal(getLocalizedSingleString({ en: "", am: "", om: "" }, "en"), "");
});

test("5-6. InventoryUI resolves localized objects via getLocalizedSingleString and getMenuDisplayName instead of raw JSX object children", () => {
  assert.ok(inventoryUi.includes("import { getLocalizedSingleString } from '@/lib/displayName';"));
  assert.ok(inventoryUi.includes("function getMenuDisplayName(m, lang = 'en', fallback = '—')"));
  assert.ok(inventoryUi.includes("getLocalizedSingleString(inv?.name || ex.name, lang)"));
  assert.ok(inventoryUi.includes("getLocalizedSingleString(editExtra.name, lang)"));
  assert.ok(inventoryUi.includes("getLocalizedSingleString(it.name, lang)"));
  assert.ok(inventoryUi.includes("getLocalizedSingleString(selectedInv.name, lang)"));
  assert.ok(inventoryUi.includes("r.menuItem ? getMenuDisplayName(r.menuItem, lang) : ''"));

  // Ensure none of the unsafe direct object renders remain
  assert.ok(!inventoryUi.includes("{m.name}"));
  assert.ok(!inventoryUi.includes("{ex.name}"));
  assert.ok(!inventoryUi.includes("{editExtra.name}"));
  assert.ok(!inventoryUi.includes("{r.menuItem?.name || r.menuItemId}"));
  assert.ok(!inventoryUi.includes("{item.category?.name || item.category || 'General'}"));
});
