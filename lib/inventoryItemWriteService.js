// inventoryItemWriteService.js — transactional InventoryItem PATCH (OBS-3).
//
// Extracted from app/api/inventory/items/[id]/route.js so the replica-set
// harness exercises the exact production operation. The route keeps auth,
// request parsing, payload validation and response serialization.
//
// Transaction boundary (one session, one transaction, bounded retry):
//   read before-snapshot → ExtraItem/active-Recipe D2 guards → guarded
//   InventoryItem write (+ `unitRevision` increment when the unit changes) →
//   ITEM_UPDATED / COST_UPDATED audits → commit.
//
// `unitRevision` is a write-conflict token only: it is incremented in the same
// update that changes `unit`, which makes a concurrent Recipe transaction
// conflict on the same document instead of validating a stale unit. The unit
// itself is never rewritten by Recipe coordination.

import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getExtraItemModel } from "@/lib/models/ExtraItem";
import { getRecipeModel } from "@/lib/models/Recipe";
import { getInventoryReservationModel } from "@/lib/models/InventoryReservation";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import {
  evaluateInventoryUnitChange,
  evaluateInventoryStockGroupChange,
  evaluateInventoryAccessAndGroupChange,
  evaluateInventoryReservationCompatibility,
  ACTIVE_RESERVATION_HOLD_STATUSES,
  unitTextChanged,
  stockGroupChanged,
  stockAccessChanged,
  STOCK_ACCESS_INELIGIBLE_CODE,
} from "@/lib/inventoryValidation";
import { STOCK_ACCESS, normalizeStockAccess } from "@/lib/inventoryCategories";
import { RECIPE_ACTIVE_FILTER } from "@/lib/inventoryReservationRules";
import {
  INVENTORY_COMMIT_UNKNOWN,
  INVENTORY_ITEM_CHANGED,
  InventoryItemWriteError,
} from "@/lib/recipeUnitCoordination";
import {
  isTransientTransactionError,
  isUnknownCommitResult,
  runInTransaction,
} from "@/lib/transactionRunner";

function runItemTransaction(conn, fn) {
  return runInTransaction(conn, fn, {
    makeUnavailableError: (message, status, code) =>
      new InventoryItemWriteError(message, status, code),
  }).catch((err) => {
    // The runner already stopped retrying. Map post-retry outcomes only.
    if (isUnknownCommitResult(err)) {
      throw new InventoryItemWriteError(
        "Inventory item write could not be confirmed. Reload before retrying.",
        409,
        INVENTORY_COMMIT_UNKNOWN
      );
    }
    if (isTransientTransactionError(err)) {
      throw new InventoryItemWriteError(
        "Inventory item changed while saving. Reload and retry.",
        409,
        INVENTORY_ITEM_CHANGED
      );
    }
    throw err;
  });
}

function snapshotOf(doc) {
  return {
    name: doc.name,
    category: doc.category,
    stockGroup: doc.stockGroup || null,
    stockAccess: normalizeStockAccess(doc.stockAccess),
    unit: doc.unit,
    currentStock: Number(doc.currentStock) || 0,
    minimumStock: Number(doc.minimumStock) || 0,
    cost: Number(doc.cost) || 0,
    status: doc.status,
    supplier: doc.supplier ? String(doc.supplier) : null,
  };
}

/**
 * Update one InventoryItem (PATCH /api/inventory/items/[id]).
 *
 * @param {object} conn mongoose connection
 * @param {{ itemId: string, data: object, actor: { staffId?: string|null, role?: string|null } }} input
 *   `data` is the output of validateInventoryItemUpdate.
 * @returns {Promise<object>} the updated lean document
 */
export async function updateInventoryItem(conn, { itemId, data, actor = {} }) {
  return runItemTransaction(conn, async (session) => {
    const InventoryItem = getInventoryItemModel(conn);

    // Capture before snapshot for audit (inside transaction for consistency)
    const beforeDoc = await InventoryItem.findById(itemId).session(session).lean();
    if (!beforeDoc) throw new InventoryItemWriteError("Inventory item not found", 404);

    // D2: the stock unit is the contract between held reservation rows, the
    // Extra Items that wrap this stock item, and every active Recipe that
    // consumes it. Reject a unit change while stock is reserved by an active
    // order, while any Extra Item references this item, or while an active
    // Recipe uses it. Nothing is converted or guessed: the write is blocked
    // with 409 and the audit trail is left untouched because the item is not
    // updated.
    const nextUnit = data.unit;
    const unitChanged = unitTextChanged(beforeDoc.unit, nextUnit);
    if (unitChanged) {
      const ExtraItem = getExtraItemModel(conn);
      const extraItemLinked = !!(await ExtraItem.exists({
        inventoryItemId: itemId,
      }).session(session));
      const Recipe = getRecipeModel(conn);
      // Missing `isActive` is a legacy active recipe; only an explicit false is
      // inactive. RECIPE_ACTIVE_FILTER is the same rule deduction selection
      // uses (lib/inventoryReservationRules.js), so the two cannot drift.
      const recipeLinked = !!(await Recipe.exists({
        "ingredients.inventoryItemId": itemId,
        ...RECIPE_ACTIVE_FILTER,
      }).session(session));
      const unitChange = evaluateInventoryUnitChange({
        currentUnit: beforeDoc.unit,
        nextUnit,
        reservedStock: beforeDoc.reservedStock,
        extraItemLinked,
        recipeLinked,
      });
      if (unitChange.blocked) {
        throw new InventoryItemWriteError(
          "Unit change blocked: stock is reserved by an active order, used by an Extra Item, or used by an active Recipe",
          409,
          unitChange.code
        );
      }
    }

    // WP-2A / WP-SHARED-STOCK-3: stockGroup & stockAccess reclassification safeguard.
    // An active Recipe can only consume inventory allowed for its MenuItem station:
    // OWN_STATION requires matching stockGroup; SHARED allows KITCHEN, BARISTA, JEBENA.
    // Downgrading SHARED -> OWN_STATION or changing stockGroup must not invalidate
    // any active Recipe referencing this item.
    const nextStockGroup = data.stockGroup;
    const nextStockAccess = data.stockAccess;
    const isStockGroupChanged = stockGroupChanged(beforeDoc.stockGroup, nextStockGroup);
    const isStockAccessChanged = stockAccessChanged(beforeDoc.stockAccess, nextStockAccess);

    if (isStockGroupChanged || isStockAccessChanged) {
      let activeExtraItemLinked = false;
      if (isStockGroupChanged) {
        const ExtraItem = getExtraItemModel(conn);
        activeExtraItemLinked = !!(await ExtraItem.exists({
          inventoryItemId: itemId,
          isAvailable: { $ne: false },
        }).session(session));
      }

      const Recipe = getRecipeModel(conn);
      const activeRecipes = await Recipe.find({
        "ingredients.inventoryItemId": itemId,
        ...RECIPE_ACTIVE_FILTER,
      })
        .select("menuItemId ingredients")
        .session(session)
        .lean();

      let recipesWithMenu = [];
      if (activeRecipes.length > 0) {
        const menuIds = [...new Set(activeRecipes.map((r) => String(r.menuItemId)).filter(Boolean))];
        const MenuItem = getMenuItemModel(conn);
        const menuItems = menuIds.length
          ? await MenuItem.find({ _id: { $in: menuIds }, isDeleted: { $ne: true } })
              .select("_id name targetStation station categoryType isDeleted")
              .session(session)
              .lean()
          : [];
        const menuMap = new Map(menuItems.map((m) => [String(m._id), m]));

        recipesWithMenu = activeRecipes.map((r) => ({
          ...r,
          menuItem: menuMap.get(String(r.menuItemId)) || null,
        }));
      }

      const effectiveCurrentAccess = normalizeStockAccess(beforeDoc.stockAccess);
      const effectiveNextAccess =
        nextStockAccess !== undefined ? normalizeStockAccess(nextStockAccess) : effectiveCurrentAccess;
      const useLegacyStockGroupOnly =
        isStockGroupChanged &&
        !isStockAccessChanged &&
        effectiveCurrentAccess === STOCK_ACCESS.OWN_STATION &&
        effectiveNextAccess === STOCK_ACCESS.OWN_STATION;

      const stockGroupDecision = useLegacyStockGroupOnly
        ? evaluateInventoryStockGroupChange({
            currentStockGroup: beforeDoc.stockGroup,
            nextStockGroup,
            activeRecipes: recipesWithMenu,
            activeExtraItemLinked,
          })
        : evaluateInventoryAccessAndGroupChange({
            currentStockGroup: beforeDoc.stockGroup,
            nextStockGroup,
            currentStockAccess: beforeDoc.stockAccess,
            nextStockAccess,
            activeRecipes: recipesWithMenu,
            activeExtraItemLinked,
          });

      if (stockGroupDecision.blocked) {
        const status =
          stockGroupDecision.code === STOCK_ACCESS_INELIGIBLE_CODE ? 400 : 409;
        throw new InventoryItemWriteError(
          stockGroupDecision.error,
          status,
          stockGroupDecision.code
        );
      }

      // WP-SHARED-STOCK-3B: active reservation hold protection.
      // Downgrade or stockGroup reassignment must not invalidate an existing
      // active hold (RESERVED / CONSUMING with reservedQuantity > 0).
      const Reservation = getInventoryReservationModel(conn);
      const activeReservations = await Reservation.find({
        "items.inventoryItemId": itemId,
        status: { $in: ACTIVE_RESERVATION_HOLD_STATUSES },
      })
        .select("_id status items.inventoryItemId items.consumingStation items.reservedQuantity")
        .session(session)
        .lean();

      const reservationDecision = evaluateInventoryReservationCompatibility({
        itemId,
        nextStockGroup: nextStockGroup !== undefined ? nextStockGroup : beforeDoc.stockGroup ?? null,
        nextStockAccess: effectiveNextAccess,
        activeReservations,
      });

      if (reservationDecision.blocked) {
        throw new InventoryItemWriteError(
          reservationDecision.error,
          409,
          reservationDecision.code
        );
      }
    }

    // Defensive predicate: when unit, stockGroup, or stockAccess changes, the update only
    // applies to the exact values that were validated. A direct/out-of-band write (or a
    // concurrent change) turns into a stable 409 instead of an overwrite.
    // Including reservedStock on stockGroup/stockAccess changes serializes with concurrent
    // reserveStock() updates on the same InventoryItem document.
    const filter = unitChanged
      ? { _id: itemId, unit: beforeDoc.unit ?? null }
      : { _id: itemId };
    if (isStockGroupChanged) {
      filter.stockGroup = beforeDoc.stockGroup ?? null;
    }
    const andClauses = [];
    if (isStockAccessChanged) {
      if (beforeDoc.stockAccess == null) {
        andClauses.push({
          $or: [
            { stockAccess: null },
            { stockAccess: { $exists: false } },
            { stockAccess: "OWN_STATION" },
          ],
        });
      } else {
        filter.stockAccess = beforeDoc.stockAccess;
      }
    }
    if (isStockGroupChanged || isStockAccessChanged) {
      if (beforeDoc.reservedStock != null) {
        filter.reservedStock = beforeDoc.reservedStock;
      } else {
        andClauses.push({
          $or: [
            { reservedStock: 0 },
            { reservedStock: null },
            { reservedStock: { $exists: false } },
          ],
        });
      }
    }
    if (andClauses.length === 1) {
      Object.assign(filter, andClauses[0]);
    } else if (andClauses.length > 1) {
      filter.$and = andClauses;
    }

    const bumpsRevision = unitChanged || isStockGroupChanged || isStockAccessChanged;
    const update = bumpsRevision
      ? { $set: { ...data, updatedAt: new Date() }, $inc: { unitRevision: 1 } }
      : { $set: { ...data, updatedAt: new Date() } };

    const doc = await InventoryItem.findOneAndUpdate(filter, update, {
      returnDocument: 'after',
      runValidators: true,
      session,
    }).lean();
    if (!doc) {
      throw new InventoryItemWriteError(
        "Inventory item changed while saving. Reload and retry.",
        409,
        INVENTORY_ITEM_CHANGED
      );
    }

    // H7.2 audit trail — via shared service (actor from session, atomic)
    // H7.3 cost history — via COST_UPDATED when persisted cost actually changes
    const changedFields = Object.keys(data);
    const reason = `Updated ${changedFields.join(", ")}`;
    await createInventoryAudit(
      conn,
      {
        itemId: String(doc._id),
        action: "ITEM_UPDATED",
        actorId: actor.staffId || null,
        actorRole: actor.role || null,
        quantityDelta: null,
        beforeStock: Number(beforeDoc.currentStock) || 0,
        afterStock: Number(doc.currentStock) || 0,
        reason: reason.slice(0, 500),
        correlationId: null,
        beforeSnapshot: snapshotOf(beforeDoc),
        afterSnapshot: snapshotOf(doc),
      },
      { session }
    );

    // H7.3: record explicit cost change only when persisted cost differs
    // (rounded to 2 decimals per validation)
    const oldCostRaw = beforeDoc.cost;
    const newCostRaw = doc.cost;
    const oldCost = oldCostRaw != null ? Math.round(Number(oldCostRaw) * 100) / 100 : 0;
    const newCost = newCostRaw != null ? Math.round(Number(newCostRaw) * 100) / 100 : 0;
    const costChanged = Number.isFinite(oldCost) && Number.isFinite(newCost) && oldCost !== newCost;
    if (costChanged) {
      await createInventoryAudit(
        conn,
        {
          itemId: String(doc._id),
          action: "COST_UPDATED",
          actorId: actor.staffId || null,
          actorRole: actor.role || null,
          oldCost: oldCost,
          newCost: newCost,
          reason: `Cost updated from ${oldCost} to ${newCost}`.slice(0, 500),
          correlationId: null,
          beforeSnapshot: null,
          afterSnapshot: null,
        },
        { session }
      );
    }

    return doc;
  });
}
