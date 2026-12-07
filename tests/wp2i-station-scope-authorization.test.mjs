// tests/wp2i-station-scope-authorization.test.mjs — WP-2I station access matrix
//
// DB-free. Verifies the server-derived station scope and the unchanged
// authorization matrix: station roles gain read scope only; every inventory and
// Recipe mutation remains Manager-only. Client-supplied scope is never an input
// to the scope resolver.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

const {
  STATION_WORKSPACE_ROLES,
  resolveStationScope,
  isStationRole,
} = await import("../lib/stationScope.js");
const { can, normalizeRole, ROLES } = await import("../lib/policy.js");
const { STOCK_GROUP } = await import("../lib/inventoryCategories.js");

describe("WP-2I station scope + authorization matrix", () => {
  test("canonical station roles are exactly KITCHEN, BARISTA, HOT_DRINK", () => {
    assert.deepEqual([...STATION_WORKSPACE_ROLES], [
      "KITCHEN",
      "BARISTA",
      "HOT_DRINK",
    ]);
    for (const role of STATION_WORKSPACE_ROLES) {
      assert.equal(isStationRole(role), true);
    }
  });

  test("role -> station -> stock group uses the canonical mapping", () => {
    assert.deepEqual(resolveStationScope("KITCHEN"), {
      role: "KITCHEN",
      station: "KITCHEN",
      stockGroup: STOCK_GROUP.KITCHEN,
    });
    assert.deepEqual(resolveStationScope("BARISTA"), {
      role: "BARISTA",
      station: "BARISTA",
      stockGroup: STOCK_GROUP.BARISTA,
    });
    // HOT_DRINK is the Jebena Buna station; its stock area is JEBENA.
    assert.deepEqual(resolveStationScope("HOT_DRINK"), {
      role: "HOT_DRINK",
      station: "HOT_DRINK",
      stockGroup: STOCK_GROUP.JEBENA,
    });
  });

  test("scope is immutable once resolved", () => {
    const scope = resolveStationScope("KITCHEN");
    assert.equal(Object.isFrozen(scope), true);
  });

  test("role normalization is canonical but never broadens scope", () => {
    assert.equal(normalizeRole(" kitchen "), "KITCHEN");
    assert.deepEqual(resolveStationScope(" kitchen "), {
      role: "KITCHEN",
      station: "KITCHEN",
      stockGroup: STOCK_GROUP.KITCHEN,
    });
    assert.equal(resolveStationScope("hot_drink").stockGroup, STOCK_GROUP.JEBENA);
  });

  test("non-station and unknown roles fail closed", () => {
    for (const role of [
      "MANAGER",
      "WAITER",
      "CASHIER",
      "RECEPTION",
      "UNKNOWN",
      "",
      "   ",
      null,
      undefined,
      123,
      {},
    ]) {
      assert.equal(resolveStationScope(role), null, `role ${String(role)}`);
      assert.equal(isStationRole(role), false);
    }
  });

  test("station roles have no Manager inventory/recipe permission", () => {
    for (const role of STATION_WORKSPACE_ROLES) {
      for (const permission of [
        "inventory:read",
        "inventory:mutate",
        "recipe:read",
        "recipe:mutate",
      ]) {
        assert.equal(
          can(role, permission),
          false,
          `${role} must not hold ${permission}`
        );
      }
    }
  });

  test("WAITER and CASHIER remain denied inventory/recipe access", () => {
    for (const role of [ROLES.WAITER, ROLES.CASHIER]) {
      for (const permission of [
        "inventory:read",
        "inventory:mutate",
        "recipe:read",
        "recipe:mutate",
      ]) {
        assert.equal(can(role, permission), false, `${role} / ${permission}`);
      }
    }
  });

  test("MANAGER keeps existing inventory and recipe authority", () => {
    for (const permission of [
      "inventory:read",
      "inventory:mutate",
      "recipe:read",
      "recipe:mutate",
    ]) {
      assert.equal(can(ROLES.MANAGER, permission), true, permission);
    }
  });

  test("EXTRA and UNASSIGNED can never be a station scope", () => {
    const scopes = STATION_WORKSPACE_ROLES.map((role) => resolveStationScope(role));
    const groups = scopes.map((scope) => scope.stockGroup);
    assert.equal(groups.includes(STOCK_GROUP.EXTRA), false);
    assert.equal(groups.includes(null), false);
    assert.equal(new Set(groups).size, 3);
  });
});
