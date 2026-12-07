import { connectToDatabase } from "@/lib/mongodb";
import { listExtraItemCatalog } from "@/lib/extraItemService";
import { requireAuth } from "@/lib/security";
import { can } from "@/lib/policy";
import { withApi } from "@/lib/withApi";
import { ok, fail } from "@/lib/apiResponse";

export const dynamic = "force-dynamic";

// GET /api/extra-items/catalog
// Global read-only Extra catalog. All active Extra designations whose linked
// InventoryItem is eligible in KITCHEN, BARISTA, or JEBENA are returned.
async function getHandler(request) {
  const auth = await requireAuth(request);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "orders:create")) {
    return fail("Forbidden: requires WAITER or MANAGER", 403);
  }

  let conn;
  try {
    conn = await connectToDatabase();
  } catch {
    return fail("Database connection error. Please retry shortly.", 503);
  }

  const items = await listExtraItemCatalog(conn);
  return ok({ count: items.length, items }, 200);
}

export const GET = withApi(getHandler);
