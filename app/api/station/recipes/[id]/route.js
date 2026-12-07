import { connectToDatabase } from "@/lib/mongodb";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { requireAuth } from "@/lib/security";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getRecipeModel } from "@/lib/models/Recipe";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { validateObjectId } from "@/lib/validate";
import {
  STATION_WORKSPACE_ROLES,
  resolveStationScope,
} from "@/lib/stationScope";
import {
  isRecipeOwnedByStation,
  serializeStationRecipe,
} from "@/lib/stationRecipeAccess";

export const dynamic = "force-dynamic";

// GET /api/station/recipes/[id] — station roles only.
//
// A station role can read an individual Recipe only when its MenuItem resolves
// to that station. Cross-station and unknown ids both return 404 so the route
// cannot be used to enumerate another station's Recipes. Mutation verbs are
// intentionally absent (OD-3): all Recipe writes remain Manager-only.
const MENU_SELECT =
  "_id name category categoryType station targetStation isAvailable isDeleted";
const RECIPE_SELECT = "menuItemId ingredients isActive";
const INVENTORY_SELECT = "name unit stockGroup";

async function handler(request, { params }) {
  const auth = await requireAuth(request, STATION_WORKSPACE_ROLES);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);

  const scope = resolveStationScope(auth.payload?.role);
  if (!scope) return fail("Forbidden", 403);

  const { id } = await params;
  const recipeId = validateObjectId(id);
  if (!recipeId) return fail("Invalid recipe id", 400);

  try {
    const conn = await connectToDatabase();
    const Recipe = getRecipeModel(conn);
    const MenuItem = getMenuItemModel(conn);
    const InventoryItem = getInventoryItemModel(conn);

    const recipe = await Recipe.findById(recipeId).select(RECIPE_SELECT).lean();
    if (!recipe) return fail("Recipe not found", 404);

    const menuItem = await MenuItem.findById(recipe.menuItemId)
      .select(MENU_SELECT)
      .lean();
    if (!menuItem || menuItem.isDeleted === true) {
      return fail("Recipe not found", 404);
    }

    // Station ownership is authoritative: cross-station reads fail closed.
    if (!isRecipeOwnedByStation(menuItem, scope.station)) {
      return fail("Recipe not found", 404);
    }

    const inventoryIds = [
      ...new Set(
        (Array.isArray(recipe.ingredients) ? recipe.ingredients : [])
          .map((ingredient) => String(ingredient?.inventoryItemId ?? ""))
          .filter(Boolean)
      ),
    ];
    const inventoryDocs = inventoryIds.length
      ? await InventoryItem.find({ _id: { $in: inventoryIds } })
          .select(INVENTORY_SELECT)
          .lean()
      : [];
    const inventoryMap = new Map(
      inventoryDocs.map((doc) => [String(doc._id), doc])
    );

    return ok(
      { recipe: serializeStationRecipe(recipe, menuItem, inventoryMap) },
      200
    );
  } catch (err) {
    if (isDbError(err)) {
      return fail("Database connection error. Please retry shortly.", 503);
    }
    console.error("[api] station recipe GET error:", err);
    return fail("Failed to load station recipe", 500);
  }
}

export const GET = withApi(handler);
