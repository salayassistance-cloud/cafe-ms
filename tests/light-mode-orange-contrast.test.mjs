// Source contracts for Light Mode orange-surface contrast and Station headers.
// DB-free: reads component sources only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");

const SOLID_ORANGE = /(?<!:)bg-\[(?:var\(--c-accent\)|#FF5E00)\](?![/\w-])/;
const LIGHT_DARK_TEXT = /(?<!dark:)text-\[#17212B\]/;

const ORANGE_SURFACE_FILES = [
  "app/components/CashierUI.jsx",
  "app/components/InventoryUI.jsx",
  "app/components/StoresUI.jsx",
  "app/components/StaffManagement.jsx",
  "app/components/RecipesMenuInventoryList.jsx",
  "app/components/StationReportPanel.jsx",
  "app/components/KitchenDisplay.js",
  "app/components/WaiterUI.js",
  "app/components/ManagerSidebar.jsx",
  "app/components/StationWorkspaceClient.jsx",
  "app/components/hotel/HotelLanguageToggle.jsx",
  "app/components/hotel/HotelTopBar.jsx",
  "app/components/hotel/RoomReportsPanel.jsx",
  "app/components/hotel/RoomReportsUI.jsx",
  "app/components/hotel/RoomsUI.jsx",
  "app/components/LanguageToggle.jsx",
  "app/manager/reports/page.js",
  "app/manager/menu-crud/MenuCrudClient.jsx",
  "app/menu/page.js",
];

test("Room Management inactive tabs use dark text on white instead of white-on-white", () => {
  const roomsPanel = read("app/components/hotel/RoomsPanel.jsx");
  assert.ok(roomsPanel.includes("bg-white text-[#17212B]"));
  assert.equal(roomsPanel.includes("bg-white text-white"), false);
});

test("KDS, Barista and Jebena shared header is transparent in Light Mode and keeps Dark Mode tokens", () => {
  const kitchen = read("app/components/KitchenDisplay.js");
  assert.match(
    kitchen,
    /<header className="sticky top-0 z-30 bg-transparent dark:bg-transparent border-b border-transparent dark:border-transparent/,
  );
  assert.equal(kitchen.includes("bg-[#FF5E00] dark:bg-transparent"), false);
  assert.ok(kitchen.includes("dark:shadow-none"));
});

test("solid orange surfaces never use the dark Light Mode text token", () => {
  for (const file of ORANGE_SURFACE_FILES) {
    const lines = read(file).split("\n");
    lines.forEach((line, index) => {
      // Ternary class strings legitimately contain both the active orange
      // branch and the inactive white branch on one line.
      if (line.includes(" ? ") && line.includes(" : ")) return;
      // Ignore dark-mode variants when checking Light Mode foregrounds.
      const lightLine = line.replace(/\bdark:[^\s"]*/g, "");
      if (SOLID_ORANGE.test(lightLine)) {
        assert.equal(
          LIGHT_DARK_TEXT.test(lightLine),
          false,
          `${file}:${index + 1} pairs a solid orange surface with text-[#17212B]: ${line.trim()}`,
        );
      }
    });
  }
});

test("active orange controls use white foregrounds in Light Mode", () => {
  for (const file of [
    "app/components/CashierUI.jsx",
    "app/components/InventoryUI.jsx",
    "app/components/StoresUI.jsx",
    "app/components/StaffManagement.jsx",
    "app/components/RecipesMenuInventoryList.jsx",
    "app/components/StationReportPanel.jsx",
    "app/components/hotel/RoomReportsPanel.jsx",
    "app/manager/reports/page.js",
  ]) {
    const source = read(file);
    assert.ok(
      /bg-\[var\(--c-accent\)\][^"\n]*text-white/.test(source) ||
        /bg-\[#FF5E00\][^"\n]*text-white/.test(source),
      `${file} should render white text on its orange primary surface`,
    );
  }

  const menuCrud = read("app/manager/menu-crud/MenuCrudClient.jsx");
  assert.ok(menuCrud.includes("bg-[#FF5E00] dark:bg-[#FF5E00] text-white dark:text-white"));

  const roomsUI = read("app/components/hotel/RoomsUI.jsx");
  assert.ok(roomsUI.includes("focus:bg-[#FF5E00]"));
  assert.ok(roomsUI.includes("focus:text-white"));
});
