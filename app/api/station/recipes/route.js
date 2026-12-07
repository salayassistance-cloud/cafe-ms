import { connectToDatabase } from "@/lib/mongodb";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { requireAuth } from "@/lib/security";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getRecipeModel } from "@/lib/models/Recipe";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import {
  STATION_WORKSPACE_ROLES,
  resolveStationScope,
} from "@/lib/stationScope";
import { serializeStationRecipe } from "@/lib/stationRecipeAccess";
import { filterMenuItemsForStation } from "@/lib/stationMenuCatalog";
import {
  parseStationPageLimit,
  decodeStationCursor,
  buildIdCursorFilter,
  buildStationPage,
} from "@/lib/stationPagination";

export const dynamic = "force-dynamic";

// GET /api/station/recipes?limit=&cursor= — station roles only.
//
// Station ownership comes from the authoritative MenuItem station resolver,
// never from Recipe ingredient names, display names or client parameters.
// The MenuItem catalog is bounded (restaurant menu size) and is resolved with
// the canonical helper before Recipes are paged, so `hasMore` describes the
// station's complete Recipe set rather than a pre-filtered page.
//
// Manager Recipe reads remain unchanged at /api/recipes (MANAGER only).
const MENU_SELECT =
  "_id name category categoryType station targetStation isAvailable isDeleted";
const RECIPE_SELECT = "menuItemId ingredients isActive";
const INVENTORY_SELECT = "name unit stockGroup";

async function handler(request) {
  const auth = await requireAuth(request, STATION_WORKSPACE_ROLES);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);

  const scope = resolveStationScope(auth.payload?.role);
  if (!scope) return fail("Forbidden", 403);

  const { searchParams } = new URL(request.url);

  const limitResult = parseStationPageLimit(searchParams.get("limit"));
  if (!limitResult.ok) return fail(limitResult.error, 400, limitResult.code);

  const cursorResult = decodeStationCursor(searchParams.get("cursor"));
  if (!cursorResult.ok) return fail(cursorResult.error, 400, cursorResult.code);

  try {
    const conn = await connectToDatabase();
    const MenuItem = getMenuItemModel(conn);
    const Recipe = getRecipeModel(conn);
    const InventoryItem = getInventoryItemModel(conn);

    // Resolve station ownership with the canonical resolver. No client value
    // participates in this decision.
    const menuDocs = await MenuItem.find({ isDeleted: { $ne: true } })
      .select(MENU_SELECT)
      .lean();
    const stationMenuDocs = filterMenuItemsForStation(menuDocs, scope.station);
    const menuMap = new Map(stationMenuDocs.map((doc) => [String(doc._id), doc]));

    const menuIds = [...menuMap.keys()];
    if (menuIds.length === 0) {
      return ok(
        {
          items: [],
          count: 0,
          pageInfo: {
            limit: limitResult.limit,
            hasMore: false,
            nextCursor: null,
          },
        },
        200
      );
    }

    const query = { menuItemId: { $in: menuIds } };
    if (cursorResult.id) Object.assign(query, buildIdCursorFilter(cursorResult.id));

    const docs = await Recipe.find(query)
      .select(RECIPE_SELECT)
      .sort({ _id: -1 })
      .limit(limitResult.limit + 1)
      .lean();

    const page = buildStationPage(docs, limitResult.limit);

    const inventoryIds = [
      ...new Set(
        page.items.flatMap((recipe) =>
          (Array.isArray(recipe.ingredients) ? recipe.ingredients : [])
            .map((ingredient) => String(ingredient?.inventoryItemId ?? ""))
            .filter(Boolean)
        )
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

    const items = page.items
      .filter((recipe) => menuMap.has(String(recipe.menuItemId)))
      .map((recipe) =>
        serializeStationRecipe(
          recipe,
          menuMap.get(String(recipe.menuItemId)),
          inventoryMap
        )
      )
      .filter(Boolean);

    return ok(
      {
        items,
        count: items.length,
        pageInfo: {
          limit: limitResult.limit,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        },
      },
      200
    );
  } catch (err) {
    if (isDbError(err)) {
      return fail("Database connection error. Please retry shortly.", 503);
    }
    console.error("[api] station recipes GET error:", err);
    return fail("Failed to load station recipes", 500);
  }
}

export const GET = withApi(handler);
