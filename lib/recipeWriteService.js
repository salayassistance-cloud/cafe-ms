// recipeWriteService.js — transactional Recipe create/update (OBS-3 Option 2).
//
// The routes keep authentication, request parsing, pure payload validation and
// response serialization. Everything that must share a MongoDB transaction
// lives here so the replica-set harness can exercise the exact production
// operation.
//
// Critical invariant: every InventoryItem used for Recipe validation is read
// with the SAME session that later increments its `unitRevision`. A
// pre-transaction read followed by an in-transaction increment does not close
// the race, because the transaction snapshot may already contain the new unit.

import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getRecipeModel, RECIPE_TYPES } from "@/lib/models/Recipe";
import {
  RECIPE_MENU_ITEM_NOT_FOUND,
  isRecipeReactivation,
  recipeIngredientTupleKey,
  requiresStockAreaRevalidation,
  validateRecipeIngredientUnits,
  validateRecipeStockArea,
} from "@/lib/recipeStockArea";
import {
  RECIPE_COMMIT_UNKNOWN,
  RECIPE_UNIT_CHANGED,
  INVENTORY_ITEM_CHANGED,
  RecipeWriteError,
  buildUnitRevisionWrites,
  collectAffectedInventoryItemIds,
  shouldCoordinateRecipeWrite,
  RECIPE_VERSION_CONFLICT,
  RECIPE_ALREADY_INACTIVE,
} from "@/lib/recipeUnitCoordination";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import {
  isTransientTransactionError,
  isUnknownCommitResult,
  runInTransaction,
} from "@/lib/transactionRunner";
import { normalizePolicyVersion, policyVersionFilter } from "@/lib/inventoryPolicyVersionService";

// WP-2G (BONO-AUD-06): document-level Recipe version uses Mongoose's existing
// `__v` versionKey (no new schema field, no migration/backfill). Legacy missing
// or null versions are treated as 0; invalid versions are rejected. CAS is
// enforced in the `findOneAndUpdate` predicate + `$inc`, not merely in JS.
export function recipeVersionOf(doc) {
  return normalizePolicyVersion(doc?.__v ?? doc?.version ?? null);
}

function isValidRecipeVersionInput(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return false;
  return Number.isFinite(value);
}

export function recipeVersionFilter(expected) {
  return policyVersionFilter(normalizePolicyVersion(expected));
}

function isDuplicateKeyError(err) {
  return (
    !!err &&
    (err.code === 11000 ||
      err?.cause?.code === 11000 ||
      err?.originalError?.code === 11000)
  );
}

export function runRecipeTransaction(conn, fn) {
  return runInTransaction(conn, fn, {
    makeUnavailableError: (message, status, code) =>
      new RecipeWriteError(message, status, code),
  }).catch((err) => {
    // Never retry a duplicate key or a business error: only the runner decides
    // retries, and it already stopped. Map the post-retry outcomes below.
    if (isDuplicateKeyError(err)) {
      throw new RecipeWriteError("Recipe for this menu item already exists", 409);
    }
    if (isUnknownCommitResult(err)) {
      throw new RecipeWriteError(
        "Recipe write could not be confirmed. Reload before retrying.",
        409,
        RECIPE_COMMIT_UNKNOWN
      );
    }
    if (isTransientTransactionError(err)) {
      throw new RecipeWriteError(
        "Inventory units changed while saving the recipe. Reload and retry.",
        409,
        RECIPE_UNIT_CHANGED
      );
    }
    throw err;
  });
}

// Shared coordination write. Runs inside the recipe transaction, after all
// validation and after the Recipe write. Sorted + ordered + no timestamps:
// this is a coordination touch, not a business edit of the item.
export async function writeUnitRevisions(InventoryItem, plan, session) {
  if (!plan.participate || plan.ids.length === 0) return;
  const writes = buildUnitRevisionWrites(plan.ids);
  const result = await InventoryItem.bulkWrite(writes, {
    session,
    ordered: true,
    timestamps: false,
  });
  const matched = Number(result?.matchedCount ?? 0);
  if (matched !== writes.length) {
    // Validation already loaded these items in this snapshot. A no-match means
    // a concurrent delete/direct write; abort rather than commit a Recipe that
    // references a document we could not coordinate.
    throw new RecipeWriteError(
      "Inventory item changed concurrently. Reload and retry.",
      409,
      INVENTORY_ITEM_CHANGED
    );
  }
}

/**
 * Create an active Recipe (POST /api/recipes).
 * `data` is the output of validateRecipeCreate: { menuItemId, ingredients }.
 * Returns the created document plus the authoritative docs loaded for the
 * response serializer, preserving the previous response shape.
 */
export async function createRecipe(conn, data) {
  return runRecipeTransaction(conn, async (session) => {
    const Recipe = getRecipeModel(conn);
    const MenuItem = getMenuItemModel(conn);
    const InventoryItem = getInventoryItemModel(conn);

    const menuDoc = await MenuItem.findById(data.menuItemId)
      .select("_id name category categoryType station targetStation isDeleted")
      .session(session)
      .lean();
    if (!menuDoc || menuDoc.isDeleted === true) throw new RecipeWriteError("Menu item not found", 404);

    // Deduplicate for the query/coordination; keep the original raw-count check
    // below so duplicate ingredient rows still fail exactly as before.
    const invIds = collectAffectedInventoryItemIds(data.ingredients);
    const invDocs = invIds.length
      ? await InventoryItem.find({ _id: { $in: invIds } })
          .select("name category unit stockGroup stockAccess currentStock status")
          .session(session)
          .lean()
      : [];
    if (invDocs.length !== data.ingredients.length) {
      throw new RecipeWriteError("One or more inventory items not found", 404);
    }

    const invUnitMap = new Map(
      invDocs.map((d) => [String(d._id), String(d.unit || "").trim().toLowerCase()])
    );
    for (const ingredient of data.ingredients) {
      const expectedUnit = invUnitMap.get(String(ingredient.inventoryItemId)) || "";
      const ingredientUnit = String(ingredient.unit || "").trim().toLowerCase();
      if (expectedUnit && ingredientUnit !== expectedUnit) {
        const itemDoc = invDocs.find(
          (d) => String(d._id) === String(ingredient.inventoryItemId)
        );
        const invName = itemDoc?.name || ingredient.inventoryItemId;
        throw new RecipeWriteError(
          `Unit mismatch for ingredient "${invName}": recipe unit "${ingredient.unit}" does not match inventory unit "${itemDoc?.unit}"`,
          400
        );
      }
    }

    const invById = new Map(invDocs.map((d) => [String(d._id), d]));
    const stockArea = validateRecipeStockArea({
      menuItem: menuDoc,
      ingredients: data.ingredients,
      inventoryById: invById,
    });
    if (!stockArea.ok) {
      throw new RecipeWriteError(stockArea.error, 400, stockArea.code);
    }

    const existing = await Recipe.findOne({ menuItemId: data.menuItemId })
      .session(session)
      .lean();
    if (existing) throw new RecipeWriteError("Recipe for this menu item already exists", 409);

    const doc = new Recipe(data);
    await doc.save({ session });

    // createRecipe's payload cannot set isActive (validateRecipeCreate drops
    // it), so every created Recipe is active and always participates.
    const plan = shouldCoordinateRecipeWrite({
      isCreate: true,
      nextIngredients: data.ingredients,
    });
    await writeUnitRevisions(InventoryItem, plan, session);

    return { doc, menuDoc, invDocs };
  });
}

/**
 * Update a Recipe (PATCH /api/recipes/[id]).
 * `data` is the output of validateRecipeUpdate and contains only menuItemId,
 * ingredients and/or isActive. Returns the updated document.
 *
 * M-1 stock-area compatibility and OBS-3b reactivation unit validation are
 * preserved verbatim; the only difference is that every read is session-bound.
 */
export async function updateRecipe(conn, recipeId, data) {
  return runRecipeTransaction(conn, async (session) => {
    const Recipe = getRecipeModel(conn);
    const MenuItem = getMenuItemModel(conn);
    const InventoryItem = getInventoryItemModel(conn);

    const changesIngredients = data.ingredients != null;
    const changesMenu = data.menuItemId != null;
    const activating = data.isActive === true;
    void activating;

    // WP-2G: always load the authoritative persisted Recipe (incl. __v) for
    // merged-state validation + CAS; a stale request can never validate against
    // a phantom document.
    const current = await Recipe.findById(recipeId)
      .select("menuItemId ingredients isActive type __v")
      .session(session)
      .lean();
    if (!current) throw new RecipeWriteError("Recipe not found", 404);
    const currentVersion = recipeVersionOf(current);

    // Client version is strictly validated; it cannot bypass CAS. The route
    // requires it (`validateRecipeUpdate`); direct service callers that omit it
    // fall back to the just-read current version (still CAS-checked in the DB
    // predicate) so existing canonical callers remain safe.
    const expectedVersion = data.version ?? currentVersion;
    if (!isValidRecipeVersionInput(expectedVersion)) {
      throw new RecipeWriteError("A valid integer `version` is required to update a Recipe", 400, "RECIPE_VERSION_INVALID");
    }
    if (expectedVersion !== currentVersion) {
      // Fast-fail; the DB predicate below remains authoritative for the race.
      throw new RecipeWriteError("Recipe has changed since you opened it. Reload and retry.", 409, RECIPE_VERSION_CONFLICT);
    }

    let menuDoc = null;
    if (changesMenu) {
      menuDoc = await MenuItem.findById(data.menuItemId)
        .select("_id name category categoryType station targetStation isDeleted")
        .session(session)
        .lean();
      if (!menuDoc || menuDoc.isDeleted === true) throw new RecipeWriteError("Menu item not found", 404);
      const duplicate = await Recipe.findOne({
        menuItemId: data.menuItemId,
        _id: { $ne: recipeId },
      })
        .session(session)
        .lean();
      if (duplicate) {
        throw new RecipeWriteError("Recipe for this menu item already exists", 409);
      }
    }

    let invDocs = null;
    if (changesIngredients) {
      const invIds = collectAffectedInventoryItemIds(data.ingredients);
      invDocs = invIds.length
        ? await InventoryItem.find({ _id: { $in: invIds } })
            .select("name unit stockGroup stockAccess")
            .session(session)
            .lean()
        : [];
      if (invDocs.length !== data.ingredients.length) {
        throw new RecipeWriteError("One or more inventory items not found", 404);
      }
      const invUnitMap = new Map(
        invDocs.map((d) => [String(d._id), String(d.unit || "").trim().toLowerCase()])
      );
      for (const ingredient of data.ingredients) {
        const expectedUnit = invUnitMap.get(String(ingredient.inventoryItemId)) || "";
        const ingredientUnit = String(ingredient.unit || "").trim().toLowerCase();
        if (expectedUnit && ingredientUnit !== expectedUnit) {
          const itemDoc = invDocs.find(
            (d) => String(d._id) === String(ingredient.inventoryItemId)
          );
          const invName = itemDoc?.name || ingredient.inventoryItemId;
          throw new RecipeWriteError(
            `Unit mismatch for ingredient "${invName}": recipe unit "${ingredient.unit}" does not match inventory unit "${itemDoc?.unit}"`,
            400
          );
        }
      }
    }

    const needsCompatibility = requiresStockAreaRevalidation(current, data);
    if (needsCompatibility) {
      if (!menuDoc) {
        if (!current?.menuItemId) {
          throw new RecipeWriteError(
            "Recipe has no menu item; stock-area compatibility cannot be validated",
            400,
            RECIPE_MENU_ITEM_NOT_FOUND
          );
        }
        menuDoc = await MenuItem.findById(current.menuItemId)
          .select("_id name category categoryType station targetStation isDeleted")
          .session(session)
          .lean();
        if (!menuDoc || menuDoc.isDeleted === true) throw new RecipeWriteError("Menu item not found", 404);
      }

      const ingredientsForCheck = changesIngredients
        ? data.ingredients
        : current.ingredients || [];
      if (!invDocs) {
        const invIds = collectAffectedInventoryItemIds(ingredientsForCheck);
        invDocs = invIds.length
          ? await InventoryItem.find({ _id: { $in: invIds } })
              .select("name unit stockGroup stockAccess")
              .session(session)
              .lean()
          : [];
      }

      const invById = new Map(invDocs.map((d) => [String(d._id), d]));
      const stockArea = validateRecipeStockArea({
        menuItem: menuDoc,
        ingredients: ingredientsForCheck,
        inventoryById: invById,
      });
      if (!stockArea.ok) {
        throw new RecipeWriteError(stockArea.error, 400, stockArea.code);
      }

      // OBS-3b: preserved exactly — reactivation revalidates the effective
      // stored rows against the authoritative units loaded in this session.
      if (isRecipeReactivation(current, data)) {
        const unitCompat = validateRecipeIngredientUnits({
          ingredients: ingredientsForCheck,
          inventoryById: invById,
        });
        if (!unitCompat.ok) {
          throw new RecipeWriteError(unitCompat.error, 400, unitCompat.code);
        }
      }
    }

    // Decide participation before the write; validation has fully passed.
    // An ingredient PATCH that resends the stored tuple (the same rule
    // requiresStockAreaRevalidation uses) is a no-op and does not touch the
    // coordination token or conflict with concurrent unit changes.
    const ingredientsChanged =
      changesIngredients &&
      recipeIngredientTupleKey(data.ingredients) !== recipeIngredientTupleKey(current?.ingredients);
    const plan = shouldCoordinateRecipeWrite({
      current,
      nextIsActive: data.isActive,
      changesIngredients: ingredientsChanged,
      nextIngredients: data.ingredients ?? null,
    });

    const effectiveType = data.type !== undefined ? data.type : (current.type ?? null);
    const effectiveIngredientList = changesIngredients
      ? data.ingredients
      : current.ingredients || [];
    if (
      effectiveType === RECIPE_TYPES.DIRECT_ITEM &&
      effectiveIngredientList.length !== 1
    ) {
      throw new RecipeWriteError(
        "DIRECT_ITEM recipe must have exactly one ingredient",
        400,
        "DIRECT_ITEM_REQUIRES_SINGLE_INGREDIENT"
      );
    }

    // WP-2G: build a minimal partial $set (no destructive full replacement);
    // server-controlled fields are never taken from the client. `version` is
    // consumed as CAS input, never written from the body.
    const updateSet = {};
    if (changesMenu && String(data.menuItemId) !== String(current.menuItemId || "")) {
      updateSet.menuItemId = data.menuItemId;
    }
    if (data.type !== undefined && data.type !== (current.type ?? null)) {
      updateSet.type = data.type;
    }
    if (ingredientsChanged) updateSet.ingredients = data.ingredients;
    if (data.isActive !== undefined && data.isActive !== (current.isActive !== false)) {
      updateSet.isActive = data.isActive;
    }
    const noop = Object.keys(updateSet).length === 0;

    if (noop) {
      // True no-op using the current version: no write, no revision increment,
      // no audit. Stale version was already rejected above.
      return current;
    }

    // Authoritative document-level CAS in the DB predicate + `$inc __v`.
    // A concurrent writer that advances __v makes this match nothing ->
    // typed RECIPE_VERSION_CONFLICT; nothing partial is written.
    const doc = await Recipe.findOneAndUpdate(
      { _id: recipeId, __v: recipeVersionFilter(currentVersion) },
      { $set: { ...updateSet, updatedAt: new Date() }, $inc: { __v: 1 } },
      { returnDocument: 'after', runValidators: true, session }
    ).lean();
    if (!doc) throw new RecipeWriteError("Recipe has changed since you opened it. Reload and retry.", 409, RECIPE_VERSION_CONFLICT);

    await writeUnitRevisions(InventoryItem, plan, session);
    return doc;
  });
}

export const RECIPE_DEACTIVATE_AUDIT_REASON = "RECIPE_DEACTIVATED";

/**
 * Soft-deactivate a Recipe (DELETE /api/recipes/[id]).
 * Runs inside a MongoDB transaction with WP-2G document-level CAS (`__v`),
 * duplicate-deactivation rejection (`RECIPE_ALREADY_INACTIVE`), and durable
 * in-transaction `InventoryAudit` recording. Preserves historical Order
 * `inventoryRecipeSnapshot` records by never hard-deleting.
 */
export async function deactivateRecipe(conn, recipeId, { version, actor } = {}) {
  return runRecipeTransaction(conn, async (session) => {
    const Recipe = getRecipeModel(conn);

    const current = await Recipe.findById(recipeId)
      .select("menuItemId ingredients isActive type __v")
      .session(session)
      .lean();
    if (!current) throw new RecipeWriteError("Recipe not found", 404);

    const currentVersion = recipeVersionOf(current);
    const expectedVersion = version ?? currentVersion;
    if (!isValidRecipeVersionInput(expectedVersion)) {
      throw new RecipeWriteError(
        "A valid integer `version` is required to deactivate a Recipe",
        400,
        "RECIPE_VERSION_INVALID"
      );
    }
    if (expectedVersion !== currentVersion) {
      throw new RecipeWriteError(
        "Recipe has changed since you opened it. Reload and retry.",
        409,
        RECIPE_VERSION_CONFLICT
      );
    }
    if (current.isActive === false) {
      throw new RecipeWriteError(
        "Recipe is already inactive.",
        409,
        RECIPE_ALREADY_INACTIVE
      );
    }

    const doc = await Recipe.findOneAndUpdate(
      {
        _id: recipeId,
        __v: recipeVersionFilter(currentVersion),
        isActive: { $ne: false },
      },
      { $set: { isActive: false, updatedAt: new Date() }, $inc: { __v: 1 } },
      { returnDocument: "after", runValidators: true, session }
    ).lean();

    if (!doc) {
      throw new RecipeWriteError(
        "Recipe has changed since you opened it. Reload and retry.",
        409,
        RECIPE_VERSION_CONFLICT
      );
    }

    const auditItemId = String(current.menuItemId || recipeId);
    try {
      await createInventoryAudit(
        conn,
        {
          itemId: auditItemId,
          action: "ITEM_UPDATED",
          actorId: actor?.staffId ? String(actor.staffId) : null,
          actorRole: "MANAGER",
          correlationId: String(recipeId),
          reason: RECIPE_DEACTIVATE_AUDIT_REASON,
          beforeSnapshot: {
            recipeId: String(recipeId),
            menuItemId: String(current.menuItemId || ""),
            isActive: current.isActive !== false,
            version: currentVersion,
          },
          afterSnapshot: {
            recipeId: String(recipeId),
            menuItemId: String(doc.menuItemId || ""),
            isActive: false,
            version: recipeVersionOf(doc),
          },
        },
        { session }
      );
    } catch (err) {
      throw new RecipeWriteError(
        err?.message ? `Failed to record recipe deactivation audit: ${String(err.message).slice(0, 120)}` : "Failed to record recipe deactivation audit",
        503,
        "AUDIT_WRITE_FAILED"
      );
    }

    return doc;
  });
}
