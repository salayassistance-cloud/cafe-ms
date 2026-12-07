// tests/wp2l-recipe-delete-hardening.test.mjs — WP-2L Recipe DELETE Integrity Hardening (DB-free)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import mongoose from "mongoose";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { deactivateRecipe, RECIPE_DEACTIVATE_AUDIT_REASON } = await import(
  "../lib/recipeWriteService.js"
);
const { validateRecipeDelete } = await import("../lib/recipeValidation.js");
const {
  RECIPE_VERSION_CONFLICT,
  RECIPE_ALREADY_INACTIVE,
  RecipeWriteError,
} = await import("../lib/recipeUnitCoordination.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

const RECIPE_ID = "507f1f77bcf86cd799439012";
const MENU_ID = "507f1f77bcf86cd7994390aa";
const INV_ID = "507f1f77bcf86cd7994390bb";
const STAFF_ID = "507f1f77bcf86cd7994390cc";

function chain(doc) {
  const q = {
    session() {
      return q;
    },
    select() {
      return q;
    },
    lean: async () => doc,
  };
  return q;
}

function makeRecipe(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(RECIPE_ID),
    menuItemId: new mongoose.Types.ObjectId(MENU_ID),
    isActive: true,
    __v: 2,
    ingredients: [{ inventoryItemId: new mongoose.Types.ObjectId(INV_ID), quantity: 1, unit: "g" }],
    ...overrides,
  };
}

function makeConn({ current, findOneAndUpdate, auditCreateError = null } = {}) {
  const writes = [];
  const audits = [];
  const txEvents = [];
  const cur = current === undefined ? makeRecipe() : current;

  const conn = {
    models: {
      Recipe: {
        findById: () => chain(cur),
        findOneAndUpdate: (filter, update, opts) => {
          writes.push({ filter, update, opts });
          if (findOneAndUpdate) return findOneAndUpdate(filter, update, opts);
          return chain({ ...cur, ...(update.$set || {}), __v: (cur.__v ?? 0) + 1 });
        },
      },
      InventoryAudit: {
        create: async (docs, opts) => {
          if (auditCreateError) throw auditCreateError;
          audits.push({ docs, opts });
          return docs;
        },
      },
    },
    async startSession() {
      return {
        startTransaction() {
          txEvents.push("start");
        },
        async commitTransaction() {
          txEvents.push("commit");
        },
        async abortTransaction() {
          txEvents.push("abort");
        },
        async endSession() {
          txEvents.push("end");
        },
      };
    },
  };
  return { conn, writes, audits, txEvents };
}

test("validateRecipeDelete accepts integer version from body or query and rejects invalid/missing", () => {
  assert.deepEqual(validateRecipeDelete({ version: 0 }), { ok: true, data: { version: 0 } });
  assert.deepEqual(validateRecipeDelete({ version: 4 }), { ok: true, data: { version: 4 } });
  assert.deepEqual(
    validateRecipeDelete(null, new URLSearchParams("version=3")),
    { ok: true, data: { version: 3 } }
  );

  assert.equal(validateRecipeDelete(null).code, "RECIPE_VERSION_REQUIRED");
  assert.equal(validateRecipeDelete({}).code, "RECIPE_VERSION_REQUIRED");
  assert.equal(validateRecipeDelete({ version: -1 }).code, "RECIPE_VERSION_INVALID");
  assert.equal(validateRecipeDelete({ version: 1.5 }).code, "RECIPE_VERSION_INVALID");
  assert.equal(validateRecipeDelete({ version: "2" }).code, "RECIPE_VERSION_INVALID");
  assert.equal(validateRecipeDelete({ version: true }).code, "RECIPE_VERSION_INVALID");
  assert.equal(
    validateRecipeDelete(null, new URLSearchParams("version=2abc")).code,
    "RECIPE_VERSION_INVALID"
  );
  assert.ok(validateRecipeDelete(["bad"]).error);
});

test("authorized deactivateRecipe soft-deactivates with CAS __v increment and in-tx audit", async () => {
  const { conn, writes, audits, txEvents } = makeConn({ current: makeRecipe({ __v: 2 }) });

  const doc = await deactivateRecipe(conn, RECIPE_ID, {
    version: 2,
    actor: { staffId: STAFF_ID, role: "MANAGER" },
  });

  assert.equal(doc.isActive, false);
  assert.equal(doc.__v, 3);

  assert.equal(writes.length, 1);
  assert.equal(writes[0].filter._id, RECIPE_ID);
  assert.equal(writes[0].filter.__v, 2);
  assert.deepEqual(writes[0].filter.isActive, { $ne: false });
  assert.equal(writes[0].update.$set.isActive, false);
  assert.deepEqual(writes[0].update.$inc, { __v: 1 });
  assert.ok(writes[0].opts.session, "update must share transaction session");

  assert.equal(audits.length, 1);
  assert.ok(audits[0].opts.session, "audit must share transaction session");
  const auditDoc = audits[0].docs[0];
  assert.equal(auditDoc.action, "ITEM_UPDATED");
  assert.equal(auditDoc.actorRole, "MANAGER");
  assert.equal(String(auditDoc.actorId), STAFF_ID);
  assert.equal(String(auditDoc.correlationId), RECIPE_ID);
  assert.equal(auditDoc.reason, RECIPE_DEACTIVATE_AUDIT_REASON);
  assert.equal(auditDoc.beforeSnapshot.isActive, true);
  assert.equal(auditDoc.beforeSnapshot.version, 2);
  assert.equal(auditDoc.afterSnapshot.isActive, false);
  assert.equal(auditDoc.afterSnapshot.version, 3);

  assert.deepEqual(txEvents, ["start", "commit", "end"]);
});

test("missing Recipe returns 404 with zero writes and zero audits", async () => {
  const { conn, writes, audits, txEvents } = makeConn({ current: null });

  await assert.rejects(
    () => deactivateRecipe(conn, RECIPE_ID, { version: 0, actor: { staffId: STAFF_ID } }),
    (err) => err instanceof RecipeWriteError && err.status === 404
  );

  assert.equal(writes.length, 0);
  assert.equal(audits.length, 0);
  assert.deepEqual(txEvents, ["start", "abort", "end"]);
});

test("stale CAS version is rejected with 409 RECIPE_VERSION_CONFLICT; no write; no audit", async () => {
  const { conn, writes, audits, txEvents } = makeConn({ current: makeRecipe({ __v: 5 }) });

  await assert.rejects(
    () => deactivateRecipe(conn, RECIPE_ID, { version: 4, actor: { staffId: STAFF_ID } }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 409 &&
      err.code === RECIPE_VERSION_CONFLICT
  );

  assert.equal(writes.length, 0);
  assert.equal(audits.length, 0);
  assert.deepEqual(txEvents, ["start", "abort", "end"]);
});

test("concurrent CAS race in findOneAndUpdate returns 409 RECIPE_VERSION_CONFLICT; no audit", async () => {
  const { conn, writes, audits, txEvents } = makeConn({
    current: makeRecipe({ __v: 2 }),
    findOneAndUpdate: () => chain(null), // concurrent writer advanced __v before predicate matched
  });

  await assert.rejects(
    () => deactivateRecipe(conn, RECIPE_ID, { version: 2, actor: { staffId: STAFF_ID } }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 409 &&
      err.code === RECIPE_VERSION_CONFLICT
  );

  assert.equal(writes.length, 1);
  assert.equal(audits.length, 0);
  assert.deepEqual(txEvents, ["start", "abort", "end"]);
});

test("duplicate deactivation on already-inactive Recipe returns 409 RECIPE_ALREADY_INACTIVE; no write; no audit", async () => {
  const { conn, writes, audits, txEvents } = makeConn({
    current: makeRecipe({ isActive: false, __v: 3 }),
  });

  await assert.rejects(
    () => deactivateRecipe(conn, RECIPE_ID, { version: 3, actor: { staffId: STAFF_ID } }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 409 &&
      err.code === RECIPE_ALREADY_INACTIVE
  );

  assert.equal(writes.length, 0);
  assert.equal(audits.length, 0);
  assert.deepEqual(txEvents, ["start", "abort", "end"]);
});

test("audit failure aborts the transaction so un-audited deactivation never commits", async () => {
  const { conn, writes, audits, txEvents } = makeConn({
    current: makeRecipe({ __v: 1 }),
    auditCreateError: new Error("audit write failed"),
  });

  await assert.rejects(
    () => deactivateRecipe(conn, RECIPE_ID, { version: 1, actor: { staffId: STAFF_ID } }),
    (err) =>
      err instanceof RecipeWriteError &&
      err.status === 503 &&
      err.code === "AUDIT_WRITE_FAILED"
  );

  assert.equal(writes.length, 1);
  assert.equal(audits.length, 0);
  assert.deepEqual(txEvents, ["start", "abort", "end"]);
});

test("DELETE route enforces MANAGER auth, validation before service, and never hard-deletes", () => {
  const routeSrc = read("app/api/recipes/[id]/route.js");
  assert.match(routeSrc, /requireAuth\(request,\s*\["MANAGER"\]\)/);
  const validateAt = routeSrc.indexOf("validateRecipeDelete(body, searchParams)");
  const delegateAt = routeSrc.indexOf("await deactivateRecipe(conn, sid");
  assert.ok(validateAt > -1, "deleteHandler must call validateRecipeDelete");
  assert.ok(delegateAt > validateAt, "validation must precede deactivateRecipe");
  assert.equal(routeSrc.includes("deleteOne"), false);
  assert.equal(routeSrc.includes("findByIdAndDelete"), false);

  const uiSrc = read("app/components/InventoryUI.jsx");
  assert.match(uiSrc, /handleDeactivateRecipe[\s\S]*body:\s*JSON\.stringify\(\{\s*version\s*\}\)/);
});
