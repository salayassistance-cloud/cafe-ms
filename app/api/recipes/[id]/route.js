import { connectToDatabase } from "@/lib/mongodb";
import { getRecipeModel } from "@/lib/models/Recipe";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { validateRecipeUpdate, validateRecipeDelete } from "@/lib/recipeValidation";
import { serializeRecipe } from "@/lib/recipeService";
import { updateRecipe, deactivateRecipe, recipeVersionOf } from "@/lib/recipeWriteService";
import { isRecipeWriteError } from "@/lib/recipeUnitCoordination";
import { validateObjectId, sanitizeString } from "@/lib/validate";

export const dynamic = "force-dynamic";

// PATCH /api/recipes/[id] — MANAGER only
async function patchHandler(request, { params }) {
  const auth = await requireAuth(request, ["MANAGER"]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "recipe:mutate") && !can(auth.payload.role, "inventory:mutate")) {
    return fail("Forbidden: requires MANAGER", 403);
  }

  const { id } = await params;
  const sid = sanitizeString(id, { maxLen: 50 });
  if (!sid || !validateObjectId(sid)) return fail("Invalid recipe id", 400);

  const len = request.headers.get("content-length");
  if (len && Number(len) > 50 * 1024) return fail("Payload too large", 413);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("Invalid request body", 400);

  const validated = validateRecipeUpdate(body);
  if (!validated.ok) return fail(validated.error, 400, validated.code);

  try {
    const conn = await connectToDatabase();

    // Referential + compatibility checks, OBS-3b reactivation validation, the
    // Recipe write and the sorted `unitRevision` coordination writes all share
    // one transaction inside the service (see lib/recipeWriteService.js). A
    // PATCH that only deactivates (or resends the unchanged tuple) still keeps
    // legacy recipes working; nothing here changes that policy.
    const doc = await updateRecipe(conn, sid, validated.data);

    // Populate for response
    const MenuItem = getMenuItemModel(conn);
    const InventoryItem = getInventoryItemModel(conn);
    const responseMenuDoc = doc.menuItemId ? await MenuItem.findById(doc.menuItemId).lean() : null;
    const menuMap = responseMenuDoc ? new Map([[String(responseMenuDoc._id), responseMenuDoc]]) : new Map();
    const responseInvIds = (doc.ingredients || []).map((i) => String(i.inventoryItemId));
    const responseInvDocs = responseInvIds.length ? await InventoryItem.find({ _id: { $in: responseInvIds } }).select("name category stockGroup unit currentStock reservedStock minimumStock cost status").lean() : [];
    const invMap = new Map(responseInvDocs.map((i) => [String(i._id), i]));

    return ok({ recipe: serializeRecipe(doc, menuMap, invMap) }, 200);
  } catch (err) {
    if (isRecipeWriteError(err)) return fail(err.message, err.status, err.code);
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    if (err && err.code === 11000) return fail("Recipe for this menu item already exists", 409);
    console.error("[api] recipes PATCH error:", err);
    return fail(err?.message || "Failed to update recipe", 500);
  }
}

// DELETE /api/recipes/[id] — soft deactivate isActive=false — MANAGER only
async function deleteHandler(request, { params }) {
  const auth = await requireAuth(request, ["MANAGER"]);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "recipe:mutate") && !can(auth.payload.role, "inventory:mutate")) {
    return fail("Forbidden: requires MANAGER", 403);
  }

  const { id } = await params;
  const sid = sanitizeString(id, { maxLen: 50 });
  if (!sid || !validateObjectId(sid)) return fail("Invalid recipe id", 400);

  const len = request.headers.get("content-length");
  if (len && Number(len) > 50 * 1024) return fail("Payload too large", 413);

  let body = null;
  try {
    const text = await request.text();
    if (text && text.trim()) {
      body = JSON.parse(text);
    }
  } catch {
    return fail("Invalid request body", 400);
  }

  const { searchParams } = new URL(request.url);
  const validated = validateRecipeDelete(body, searchParams);
  if (!validated.ok) return fail(validated.error, 400, validated.code);

  try {
    const conn = await connectToDatabase();
    const doc = await deactivateRecipe(conn, sid, {
      version: validated.data.version,
      actor: auth.payload,
    });
    return ok(
      {
        recipe: {
          _id: String(doc._id),
          isActive: doc.isActive,
          version: recipeVersionOf(doc),
        },
      },
      200
    );
  } catch (err) {
    if (isRecipeWriteError(err)) return fail(err.message, err.status, err.code);
    if (isDbError(err)) return fail("Database connection error. Please retry shortly.", 503);
    console.error("[api] recipes DELETE error:", err);
    return fail("Failed to deactivate recipe", 500);
  }
}

export const PATCH = withApi(patchHandler);
export const DELETE = withApi(deleteHandler);
