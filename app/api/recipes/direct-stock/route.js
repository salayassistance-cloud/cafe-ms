import { connectToDatabase } from "@/lib/mongodb";
import { requireAuth } from "@/lib/security";
import { can, ROLES } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { validateDirectStockConfig } from "@/lib/recipeValidation";
import { serializeRecipe } from "@/lib/recipeService";
import { serializeInventoryItem } from "@/lib/inventoryService";
import { configureDirectStockItem } from "@/lib/directStockService";
import { isRecipeWriteError } from "@/lib/recipeUnitCoordination";

export const dynamic = "force-dynamic";

// POST /api/recipes/direct-stock
// Provision or configure a canonical DIRECT_ITEM MenuItem <-> InventoryItem mapping — MANAGER only.
async function postHandler(request) {
  const auth = await requireAuth(request, [ROLES.MANAGER]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "recipe:mutate") || !can(auth.payload.role, "inventory:mutate")) {
    return fail("Forbidden: requires MANAGER", 403);
  }

  const len = request.headers.get("content-length");
  if (len && Number(len) > 50 * 1024) return fail("Payload too large", 413);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail("Invalid request body: expected JSON object", 400);
  }

  const validated = validateDirectStockConfig(body);
  if (!validated.ok) return fail(validated.error, 400, validated.code);

  try {
    const conn = await connectToDatabase();
    const {
      recipeDoc,
      menuDoc,
      invDoc,
      created,
      provisionedNewInventoryItem,
      idempotent,
    } = await configureDirectStockItem(conn, validated.data, {
      actor: auth.payload,
    });

    const menuMap = new Map([[String(menuDoc._id), menuDoc]]);
    const invMap = new Map([[String(invDoc._id), invDoc]]);
    return ok(
      {
        recipe: serializeRecipe(recipeDoc, menuMap, invMap),
        inventoryItem: serializeInventoryItem(invDoc),
        created,
        provisionedNewInventoryItem,
        idempotent,
      },
      created ? 201 : 200
    );
  } catch (err) {
    if (isRecipeWriteError(err)) return fail(err.message, err.status, err.code);
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    if (err && err.code === 11000) {
      return fail("Direct-stock recipe for this menu item already exists", 409);
    }
    console.error("[api] recipes/direct-stock POST error:", err);
    return fail(err?.message || "Failed to configure direct-stock item", 500);
  }
}

export const POST = withApi(postHandler);
