// directStockService.js — WP-2T canonical DIRECT_ITEM provisioning & configuration.
//
// Preserves BONO's domain separation:
//   MenuItem        = sellable product catalog entry
//   InventoryItem   = sole authoritative stock identity, balance & ledger
//   Recipe(DIRECT_ITEM) = 1:1 deduction mapping between MenuItem and InventoryItem
//
// All reads, InventoryItem provisioning, InventoryAudit, StockMovement(Initial),
// Recipe creation/CAS-update, and InventoryItem.unitRevision coordination share
// one MongoDB transaction via `runRecipeTransaction`.

import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getRecipeModel, RECIPE_TYPES } from "@/lib/models/Recipe";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import { INVENTORY_POLICY, resolveInventoryPolicy } from "@/lib/inventoryPolicy";
import { resolveMenuItemStation, normalizeStation } from "@/lib/menuStation";
import { STOCK_GROUP, STOCK_GROUP_LABELS, stockGroupForStation } from "@/lib/inventoryCategories";
import { INVENTORY_STORE, createDefaultStoreBalances } from "@/lib/inventoryStores";
import { deriveInventoryStatus } from "@/lib/inventoryStatus";
import { sameUnit } from "@/lib/inventoryReservationRules";
import { displayName, getLocalizedSingleString } from "@/lib/displayName";
import { validateRecipeStockArea } from "@/lib/recipeStockArea";
import {
  RecipeWriteError,
  RECIPE_VERSION_CONFLICT,
  shouldCoordinateRecipeWrite,
} from "@/lib/recipeUnitCoordination";
import {
  recipeVersionOf,
  recipeVersionFilter,
  runRecipeTransaction,
  writeUnitRevisions,
} from "@/lib/recipeWriteService";

export const DIRECT_ITEM_REQUIRES_TRACKED_POLICY = "DIRECT_ITEM_REQUIRES_TRACKED_POLICY";
export const DIRECT_ITEM_EXISTING_RECIPE_CONFLICT = "DIRECT_ITEM_EXISTING_RECIPE_CONFLICT";
export const DIRECT_ITEM_UNIT_MISMATCH = "DIRECT_ITEM_UNIT_MISMATCH";
export const DIRECT_ITEM_LINK_IMMUTABLE = "DIRECT_ITEM_LINK_IMMUTABLE";
export const DIRECT_ITEM_CORRUPT_LINK = "DIRECT_ITEM_CORRUPT_LINK";

function deriveInventoryName(menuDoc) {
  const raw = displayName(menuDoc?.name, "en") || getLocalizedSingleString(menuDoc?.name) || "";
  const cleaned = String(raw).trim().slice(0, 100);
  return cleaned || `Direct Item ${String(menuDoc?._id || "")}`.slice(0, 100);
}

/**
 * Provision or configure a canonical DIRECT_ITEM MenuItem <-> InventoryItem mapping.
 *
 * @param {object} conn Mongoose connection
 * @param {{
 *   menuItemId: string,
 *   unit: string,
 *   quantityPerSale?: number,
 *   initialStock?: number,
 *   minimumStock?: number,
 *   cost?: number,
 *   inventoryItemId?: string|null,
 *   version?: number|null,
 * }} data Validated output from `validateDirectStockConfig`
 * @param {{ actor?: { staffId?: string|null, role?: string|null } }} [options]
 * @returns {Promise<{
 *   recipeDoc: object,
 *   menuDoc: object,
 *   invDoc: object,
 *   created: boolean,
 *   provisionedNewInventoryItem: boolean,
 *   idempotent: boolean,
 * }>}
 */
export async function configureDirectStockItem(conn, data, { actor = {} } = {}) {
  return runRecipeTransaction(conn, async (session) => {
    const MenuItem = getMenuItemModel(conn);
    const Recipe = getRecipeModel(conn);
    const InventoryItem = getInventoryItemModel(conn);
    const StockMovement = getStockMovementModel(conn);

    // 1. Validate MenuItem exists, is not deleted, and has TRACKED policy.
    const menuDoc = await MenuItem.findById(data.menuItemId)
      .select("_id name category categoryType station targetStation inventoryPolicy policyVersion isDeleted isAvailable")
      .session(session)
      .lean();
    if (!menuDoc || menuDoc.isDeleted === true) {
      throw new RecipeWriteError("Menu item not found", 404, "RECIPE_MENU_ITEM_NOT_FOUND");
    }

    const policy = resolveInventoryPolicy(menuDoc);
    if (policy !== INVENTORY_POLICY.TRACKED) {
      throw new RecipeWriteError(
        `Menu item must have TRACKED inventoryPolicy before configuring DIRECT_ITEM (current policy: ${policy})`,
        409,
        DIRECT_ITEM_REQUIRES_TRACKED_POLICY
      );
    }

    // 2. Derive authoritative station & stockGroup from MenuItem (never client input).
    const station = normalizeStation(resolveMenuItemStation(menuDoc));
    const stockGroup = stockGroupForStation(station);
    if (!station || !stockGroup || stockGroup === STOCK_GROUP.EXTRA) {
      throw new RecipeWriteError(
        `Menu item station "${station || "UNKNOWN"}" does not map to a valid preparation stock area`,
        400,
        "RECIPE_STOCK_AREA_MISMATCH"
      );
    }

    const quantityPerSale = Number(data.quantityPerSale ?? 1);

    // 3. Check existing Recipe for this MenuItem inside the transaction snapshot.
    const existingRecipe = await Recipe.findOne({ menuItemId: data.menuItemId })
      .select("_id menuItemId type ingredients isActive __v createdAt updatedAt")
      .session(session)
      .lean();

    if (existingRecipe) {
      if (existingRecipe.type !== RECIPE_TYPES.DIRECT_ITEM) {
        throw new RecipeWriteError(
          "Menu item already has a composed Recipe; cannot automatically convert to DIRECT_ITEM",
          409,
          DIRECT_ITEM_EXISTING_RECIPE_CONFLICT
        );
      }

      const currentVersion = recipeVersionOf(existingRecipe);
      if (data.version != null && data.version !== currentVersion) {
        throw new RecipeWriteError(
          "Recipe has changed since you opened it. Reload and retry.",
          409,
          RECIPE_VERSION_CONFLICT
        );
      }

      const linkedInvId = String(existingRecipe.ingredients?.[0]?.inventoryItemId || "").trim();
      if (!linkedInvId) {
        throw new RecipeWriteError(
          "Existing DIRECT_ITEM recipe has no linked inventory item",
          409,
          DIRECT_ITEM_CORRUPT_LINK
        );
      }

      if (data.inventoryItemId && String(data.inventoryItemId) !== linkedInvId) {
        throw new RecipeWriteError(
          "Existing DIRECT_ITEM is already linked to another inventory item",
          409,
          DIRECT_ITEM_LINK_IMMUTABLE
        );
      }

      const invDoc = await InventoryItem.findById(linkedInvId)
        .select("name category stockGroup stores unit currentStock reservedStock minimumStock cost status supplier unitRevision createdAt updatedAt")
        .session(session)
        .lean();
      if (!invDoc) {
        throw new RecipeWriteError("Linked inventory item not found", 404);
      }

      if (!sameUnit(invDoc.unit, data.unit)) {
        throw new RecipeWriteError(
          `Unit mismatch for direct-stock item "${invDoc.name}": requested unit "${data.unit}" does not match existing inventory unit "${invDoc.unit}"`,
          409,
          DIRECT_ITEM_UNIT_MISMATCH
        );
      }

      const stockArea = validateRecipeStockArea({
        menuItem: menuDoc,
        ingredients: [{ inventoryItemId: linkedInvId }],
        inventoryById: new Map([[linkedInvId, invDoc]]),
      });
      if (!stockArea.ok) {
        throw new RecipeWriteError(stockArea.error, 400, stockArea.code);
      }

      const existingQty = Number(existingRecipe.ingredients?.[0]?.quantity);
      const existingUnit = String(existingRecipe.ingredients?.[0]?.unit || "");
      const alreadyActive = existingRecipe.isActive !== false;
      if (
        alreadyActive &&
        existingQty === quantityPerSale &&
        sameUnit(existingUnit, invDoc.unit)
      ) {
        return {
          recipeDoc: existingRecipe,
          menuDoc,
          invDoc,
          created: false,
          provisionedNewInventoryItem: false,
          idempotent: true,
        };
      }

      const nextIngredients = [
        {
          inventoryItemId: linkedInvId,
          quantity: quantityPerSale,
          unit: invDoc.unit,
        },
      ];

      const expectedVersion = data.version ?? currentVersion;
      const updated = await Recipe.findOneAndUpdate(
        { _id: existingRecipe._id, ...recipeVersionFilter(expectedVersion) },
        {
          $set: {
            ingredients: nextIngredients,
            isActive: true,
          },
          $inc: { __v: 1 },
        },
        { new: true, session }
      ).lean();

      if (!updated) {
        throw new RecipeWriteError(
          "Recipe has changed since you opened it. Reload and retry.",
          409,
          RECIPE_VERSION_CONFLICT
        );
      }

      const plan = shouldCoordinateRecipeWrite({
        current: existingRecipe,
        nextIsActive: true,
        changesIngredients: true,
        nextIngredients,
      });
      await writeUnitRevisions(InventoryItem, plan, session);

      return {
        recipeDoc: updated,
        menuDoc,
        invDoc,
        created: false,
        provisionedNewInventoryItem: false,
        idempotent: false,
      };
    }

    // 4. New DIRECT_ITEM configuration: either link an explicit InventoryItem
    //    (optional advanced shared-stock path) or provision a canonical new one.
    let invDoc = null;
    let provisionedNewInventoryItem = false;

    if (data.inventoryItemId) {
      const targetId = String(data.inventoryItemId);
      invDoc = await InventoryItem.findById(targetId)
        .select("name category stockGroup stores unit currentStock reservedStock minimumStock cost status supplier unitRevision createdAt updatedAt")
        .session(session)
        .lean();
      if (!invDoc) {
        throw new RecipeWriteError("One or more inventory items not found", 404);
      }
      if (!sameUnit(invDoc.unit, data.unit)) {
        throw new RecipeWriteError(
          `Unit mismatch for inventory item "${invDoc.name}": direct-stock unit "${data.unit}" does not match inventory unit "${invDoc.unit}"`,
          400,
          DIRECT_ITEM_UNIT_MISMATCH
        );
      }
      const stockArea = validateRecipeStockArea({
        menuItem: menuDoc,
        ingredients: [{ inventoryItemId: targetId }],
        inventoryById: new Map([[targetId, invDoc]]),
      });
      if (!stockArea.ok) {
        throw new RecipeWriteError(stockArea.error, 400, stockArea.code);
      }
    } else {
      const itemName = deriveInventoryName(menuDoc);
      const category = STOCK_GROUP_LABELS[stockGroup];
      const initialStock = Number(data.initialStock ?? 0);
      const minimumStock = Number(data.minimumStock ?? 0);
      const cost = Number(data.cost ?? 0);
      const status = deriveInventoryStatus(initialStock, minimumStock, 0);
      const stores = createDefaultStoreBalances(initialStock);

      const createdInv = new InventoryItem({
        name: itemName,
        category,
        stockGroup,
        stores,
        unit: data.unit,
        currentStock: initialStock,
        reservedStock: 0,
        minimumStock,
        cost,
        status,
      });
      await createdInv.save({ session });
      invDoc = createdInv.toObject ? createdInv.toObject() : { ...createdInv };
      provisionedNewInventoryItem = true;

      const unitCost = cost > 0 ? cost : null;
      const totalCost =
        cost > 0 && initialStock > 0
          ? Math.round(cost * initialStock * 100) / 100
          : null;

      await createInventoryAudit(
        conn,
        {
          itemId: String(invDoc._id),
          action: "ITEM_CREATED",
          actorId: actor?.staffId || null,
          actorRole: actor?.role || null,
          quantityDelta: initialStock,
          beforeStock: null,
          afterStock: initialStock,
          unit: invDoc.unit,
          unitCost,
          totalCost,
          reason: `Direct-stock provisioning for ${itemName} (${stockGroup})`,
          correlationId: null,
          beforeSnapshot: null,
          afterSnapshot: {
            name: invDoc.name,
            category: invDoc.category,
            stockGroup: invDoc.stockGroup,
            stores: invDoc.stores,
            unit: invDoc.unit,
            currentStock: initialStock,
            minimumStock,
            cost,
            status,
          },
        },
        { session }
      );

      if (initialStock > 0) {
        await StockMovement.create(
          [
            {
              item: invDoc._id,
              type: "IN",
              quantity: initialStock,
              reason: "Initial",
              createdBy: actor?.staffId || null,
              unit: invDoc.unit,
              unitCost,
              totalCost,
              storeId: INVENTORY_STORE.MAIN,
              notes: `Initial direct-stock provisioning for ${itemName}`,
            },
          ],
          { session, ordered: true }
        );
      }
    }

    const ingredients = [
      {
        inventoryItemId: invDoc._id,
        quantity: quantityPerSale,
        unit: invDoc.unit,
      },
    ];

    const createdRecipe = new Recipe({
      menuItemId: data.menuItemId,
      type: RECIPE_TYPES.DIRECT_ITEM,
      ingredients,
      isActive: true,
    });
    await createdRecipe.save({ session });

    const plan = shouldCoordinateRecipeWrite({
      isCreate: true,
      nextIngredients: ingredients,
    });
    await writeUnitRevisions(InventoryItem, plan, session);

    const recipeDoc = createdRecipe.toObject
      ? createdRecipe.toObject()
      : { ...createdRecipe };

    return {
      recipeDoc,
      menuDoc,
      invDoc,
      created: true,
      provisionedNewInventoryItem,
      idempotent: false,
    };
  });
}
