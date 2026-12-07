// WP-2F (BONO-AUD-01) — MenuItem station change vs active Recipe + policyVersion
// CAS. DB-FREE; fake-connection transaction tests of exported service.

import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { register } from "node:module";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { applyMenuItemUpdateWithStationGuard, MENU_POLICY_ERROR_CODES, STATION_CHANGE_AUDIT_REASON } =
  await import("../lib/menuInventoryPolicyService.js");
const { POLICY_VERSION_CONFLICT, PolicyVersionError } = await import("../lib/inventoryPolicyVersionService.js");
const { resolveMenuItemStation } = await import("../lib/menuStation.js");

const MENU_ID = "507f1f77bcf86cd799439012";
const INV_ID = "507f1f77bcf86cd799439013";
const STAFF_ID = "507f1f77bcf86cd7994390d8";

function chain(docs) {
  const q = { session() { return q; }, lean: async () => docs };
  return q;
}

function menuDoc(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(MENU_ID),
    name: { en: "Dish" },
    categoryType: "FOOD",
    station: "KITCHEN",
    targetStation: "KITCHEN",
    inventoryPolicy: "UNTRACKED",
    policyVersion: 3,
    isDeleted: false,
    ...overrides,
  };
}

function trackedMenu(overrides = {}) {
  return menuDoc({ inventoryPolicy: "TRACKED", ...overrides });
}

function recipeDoc(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    menuItemId: new mongoose.Types.ObjectId(MENU_ID),
    isActive: true,
    type: "RECIPE",
    ingredients: [{ inventoryItemId: new mongoose.Types.ObjectId(INV_ID), quantity: 1, unit: "g" }],
    ...overrides,
  };
}

function invDoc(overrides = {}) {
  return { _id: new mongoose.Types.ObjectId(INV_ID), name: "Stock", unit: "g", stockGroup: "KITCHEN", currentStock: 100, status: "In Stock", ...overrides };
}

function makeConn({ menu, recipes = [], inventory = [], bumpDoc } = {}) {
  const audits = [];
  const writes = [];
  const menuModel = {
    findOne(filter) { return chain(menu); },
    findOneAndUpdate(filter, update, opts) {
      writes.push({ filter, update, opts });
      const doc = bumpDoc !== undefined ? bumpDoc : { ...menu, policyVersion: (menu.policyVersion ?? 0) + 1, ...(update.$set || {}) };
      // mimic CAS miss
      if (bumpDoc === null) return chain(null);
      return chain(doc);
    },
    find() { return chain([menu]); },
  };
  const conn = {
    models: {
      MenuItem: menuModel,
      Recipe: { find: () => chain(recipes) },
      InventoryItem: { find: () => chain(inventory) },
      InventoryAudit: { create: async (docs) => { audits.push(docs[0] || docs); return docs; } },
    },
    async startSession() {
      return { startTransaction() {}, commitTransaction() { return Promise.resolve(); }, abortTransaction() { return Promise.resolve(); }, endSession() { return Promise.resolve(); } };
    },
  };
  return { conn, menuModel, audits, writes };
}

const actor = { staffId: STAFF_ID, role: "MANAGER" };

// --- canonical station resolution ---

test("resolveMenuItemStation precedence: targetStation > station > categoryType; canonical only", () => {
  assert.equal(resolveMenuItemStation({ targetStation: "BARISTA", station: "KITCHEN", categoryType: "FOOD" }), "BARISTA");
  assert.equal(resolveMenuItemStation({ station: "HOT_DRINK", categoryType: "DRINK" }), "HOT_DRINK");
  assert.equal(resolveMenuItemStation({ categoryType: "DRINK" }), "BARISTA");
  assert.equal(resolveMenuItemStation({ categoryType: "HOT_DRINK" }), "HOT_DRINK");
  assert.equal(resolveMenuItemStation({ categoryType: "FOOD" }), "KITCHEN");
  assert.equal(resolveMenuItemStation({}), "KITCHEN");
});

// --- UNTRACKED station change ---

test("UNTRACKED MenuItem station change retains legitimate behavior; no Recipe dependency", async () => {
  const { conn, writes } = makeConn({ menu: menuDoc({ station: "KITCHEN", targetStation: "KITCHEN" }), recipes: [] });
  const { res, stationChanged } = await applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor);
  assert.equal(stationChanged, true);
  assert.ok(res);
  // CAS bump applied with set update
  assert.ok(writes.some((w) => w.update.$set.policyVersion === 4));
});

// --- TRACKED compatible ---

test("TRACKED with compatible active Recipe can change station (proposed area matches stock)", async () => {
  const menu = trackedMenu({ station: "KITCHEN", targetStation: "KITCHEN", categoryType: "FOOD" });
  const inv = invDoc({ stockGroup: "BARISTA" });
  const rec = recipeDoc();
  const { conn, audits, writes } = makeConn({ menu, recipes: [rec], inventory: [inv] });
  const { stationChanged } = await applyMenuItemUpdateWithStationGuard(
    conn, conn.models.MenuItem, MENU_ID,
    { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor
  );
  assert.equal(stationChanged, true);
  assert.ok(writes.some((w) => w.update.$set.policyVersion === 4));
  assert.ok(audits.some((a) => String(a.reason).startsWith(STATION_CHANGE_AUDIT_REASON)));
  assert.ok(audits.some((a) => a.beforeSnapshot?.station === "KITCHEN" && a.afterSnapshot?.station === "BARISTA"));
});

// --- TRACKED incompatible rejection ---

test("TRACKED with incompatible active Recipe is rejected; nothing changes; Recipe untouched", async () => {
  const menu = trackedMenu({ station: "KITCHEN", targetStation: "KITCHEN", policyVersion: 3 });
  const inv = invDoc({ stockGroup: "KITCHEN" }); // stock stays kitchen; proposed BARISTA incompatible
  const rec = recipeDoc();
  const { conn, writes, audits } = makeConn({ menu, recipes: [rec], inventory: [inv] });
  await assert.rejects(
    () => applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor),
    (err) => err.code === MENU_POLICY_ERROR_CODES.TRACKED_RECIPE_INVALID
  );
  // rejection leaves no menu/policyVersion/audit write
  assert.equal(writes.filter((w) => w.update?.$set?.policyVersion != null).length, 0);
  assert.equal(audits.length, 0);
  assert.equal(menu.policyVersion, 3);
  assert.equal(menu.station, "KITCHEN");
});

test("TRACKED missing/duplicate/inactive Recipe on station change fails closed", async () => {
  const menu = trackedMenu();
  const inv = invDoc();
  for (const recipes of [[], [recipeDoc({ isActive: false })], [recipeDoc(), recipeDoc()]]) {
    const { conn, writes } = makeConn({ menu, recipes, inventory: [inv] });
    await assert.rejects(
      () => applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor),
      (err) => err.code === MENU_POLICY_ERROR_CODES.TRACKED_RECIPE_INVALID
    );
    assert.equal(writes.filter((w) => w.update?.$set?.policyVersion != null).length, 0);
  }
});

// --- atomic + policyVersion ---

test("compatible station change updates correct fields atomically + increments policyVersion exactly once", async () => {
  const menu = trackedMenu({ policyVersion: 3 });
  const inv = invDoc({ stockGroup: "BARISTA" });
  const { conn, writes, audits } = makeConn({ menu, recipes: [recipeDoc()], inventory: [inv] });
  await applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor);
  const bumps = writes.filter((w) => w.update?.$set?.policyVersion != null);
  assert.equal(bumps.length, 1);
  assert.equal(bumps[0].update.$set.policyVersion, 4);
  assert.equal(bumps[0].update.$set.station, "BARISTA");
  assert.equal(audits.length, 1);
});

test("unrelated edit (no effective station change) does not increment policyVersion", async () => {
  // stationChanged=false path is not invoked by caller; inside transaction re-check no-op
  const menu = menuDoc();
  const { conn, writes } = makeConn({ menu, recipes: [], inventory: [] });
  const { stationChanged } = await applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "KITCHEN", targetStation: "KITCHEN" }, actor);
  assert.equal(stationChanged, false);
  assert.equal(writes.filter((w) => w.update?.$set?.policyVersion != null).length, 0);
});

// --- legacy null/zero policyVersion CAS ---

test("legacy null policyVersion concurrency behavior remains correct (null/0 -> 1)", async () => {
  for (const pv of [null, undefined, 0]) {
    const menu = menuDoc({ policyVersion: pv, inventoryPolicy: "UNTRACKED" });
    const { conn, writes } = makeConn({ menu, recipes: [], inventory: [] });
    await applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor);
    const bump = writes.find((w) => w.update?.$set?.policyVersion != null);
    assert.ok(bump, `bump for pv=${pv}`);
    assert.equal(bump.update.$set.policyVersion, 1);
    // filter uses policyVersionFilter legacy null/0
    const pvFilter = bump.filter.policyVersion;
    assert.ok(pvFilter && Array.isArray(pvFilter.$in) ? pvFilter.$in.includes(0) && pvFilter.$in.includes(null) : pvFilter === 0, `pvFilter=${JSON.stringify(pvFilter)}`);
  }
});

// --- stale policyVersion typed conflict ---

test("stale policyVersion produces a typed conflict (no silent overwrite)", async () => {
  const menu = menuDoc({ inventoryPolicy: "UNTRACKED", policyVersion: 5 });
  const { conn, audits } = makeConn({ menu, recipes: [], inventory: [], bumpDoc: null }); // CAS misses
  await assert.rejects(
    () => applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor),
    (err) => err instanceof PolicyVersionError && err.code === POLICY_VERSION_CONFLICT
  );
  assert.equal(audits.length, 0);
});

// --- contradictory / invalid station ---

test("contradictory or invalid station/category input is rejected", async () => {
  // canonical `updateMenuItem` only accepts known targetStation + derives consistent triples,
  // but a contradictory merged doc must not produce an unresolvable station.
  const menu = menuDoc();
  const { conn, writes } = makeConn({ menu, recipes: [], inventory: [] });
  // proposed targetStation valid but contradictory? canonical resolver picks targetStation; here invalid raw targetStation
  await assert.rejects(
    () => applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BOGUS", categoryType: "DRINK" }, actor),
    (err) => err.code === "INVALID_STATION" || err.code === MENU_POLICY_ERROR_CODES.TRACKED_RECIPE_INVALID
  );
  assert.equal(writes.filter((w) => w.update?.$set?.policyVersion != null).length, 0);
});

// --- transaction abort leaves no partial writes ---

test("transaction abort leaves no partial MenuItem, policyVersion, or audit write", async () => {
  const menu = trackedMenu();
  const inv = invDoc({ stockGroup: "KITCHEN" });
  const writes = [];
  const audits = [];
  const conn = {
    models: {
      MenuItem: { findOne: () => chain(menu), findOneAndUpdate: (f, u) => { writes.push(u); return chain({ ...menu }); }, find: () => chain([menu]) },
      Recipe: { find: () => chain([recipeDoc()]) },
      InventoryItem: { find: () => chain([inv]) },
      InventoryAudit: { create: async (d) => { audits.push(d); return d; } },
    },
    async startSession() { return { startTransaction() {}, commitTransaction() { return Promise.resolve(); }, abortTransaction() { return Promise.resolve(); }, endSession() { return Promise.resolve(); } }; },
  };
  // incompatible recipe -> throws before any bump/audit
  await assert.rejects(() => applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor));
  assert.equal(writes.filter((u) => u.$set?.policyVersion != null).length, 0);
  assert.equal(audits.length, 0);
});

// --- order serialization reuse ---

test("station change reuses existing policyVersion CAS shared with order creation", async () => {
  // bumpMenuItemPolicyVersions filters on policyVersion + isDeleted and writes policyVersion: current+1
  const menu = menuDoc({ policyVersion: 7, inventoryPolicy: "UNTRACKED" });
  const { conn, writes } = makeConn({ menu, recipes: [], inventory: [] });
  await applyMenuItemUpdateWithStationGuard(conn, conn.models.MenuItem, MENU_ID, { station: "BARISTA", targetStation: "BARISTA", categoryType: "DRINK" }, actor);
  const bump = writes.find((w) => w.update?.$set?.policyVersion != null);
  assert.equal(bump.filter.policyVersion, 7);
  assert.equal(bump.update.$set.policyVersion, 8);
  assert.equal(String(bump.filter.isDeleted?.$ne), "true");
});
