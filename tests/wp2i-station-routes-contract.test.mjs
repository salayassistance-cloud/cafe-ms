// tests/wp2i-station-routes-contract.test.mjs — WP-2I route contract (source)
//
// DB-free source contract checks. Route handlers require a live database, so
// this suite asserts the security-relevant wiring instead of calling them:
// station-role authorization, server-derived scope, no client scope override,
// read-only verbs, operational select lists, and unchanged Manager routes.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

const INVENTORY_ROUTE = "app/api/station/inventory/route.js";
const RECIPES_ROUTE = "app/api/station/recipes/route.js";
const RECIPE_BY_ID_ROUTE = "app/api/station/recipes/[id]/route.js";
const MENU_ROUTE = "app/api/station/menu/route.js";

const STATION_ROUTES = [
  INVENTORY_ROUTE,
  RECIPES_ROUTE,
  RECIPE_BY_ID_ROUTE,
  MENU_ROUTE,
];

describe("WP-2I station route security contract", () => {
  test("all scoped routes exist and are read-only", () => {
    for (const route of STATION_ROUTES) {
      const source = read(route);
      assert.match(source, /export const GET = withApi\(/, route);
      assert.doesNotMatch(
        source,
        /export const (POST|PUT|PATCH|DELETE)\b/,
        `${route} must not expose mutations`
      );
    }
  });

  test("every scoped route uses the canonical station role list", () => {
    for (const route of STATION_ROUTES) {
      const source = read(route);
      assert.match(
        source,
        /import\s*\{[^}]*STATION_WORKSPACE_ROLES[^}]*\}\s*from\s*"@\/lib\/stationScope"/,
        `${route} must import STATION_WORKSPACE_ROLES`
      );
      assert.match(
        source,
        /requireAuth\(request,\s*STATION_WORKSPACE_ROLES\)/,
        `${route} must authorize station roles through requireAuth`
      );
      assert.match(
        source,
        /resolveStationScope\(auth\.payload\?\.role\)/,
        `${route} must derive scope from the live role only`
      );
      assert.match(
        source,
        /if \(!scope\) return fail\("Forbidden", 403\)/,
        `${route} must fail closed on an unresolvable scope`
      );
    }
  });

  test("no route reads a client-supplied station, stockGroup, role or actor", () => {
    for (const route of STATION_ROUTES) {
      const source = read(route);
      for (const forbidden of ['"station"', '"stockGroup"', '"role"', '"actor"', '"stationRole"']) {
        assert.equal(
          source.includes(`searchParams.get(${forbidden})`),
          false,
          `${route} must not read ${forbidden} from the request`
        );
      }
    }
  });

  test("inventory scope is the server-derived stockGroup query predicate", () => {
    const source = read(INVENTORY_ROUTE);
    assert.match(source, /const query = \{ stockGroup: scope\.stockGroup \}/);
    // Defense in depth: the projected page is re-checked against the scope.
    assert.match(source, /doc\.stockGroup === scope\.stockGroup/);
    // No EXTRA/UNASSIGNED fallback and no client grouping.
    assert.equal(source.includes('"UNASSIGNED"'), false);
    assert.equal(source.includes('"EXTRA"'), false);
  });

  test("inventory select list excludes financial and supplier fields", () => {
    const source = read(INVENTORY_ROUTE);
    const match = source.match(/const STATION_INVENTORY_SELECT\s*=\s*\n?\s*"([^"]+)"/);
    assert.ok(match, "station inventory select must be a literal string");
    const fields = new Set(match[1].split(/\s+/).filter(Boolean));
    for (const forbidden of ["cost", "supplier", "createdAt", "unitRevision", "supplierInfo"]) {
      assert.equal(fields.has(forbidden), false, `select must not include ${forbidden}`);
    }
    for (const required of ["name", "category", "stockGroup", "unit", "stores"]) {
      assert.equal(fields.has(required), true, `select must include ${required}`);
    }
  });

  test("Recipe and catalog routes filter by the authoritative station", () => {
    for (const route of [RECIPES_ROUTE, MENU_ROUTE]) {
      const source = read(route);
      assert.match(
        source,
        /filterMenuItemsForStation\(menuDocs, scope\.station\)/,
        `${route} must filter through the canonical station resolver`
      );
    }
    assert.match(read(RECIPES_ROUTE), /serializeStationRecipe\(/);
    assert.match(read(MENU_ROUTE), /serializeStationMenuItem\(/);
  });

  test("individual Recipe reads enforce ownership and hide cross-station existence", () => {
    const source = read(RECIPE_BY_ID_ROUTE);
    assert.match(source, /isRecipeOwnedByStation\(menuItem, scope\.station\)/);
    assert.match(source, /Recipe not found", 404/);
  });

  test("station routes never reuse Manager serializers or write services", () => {
    for (const route of STATION_ROUTES) {
      const source = read(route);
      for (const forbiddenImport of [
        "recipeWriteService",
        "inventoryItemWriteService",
        "inventoryBalanceWriter",
        "inventoryReceiveService",
        "inventoryTransferService",
        "inventoryWasteService",
        "inventoryAdjustmentService",
      ]) {
        assert.equal(
          source.includes(forbiddenImport),
          false,
          `${route} must not import ${forbiddenImport}`
        );
      }
      assert.equal(source.includes("serializeRecipe("), false, `${route} must not use serializeRecipe`);
      assert.equal(
        source.includes("serializeInventoryItem("),
        false,
        `${route} must not use the Manager inventory serializer`
      );
    }
  });

  test("all scoped responses expose the explicit pagination contract", () => {
    for (const route of [INVENTORY_ROUTE, RECIPES_ROUTE, MENU_ROUTE]) {
      const source = read(route);
      assert.match(source, /pageInfo:\s*\{/);
      assert.match(source, /hasMore:\s*page\.hasMore/);
      assert.match(source, /nextCursor:\s*page\.nextCursor/);
      assert.match(source, /limit:\s*limitResult\.limit/);
    }
    // The individual Recipe response is a single object, not a page.
    assert.doesNotMatch(read(RECIPE_BY_ID_ROUTE), /pageInfo:/);
  });

  test("Manager inventory and Recipe endpoints remain MANAGER-only", () => {
    const managerInventory = read("app/api/inventory/items/route.js");
    const managerRecipes = read("app/api/recipes/route.js");
    const managerRecipeById = read("app/api/recipes/[id]/route.js");

    assert.match(managerInventory, /requireAuth\(request, \["MANAGER"\]\)/);
    assert.match(managerRecipes, /requireAuth\(request, \["MANAGER"\]\)/);
    assert.match(managerRecipeById, /requireAuth\(request, \["MANAGER"\]\)/);
  });

  test("public menu still excludes inventory policy metadata", () => {
    const publicMenu = read("app/api/menu/route.js");
    assert.match(
      publicMenu,
      /includeInventoryPolicy:\s*false/,
      "public /api/menu must not expose inventory policy"
    );
  });

  test("no station UI was added by WP-2I", () => {
    for (const route of STATION_ROUTES) {
      assert.equal(route.includes("/components/"), false);
    }
    assert.equal(fs.existsSync(path.join(root, "app", "components", "StationInventoryUI.jsx")), false);
  });
});
