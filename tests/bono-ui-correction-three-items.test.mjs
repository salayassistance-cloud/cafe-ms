// Strict three-item UI correction — DB-free source contract tests.
// No browser, database, network, or POS authentication module is involved.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");

const pos = read("app/pos/page.js");
const home = read("app/page.js");
const room = read("app/room/page.js");
const catalog = read("app/components/HomeNav.jsx");

describe("Task 2 — /pos card size and spacing", () => {
  test("pos cards are compact rectangles scoped to /pos", () => {
    assert.match(pos, /const POS_TILE_CLASS =/);
    assert.match(pos, /h-\[104px\] w-full/);
    assert.match(pos, /sm:h-\[116px\]/);
    assert.doesNotMatch(pos, /aspect-square/);
    assert.ok(!pos.includes("LANDING_TILE_CLASS"));
  });

  test("explicit horizontal and vertical gaps separate the cards", () => {
    assert.match(pos, /grid grid-cols-2 gap-x-4 gap-y-5/);
    assert.match(pos, /sm:gap-x-5 sm:gap-y-6 lg:grid-cols-3/);
  });

  test("icons, labels, destination data and login flow remain intact", () => {
    assert.match(pos, /PORTALS\.map/);
    assert.match(pos, /<PinLoginModal/);
    assert.match(pos, /<PortalIcon role=\{portal\.role\} \/>/);
    assert.match(pos, /text-sm font-bold/);
    assert.match(pos, /line-clamp-2 text-\[11px\]/);
    assert.match(catalog, /aspect-square w-full/);
    assert.match(room, /LANDING_TILE_CLASS/);
  });
});

describe("Task 3 — homepage card spacing and icon background", () => {
  test("the unified portal grid uses explicit, responsive spacing", () => {
    assert.match(home, /grid grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5 w-full/);
    assert.match(home, /mt-auto pt-28 pb-3 sm:pt-40/);
    assert.doesNotMatch(home, /className=\{`mt-3 w-full \$\{/);
  });

  test("primary card icon containers are transparent and accent-colored", () => {
    assert.match(home, /bg-transparent text-\[var\(--c-accent\)\]/);
    assert.match(home, /h-14 w-14 sm:h-16 sm:w-16/);
    assert.match(home, /h-10 w-10 sm:h-12 sm:w-12/);
    assert.doesNotMatch(home, /bg-\[var\(--c-badge-bg\)\]/);
    assert.match(home, /<PortalIcon role=\{portal\.role\} \/>/);
  });

  test("card structure, labels and routes come from the shared unified catalog", () => {
    assert.match(home, /UNIFIED_PORTALS\.map/);
    assert.match(home, /<PinLoginModal/);
    for (const role of [
      "MANAGER",
      "CASHIER",
      "RECEPTION",
      "WAITER",
      "KITCHEN",
      "BARISTA",
      "HOT_DRINK",
    ]) {
      assert.ok(catalog.includes(`role: "${role}"`), role);
    }
    for (const route of [
      "/manager/reports",
      "/cashier",
      "/hotel/reception",
      "/waiter",
      "/kds",
      "/barista",
      "/jebena",
    ]) {
      assert.ok(catalog.includes(`route: "${route}"`), route);
    }
    for (const label of [
      "Manager Reports",
      "Cashier Portal",
      "Reception",
      "Waiter Portal",
      "Kitchen Display",
      "Barista Display",
      "JEBENA BUNA",
    ]) {
      assert.ok(catalog.includes(`fallbackTitle: "${label}"`), label);
    }
  });
});
