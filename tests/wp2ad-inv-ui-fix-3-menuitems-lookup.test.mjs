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

test("InventoryUI uses the declared menuItemByMenuId Map and has no undeclared menuItemsById reference", () => {
  assert.ok(inventoryUi.includes("const menuItemByMenuId = new Map("));
  assert.ok(inventoryUi.includes("menuItemByMenuId.get(String(menuId || ''))"));
  assert.equal(/\bmenuItemsById\b/.test(inventoryUi), false);
});

test("Parent MenuItem lookup handles missing/deleted parents and localized {en, am, om} names safely", () => {
  const menuItems = [
    { _id: "m-1", name: { en: "Espresso", am: "ኤስፕሬሶ", om: "Espireesoo" } },
    { id: "m-2", name: "Plain Tea" },
  ];
  const menuItemByMenuId = new Map(
    menuItems.map((m) => [String(m._id || m.id), m]),
  );

  const resolveParentNames = (parentIds, lang) =>
    parentIds
      .map((id) => {
        const menu = menuItemByMenuId.get(id);
        return menu ? getLocalizedSingleString(menu.name, lang) || "—" : "";
      })
      .filter(Boolean);

  assert.deepEqual(resolveParentNames(["m-1", "m-missing", "m-2"], "en"), [
    "Espresso",
    "Plain Tea",
  ]);
  assert.deepEqual(resolveParentNames(["m-1", "m-missing"], "am"), ["ኤስፕሬሶ"]);
  assert.deepEqual(resolveParentNames(["m-1", "m-missing"], "om"), ["Espireesoo"]);
  assert.deepEqual(resolveParentNames(["m-missing"], "en"), []);
});
