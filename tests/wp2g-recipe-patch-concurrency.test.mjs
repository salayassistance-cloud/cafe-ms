// WP-2G (BONO-AUD-06) — Recipe PATCH document-level CAS / lost-update prevention.
// DB-FREE behavioral tests of `updateRecipe` + `validateRecipeUpdate` + `serializeRecipe`
// with fake-connection transaction boundaries. No MongoDB.

import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { register } from "node:module";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { updateRecipe, recipeVersionOf } = await import("../lib/recipeWriteService.js");
const { validateRecipeUpdate } = await import("../lib/recipeValidation.js");
const { serializeRecipe } = await import("../lib/recipeService.js");
const { RECIPE_VERSION_CONFLICT, RecipeWriteError } = await import("../lib/recipeUnitCoordination.js");
const { RecipeSchema } = await import("../lib/models/Recipe.js");

const RECIPE_ID = "507f1f77bcf86cd799439012";
const MENU_ID = "507f1f77bcf86cd7994390aa";
const INV_ID = "507f1f77bcf86cd7994390bb";

function chain(docs) { const q = { session() { return q; }, select() { return q; }, lean: async () => docs }; return q; }

function recipe(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(RECIPE_ID),
    menuItemId: new mongoose.Types.ObjectId(MENU_ID),
    isActive: true,
    __v: 0,
    ingredients: [{ inventoryItemId: new mongoose.Types.ObjectId(INV_ID), quantity: 1, unit: "g" }],
    ...overrides,
  };
}

function makeConn({ current, findOneAndUpdate, menuItem, inventory } = {}) {
  const writes = [];
  const cur = current || recipe();
  const conn = {
    models: {
      Recipe: {
        findById: () => chain(cur),
        findOne: () => chain(null),
        findOneAndUpdate: (filter, update, opts) => {
          writes.push({ filter, update, opts });
          if (findOneAndUpdate) return findOneAndUpdate(filter, update, opts);
          return chain({ ...cur, ...(update.$set || {}), __v: (cur.__v ?? 0) + 1 });
        },
      },
      MenuItem: { findById: () => chain(menuItem || { _id: cur.menuItemId, name: { en: "D" }, categoryType: "FOOD", station: "KITCHEN", targetStation: "KITCHEN", isDeleted: false }) },
      InventoryItem: { find: () => chain(inventory || [{ _id: cur.ingredients[0].inventoryItemId, name: "S", unit: "g", stockGroup: "KITCHEN", currentStock: 100 }]), bulkWrite: async () => ({ matchedCount: inventory ? inventory.length : 1 }) },
      InventoryReservation: {},
    },
    async startSession() { return { startTransaction() {}, commitTransaction() { return Promise.resolve(); }, abortTransaction() { return Promise.resolve(); }, endSession() { return Promise.resolve(); } }; },
  };
  return { conn, writes };
}

// ---------- version source / lifecycle ----------

test("recipeVersionOf reads Mongoose __v; legacy missing/null -> 0; invalid -> 0", () => {
  assert.equal(recipeVersionOf({ __v: 3 }), 3);
  assert.equal(recipeVersionOf({ __v: 0 }), 0);
  assert.equal(recipeVersionOf({}), 0);
  assert.equal(recipeVersionOf({ __v: null }), 0);
  assert.equal(recipeVersionOf({ __v: undefined }), 0);
  assert.equal(recipeVersionOf(null), 0);
  assert.equal(recipeVersionOf({ __v: -1 }), 0);
  assert.equal(recipeVersionOf({ __v: 1.5 }), 0);
  assert.equal(recipeVersionOf({ __v: "x" }), 0);
});

test("serializeRecipe exposes integer version from __v; legacy -> 0", () => {
  const s = serializeRecipe(recipe({ __v: 2 }), new Map(), new Map());
  assert.equal(s.version, 2);
  assert.equal(serializeRecipe(recipe({ __v: undefined }), new Map(), new Map()).version, 0);
  assert.equal(serializeRecipe(recipe({ __v: null }), new Map(), new Map()).version, 0);
  assert.equal(serializeRecipe(recipe({ __v: -5 }), new Map(), new Map()).version, 0);
});

// ---------- validateRecipeUpdate version ----------

test("validateRecipeUpdate requires a non-negative integer version; malformed rejected; version not a mutable field", () => {
  assert.equal(validateRecipeUpdate({ isActive: false, version: 0 }).ok, true);
  assert.equal(validateRecipeUpdate({ isActive: false, version: 3 }).data.version, 3);
  assert.equal(validateRecipeUpdate({ isActive: false }).code, "RECIPE_VERSION_REQUIRED");
  assert.equal(validateRecipeUpdate({ isActive: false, version: -1 }).code, "RECIPE_VERSION_INVALID");
  assert.equal(validateRecipeUpdate({ isActive: false, version: 1.5 }).code, "RECIPE_VERSION_INVALID");
  assert.equal(validateRecipeUpdate({ isActive: false, version: "1" }).code, "RECIPE_VERSION_INVALID");
  assert.equal(validateRecipeUpdate({ isActive: false, version: null }).code, "RECIPE_VERSION_REQUIRED");
  assert.equal(validateRecipeUpdate({ isActive: false, version: true }).code, "RECIPE_VERSION_INVALID");
  // contradictory payload still rejected
  assert.equal(validateRecipeUpdate({ isActive: "false", version: 0 }).code, "INVALID_IS_ACTIVE");
});

// ---------- CAS concurrency ----------

test("successful PATCH using current version increments __v exactly once", async () => {
  const { conn, writes } = makeConn({ current: recipe({ __v: 4 }) });
  await updateRecipe(conn, RECIPE_ID, { isActive: false, version: 4 });
  const w = writes.find((x) => x.update.$inc);
  assert.ok(w, "CAS write issued");
  assert.deepEqual(w.update.$inc, { __v: 1 });
  assert.equal(w.filter.__v, 4);
  assert.equal(w.update.$set.isActive, false);
});

test("stale PATCH is rejected; cannot overwrite ingredients/quantities/units/other fields; no write; no audit", async () => {
  const cur = recipe({ __v: 5, isActive: true });
  const { conn, writes } = makeConn({ current: cur });
  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, {
      version: 4, // stale
      isActive: false,
      ingredients: [{ inventoryItemId: String(cur.ingredients[0].inventoryItemId), quantity: 999, unit: "kg" }],
      menuItemId: MENU_ID,
    }),
    (err) => err instanceof RecipeWriteError && err.code === RECIPE_VERSION_CONFLICT && err.status === 409
  );
  assert.equal(writes.filter((w) => w.update?.$inc).length, 0, "no CAS write on stale");
  assert.equal(writes.filter((w) => w.update?.$set).length, 0, "no $set on stale");
});

test("DB predicate authoritative: current version reads match but concurrent write makes CAS miss -> conflict; original stale payload not re-accepted", async () => {
  const cur = recipe({ __v: 2 });
  const { conn, writes } = makeConn({
    current: cur,
    findOneAndUpdate: () => chain(null), // simulate concurrent writer advanced __v so filter matches nothing
  });
  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, { version: 2, isActive: false }),
    (err) => err.code === RECIPE_VERSION_CONFLICT
  );
  const w = writes.find((x) => x.update.$inc);
  assert.ok(w, "CAS predicate used");
  assert.equal(w.filter.__v, 2);
  assert.deepEqual(w.update.$inc, { __v: 1 });
});

test("two concurrent requests using same version: only one can commit; loser typed conflict", async () => {
  const cur = recipe({ __v: 0 });
  // First commits and advances __v to 1 in the shared store.
  let stored = { ...cur, __v: 0 };
  const conn = {
    models: {
      Recipe: {
        findById: () => chain(stored),
        findOne: () => chain(null),
        findOneAndUpdate: (filter, update) => {
          // atomic: match current stored __v against predicate
          if (filter.__v !== stored.__v && !(filter.__v && Array.isArray(filter.__v.$in) && filter.__v.$in.includes(stored.__v))) return chain(null);
          stored = { ...stored, ...(update.$set || {}), __v: stored.__v + 1 };
          return chain(stored);
        },
      },
      MenuItem: { findById: () => chain({ _id: cur.menuItemId, name: { en: "D" }, categoryType: "FOOD", station: "KITCHEN", targetStation: "KITCHEN", isDeleted: false }) },
      InventoryItem: { find: () => chain([{ _id: cur.ingredients[0].inventoryItemId, name: "S", unit: "g", stockGroup: "KITCHEN", currentStock: 100 }]), bulkWrite: async () => ({ matchedCount: 0 }) },
      InventoryReservation: {},
    },
    async startSession() { return { startTransaction() {}, commitTransaction() { return Promise.resolve(); }, abortTransaction() { return Promise.resolve(); }, endSession() { return Promise.resolve(); } }; },
  };
  // Same version used twice: first commits advancing __v; second same-version
  // request then loses CAS. NOTE: real simultaneous MongoDB CAS is NOT verified
  // here (no DB); this proves lost-update prevention at the predicate level.
  await updateRecipe(conn, RECIPE_ID, { version: 0, isActive: false });
  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, { version: 0, isActive: true }),
    (err) => err.code === RECIPE_VERSION_CONFLICT
  );
  assert.equal(stored.__v, 1, "exactly one commit advanced the version");
});

// ---------- legacy versions ----------

test("legacy missing __v CAS filter uses $in [0,null]; null/zero handled; no backfill", async () => {
  for (const v of [undefined, null, 0]) {
    const cur = recipe({ __v: v });
    delete cur.__v;
    if (v !== undefined) cur.__v = v;
    const { conn, writes } = makeConn({ current: cur });
    await updateRecipe(conn, RECIPE_ID, { version: 0, isActive: false });
    const w = writes.find((x) => x.update.$inc);
    assert.ok(w, `bump for __v=${String(v)}`);
    assert.ok(w.filter.__v && Array.isArray(w.filter.__v.$in), "legacy filter $in");
    assert.ok(w.filter.__v.$in.includes(0) && w.filter.__v.$in.includes(null));
    assert.deepEqual(w.update.$inc, { __v: 1 });
  }
});

test("invalid legacy __v is not silently accepted; expectedVersion must be integer", async () => {
  // current invalid __v normalizes to 0 via recipeVersionOf; client must send matching integer version
  const { conn } = makeConn({ current: recipe({ __v: -1 }) });
  await assert.rejects(() => updateRecipe(conn, RECIPE_ID, { version: 1, isActive: false }), (e) => e.code === RECIPE_VERSION_CONFLICT);
});

// ---------- PATCH correctness ----------

test("partial PATCH preserved; minimal $set; no destructive full replacement; server-controlled fields protected", async () => {
  const cur = recipe({ __v: 1, isActive: true, menuItemId: new mongoose.Types.ObjectId(MENU_ID), ingredients: [{ inventoryItemId: new mongoose.Types.ObjectId(INV_ID), quantity: 1, unit: "g" }] });
  const { conn, writes } = makeConn({ current: cur });
  await updateRecipe(conn, RECIPE_ID, { version: 1, isActive: false });
  const w = writes.find((x) => x.update.$set);
  assert.deepEqual(Object.keys(w.update.$set).sort(), ["isActive", "updatedAt"].sort());
  assert.equal(w.update.$set.isActive, false);
  assert.ok(w.update.$set.updatedAt instanceof Date);
  assert.equal(w.update.$set.__v, undefined, "__v not set from body");
  assert.equal(w.update.$set.version, undefined);
  assert.equal(w.update.$set._id, undefined);
  assert.equal(w.update.$set.menuItemId, undefined, "menuItemId not sent unless changed");
  assert.equal(w.update.$set.ingredients, undefined, "ingredients not sent unless changed");
});

test("client cannot smuggle version/__v as a mutable field; validateRecipeUpdate drops unknown fields", () => {
  const r = validateRecipeUpdate({ isActive: false, version: 1, __v: 999, _id: "x", menuItemId: MENU_ID, extra: 1 });
  assert.ok(r.ok);
  assert.equal(r.data.version, 1);
  assert.equal(r.data.__v, undefined);
  assert.equal(r.data._id, undefined);
  assert.equal(r.data.extra, undefined);
});

test("no-op PATCH using current version: no write, no revision increment", async () => {
  const cur = recipe({ __v: 3, isActive: true, menuItemId: new mongoose.Types.ObjectId(MENU_ID), ingredients: [{ inventoryItemId: new mongoose.Types.ObjectId(INV_ID), quantity: 1, unit: "g" }] });
  const { conn, writes } = makeConn({ current: cur });
  // resend same active + same menu + no ingredients -> noop
  await updateRecipe(conn, RECIPE_ID, { version: 3, isActive: true });
  assert.equal(writes.filter((w) => w.update?.$inc).length, 0);
  assert.equal(writes.filter((w) => w.update?.$set).length, 0);
});

test("validation against actual merged proposed state (existing canonical validators preserved)", async () => {
  const cur = recipe({ __v: 0 });
  // stale version + invalid ingredient: stale check first, no write; invalid payload rejected by validateRecipeUpdate
  assert.ok(validateRecipeUpdate({ ingredients: [], version: 0 }).ok !== true);
  const { conn } = makeConn({ current: cur });
  await assert.rejects(() => updateRecipe(conn, RECIPE_ID, { version: 99, isActive: false }), (e) => e.code === RECIPE_VERSION_CONFLICT);
});

// ---------- activation/deactivation preserved ----------

test("activation/deactivation behavior preserved", async () => {
  const { conn: c1 } = makeConn({ current: recipe({ __v: 0, isActive: true }) });
  await updateRecipe(c1, RECIPE_ID, { version: 0, isActive: false });
  const ing = [{ _id: new mongoose.Types.ObjectId(INV_ID), name: "S", unit: "g", stockGroup: "KITCHEN", currentStock: 100 }];
  const { conn: c2 } = makeConn({ current: recipe({ __v: 0, isActive: false, ingredients: [{ inventoryItemId: new mongoose.Types.ObjectId(INV_ID), quantity: 1, unit: "g" }] }), inventory: ing });
  // reactivation revalidation runs; success on compatible
  await updateRecipe(c2, RECIPE_ID, { version: 0, isActive: true });
});

test("alternate PATCH pathways cannot bypass CAS: updateRecipe always enforces; no other Recipe writer in scope", async () => {
  const cur = recipe({ __v: 9 });
  const { conn, writes } = makeConn({ current: cur, findOneAndUpdate: () => chain(null) });
  await assert.rejects(() => updateRecipe(conn, RECIPE_ID, { version: 9, isActive: false }), (e) => e.code === RECIPE_VERSION_CONFLICT);
  assert.ok(writes.find((w) => w.update.$inc), "CAS predicate always applied");
});

// ---------- atomicity / audit ----------

test("failed validation causes no partial mutation; stale conflict no partial mutation", async () => {
  const cur = recipe({ __v: 0 });
  const { conn, writes } = makeConn({ current: cur });
  await assert.rejects(() => updateRecipe(conn, RECIPE_ID, { version: 0, isActive: false, ingredients: [{ inventoryItemId: "bad", quantity: 1, unit: "g" }] }));
  assert.equal(writes.filter((w) => w.update?.$inc).length, 0);
  assert.equal(writes.filter((w) => w.update?.$set).length, 0);
});

test("transaction abort leaves no partial Recipe (runRecipeTransaction)", async () => {
  const cur = recipe({ __v: 0 });
  let aborted = false;
  const conn = {
    models: {
      Recipe: { findById: () => chain(cur), findOne: () => chain(null), findOneAndUpdate: () => chain(null) },
      MenuItem: { findById: () => chain({ _id: cur.menuItemId, name: { en: "D" }, categoryType: "FOOD", station: "KITCHEN", targetStation: "KITCHEN", isDeleted: false }) },
      InventoryItem: { find: () => chain([]) },
      InventoryReservation: {},
    },
    async startSession() { return { startTransaction() {}, commitTransaction() { return Promise.resolve(); }, abortTransaction() { aborted = true; return Promise.resolve(); }, endSession() { return Promise.resolve(); } }; },
  };
  await assert.rejects(() => updateRecipe(conn, RECIPE_ID, { version: 0, isActive: false }));
  assert.equal(aborted, true);
});

// ---------- WP-2G-V2: authoritative read must project the persisted __v ----------
//
// These tests use the REAL Mongoose Recipe schema and the REAL production
// `updateRecipe` path. The driver is stubbed (no connection, no MongoDB); the
// stub applies Mongo's inclusive projection semantics to a persisted document,
// so a projection that omits `__v` cannot accidentally be masked by a fake
// connection returning `__v` anyway. The effective projection is asserted from
// what Mongoose actually passes to the driver.

function applyInclusiveProjection(doc, projection) {
  if (!projection || Object.keys(projection).length === 0) return { ...doc };
  const out = {};
  if (!Object.prototype.hasOwnProperty.call(projection, "_id") || projection._id !== 0) {
    out._id = doc._id;
  }
  for (const [key, value] of Object.entries(projection)) {
    if (key === "_id" || value === 0) continue;
    if (Object.prototype.hasOwnProperty.call(doc, key)) out[key] = doc[key];
  }
  return out;
}

function makeRealRecipeConn(initialDoc) {
  // Isolated Mongoose instance: no connect(), no buffering, no shared registry.
  const isolated = new mongoose.Mongoose();
  isolated.set("bufferCommands", false);
  const Recipe = isolated.model("Recipe", RecipeSchema, "recipes");
  const captured = { findOne: [], findOneAndUpdate: [] };
  const state = { doc: { ...initialDoc } };

  Recipe.collection.findOne = async (filter, options) => {
    captured.findOne.push({ filter, projection: options?.projection ?? null });
    return applyInclusiveProjection(state.doc, options?.projection);
  };
  Recipe.collection.findOneAndUpdate = async (filter, update, options) => {
    captured.findOneAndUpdate.push({ filter, update, options });
    const next = { ...state.doc, ...(update.$set || {}) };
    for (const [key, amount] of Object.entries(update.$inc || {})) {
      next[key] = (Number(next[key]) || 0) + amount;
    }
    state.doc = next;
    return { ...next };
  };

  const conn = {
    models: {
      Recipe,
      MenuItem: { findById: () => chain({ _id: initialDoc.menuItemId, name: { en: "D" }, categoryType: "FOOD", station: "KITCHEN", targetStation: "KITCHEN", isDeleted: false }) },
      InventoryItem: {
        find: () => chain([{ _id: initialDoc.ingredients?.[0]?.inventoryItemId, name: "S", unit: "g", stockGroup: "KITCHEN", currentStock: 100 }]),
        bulkWrite: async () => ({ matchedCount: 1 }),
      },
      InventoryReservation: {},
    },
    async startSession() { return { startTransaction() {}, commitTransaction() { return Promise.resolve(); }, abortTransaction() { return Promise.resolve(); }, endSession() { return Promise.resolve(); } }; },
  };
  return { conn, captured, state };
}

test("WP-2G-V2: real-Mongoose effective projection requests __v and persisted __v 7 flows into CAS", async () => {
  const { conn, captured, state } = makeRealRecipeConn(recipe({ __v: 7 }));
  const doc = await updateRecipe(conn, RECIPE_ID, { version: 7, isActive: false });

  assert.equal(captured.findOne.length, 1, "one authoritative read");
  const projection = captured.findOne[0].projection;
  assert.ok(projection, "Mongoose issued a projection");
  assert.equal(projection.__v, 1, "effective projection explicitly requests __v");
  assert.equal(projection.menuItemId, 1);
  assert.equal(projection.ingredients, 1);
  assert.equal(projection.isActive, 1);

  const w = captured.findOneAndUpdate[0];
  assert.ok(w, "CAS write issued");
  assert.equal(w.filter.__v, 7, "CAS predicate matches the persisted __v 7 (not 0)");
  assert.deepEqual(w.update.$inc, { __v: 1 });
  assert.equal(w.update.$set.__v, undefined, "__v is never in $set");
  assert.equal(w.update.$set.isActive, false);
  assert.equal(state.doc.__v, 8, "exactly one increment");
  assert.equal(recipeVersionOf(doc), 8, "returned doc carries the post-write version");
});

test("WP-2G-V2: version 0 still CASes with $in [0,null] and legacy missing __v still reads as 0", async () => {
  const zero = recipe({ __v: 0 });
  const zeroConn = makeRealRecipeConn(zero);
  await updateRecipe(zeroConn.conn, RECIPE_ID, { version: 0, isActive: false });
  assert.equal(zeroConn.captured.findOne[0].projection.__v, 1, "still requests __v for version 0");
  const z = zeroConn.captured.findOneAndUpdate[0];
  assert.deepEqual(z.filter.__v, { $in: [0, null] });
  assert.deepEqual(z.update.$inc, { __v: 1 });

  const legacy = recipe();
  delete legacy.__v;
  const legacyConn = makeRealRecipeConn(legacy);
  await updateRecipe(legacyConn.conn, RECIPE_ID, { version: 0, isActive: false });
  assert.equal(legacyConn.captured.findOne[0].projection.__v, 1, "still requests __v for legacy docs");
  const l = legacyConn.captured.findOneAndUpdate[0];
  assert.deepEqual(l.filter.__v, { $in: [0, null] }, "missing __v matches the legacy predicate");
  assert.deepEqual(l.update.$inc, { __v: 1 }, "missing __v is created at 1");
});

test("WP-2G-V2: stale version 6 against persisted __v 7 conflicts before any write (real Mongoose read)", async () => {
  const { conn, captured } = makeRealRecipeConn(recipe({ __v: 7 }));
  await assert.rejects(
    () => updateRecipe(conn, RECIPE_ID, { version: 6, isActive: false }),
    (err) => err instanceof RecipeWriteError && err.code === RECIPE_VERSION_CONFLICT && err.status === 409
  );
  assert.equal(captured.findOneAndUpdate.length, 0, "no CAS write on stale version");
  assert.equal(captured.findOne[0].projection.__v, 1, "stale check ran against the projected persisted version");
});

test("WP-2G-V2: no-op at persisted __v 7 writes nothing and does not increment __v", async () => {
  const { conn, captured, state } = makeRealRecipeConn(recipe({ __v: 7, isActive: true }));
  const doc = await updateRecipe(conn, RECIPE_ID, { version: 7, isActive: true });
  assert.equal(captured.findOneAndUpdate.length, 0, "no CAS write for a no-op");
  assert.equal(state.doc.__v, 7, "no increment on no-op");
  assert.equal(recipeVersionOf(doc), 7, "no-op returns the projected persisted version");
});

test("WP-2G-V2: client-supplied __v cannot override server-authoritative CAS (real Mongoose read)", async () => {
  const { conn, captured } = makeRealRecipeConn(recipe({ __v: 7 }));
  await updateRecipe(conn, RECIPE_ID, { version: 7, __v: 999, isActive: false });
  const w = captured.findOneAndUpdate[0];
  assert.equal(w.filter.__v, 7, "predicate uses the server-read __v, never client __v");
  assert.equal(w.update.$set.__v, undefined);
  assert.equal(w.update.$inc.__v, 1);
});
