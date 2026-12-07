import { connectToDatabase } from "@/lib/mongodb";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { requireAuth } from "@/lib/security";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getRecipeModel } from "@/lib/models/Recipe";
import {
  STATION_WORKSPACE_ROLES,
  resolveStationScope,
} from "@/lib/stationScope";
import {
  filterMenuItemsForStation,
  serializeStationMenuItem,
} from "@/lib/stationMenuCatalog";
import {
  parseStationPageLimit,
  decodeStationCursor,
  pageByIdDesc,
} from "@/lib/stationPagination";

export const dynamic = "force-dynamic";

// GET /api/station/menu?limit=&cursor= — station roles only.
//
// Station ownership is resolved with the canonical MenuItem station resolver.
// The full catalog is filtered by station BEFORE paging, so `hasMore` and
// `nextCursor` describe the station's complete MenuItem set. This is a bounded
// in-memory filter over the restaurant catalog; it performs no unbounded
// aggregation and adds no index requirement.
//
// Recipe coverage is honest: TRACKED items report COVERED/MISSING_RECIPE/
// INACTIVE_RECIPE/INVALID_RECIPE, UNTRACKED report UNTRACKED, and legacy
// UNKNOWN policy stays UNKNOWN_POLICY. No policy is inferred or written.
const MENU_SELECT =
  "_id name category categoryType station targetStation isAvailable isDeleted inventoryPolicy";
const RECIPE_SELECT = "menuItemId ingredients isActive";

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

    const menuDocs = await MenuItem.find({ isDeleted: { $ne: true } })
      .select(MENU_SELECT)
      .lean();

    const stationMenuDocs = filterMenuItemsForStation(menuDocs, scope.station);

    const page = pageByIdDesc(stationMenuDocs, {
      cursorId: cursorResult.id,
      limit: limitResult.limit,
    });

    const pageIds = page.items.map((item) => String(item._id));
    const recipes = pageIds.length
      ? await Recipe.find({ menuItemId: { $in: pageIds } })
          .select(RECIPE_SELECT)
          .lean()
      : [];
    const recipeByMenuId = new Map(
      recipes.map((recipe) => [String(recipe.menuItemId), recipe])
    );

    const items = page.items
      .map((menuItem) =>
        serializeStationMenuItem(
          menuItem,
          recipeByMenuId.get(String(menuItem._id)) || null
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
    console.error("[api] station menu GET error:", err);
    return fail("Failed to load station menu", 500);
  }
}

export const GET = withApi(handler);
