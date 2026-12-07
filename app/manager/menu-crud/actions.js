"use server";

import { revalidatePath } from "next/cache";
import { publish } from "@/lib/eventHub";
import { uploadToCloudinary } from "@/lib/cloudinary";
import { cookies } from "next/headers";
import { NEW_SESSION_COOKIE } from "@/lib/serverSessionCookies";
import {
  resolveInventoryPolicy,
  validateExplicitInventoryPolicy,
  isTrackedRecipeUsable,
} from "@/lib/inventoryPolicy";
import {
  classifyMenuItemInventoryPolicy,
  beginTrackedRecipeSetup,
  isMenuPolicyChangeError,
  MENU_POLICY_ERROR_CODES,
  applyMenuItemUpdateWithStationGuard,
} from "@/lib/menuInventoryPolicyService";
import { resolveMenuItemStation, normalizeStation } from "@/lib/menuStation";
import { validateRecipeStockArea, validateRecipeIngredientUnits } from "@/lib/recipeStockArea";
import {
  runPolicyVersionedTransaction,
  bumpMenuItemPolicyVersions,
  normalizePolicyVersion,
  PolicyVersionError,
  POLICY_VERSION_CONFLICT,
} from "@/lib/inventoryPolicyVersionService";
import { createInventoryAudit } from "@/lib/inventoryAuditService";

// Centralized guard for menu CRUD — canonical policy is MANAGER only (lib/policy.js)
// AUTH-ARCH-4/8F: canonical resolver (lib/serverAuth). Manager means LIVE
// Staff.role === MANAGER with Staff.isActive === true — never a cookie
// payload, roleSnapshot, or client claim alone.
// Server Actions cannot use requireAuth(request) (no Request); this is the
// same authority as lib/authServer getPortalSession.
// Returns { payload, error } so guarded writes can attribute audit records to
// the LIVE session identity. The payload is resolved here only — never from a
// FormData field supplied by the client.
async function getManagerSession(formDataOrId) {
  // AUTH-ARCH-11: tab-scoped Server Action auth. Server Actions receive no
  // Request headers, so the tab credential (if the tab holds one) travels in
  // the FormData field `tabSession` (see appendTabCredential in
  // lib/clientFetch). Tab credential is tried FIRST (explicit per-tab
  // context beats the shared browser cookie); otherwise the existing
  // cookie-based canonical resolution applies unchanged.
  const tabCredential = (() => {
    try {
      if (formDataOrId && typeof formDataOrId.get === "function") {
        const v = formDataOrId.get("tabSession");
        if (typeof v === "string" && v.trim()) return v.trim();
      }
    } catch {}
    return null;
  })();
  if (tabCredential) {
    try {
      const { resolveTabSession } = await import("@/lib/serverAuth");
      const payload = await resolveTabSession(tabCredential, ["MANAGER"]);
      if (payload) return { payload, error: null };
      return { payload: null, error: "Forbidden: requires MANAGER role" };
    } catch {
      return { payload: null, error: "Authentication required" };
    }
  }
  try {
    const store = await cookies();
    const { getLiveSessionFromCookies } = await import("@/lib/serverAuth");
    const payload = await getLiveSessionFromCookies(store, ["MANAGER"]);
    if (payload) return { payload, error: null };
    const hasCredential = store.get(NEW_SESSION_COOKIE)?.value;
    if (!hasCredential) return { payload: null, error: "Authentication required" };
    return { payload: null, error: "Forbidden: requires MANAGER role" };
  } catch {
    return { payload: null, error: "Authentication required" };
  }
}

async function assertManager(formDataOrId) {
  const { payload, error } = await getManagerSession(formDataOrId);
  return payload ? null : { success: false, error };
}

function parseBool(v) {
  if (v === null || v === undefined) return false;
  const s = String(v).toLowerCase().trim();
  return s === "true" || s === "on" || s === "1" || s === "yes";
}

function slugify(input) {
  return String(input).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "category";
}

// Station -> item type. Single three-way mapping shared by every CRUD write so
// KITCHEN/BARISTA behaviour is unchanged and HOT_DRINK is a first-class peer.
function stationType(station) {
  return station === "BARISTA" ? "DRINK" : station === "HOT_DRINK" ? "HOT_DRINK" : "FOOD";
}

// Resolve a category's station with the same priority as lib/menuService:
// explicit targetStation > explicit HOT_DRINK type > DRINK/legacy heuristics.
function resolveCategoryStation(cat) {
  if (!cat) return "KITCHEN";
  if (cat.targetStation === "HOT_DRINK") return "HOT_DRINK";
  if (cat.targetStation === "BARISTA") return "BARISTA";
  if (cat.targetStation) return "KITCHEN";
  if (cat.type === "HOT_DRINK") return "HOT_DRINK";
  if (cat.type === "DRINK" || /drink|barista|juice|coffee|beer|wine/i.test(cat.name?.en || cat.slug || "")) {
    return "BARISTA";
  }
  return "KITCHEN";
}

async function getDbModels() {
  const { connectToDatabase } = await import("@/lib/mongodb");
  const conn = await connectToDatabase();
  const { getCategoryModel } = await import("@/lib/models/Category");
  const { getMenuItemModel } = await import("@/lib/models/MenuItem");
  const Category = getCategoryModel(conn);
  const MenuItem = getMenuItemModel(conn);
  return { conn, Category, MenuItem };
}

function revalidateAll() {
  revalidatePath("/menu");
  revalidatePath("/waiter");
  revalidatePath("/manager/menu-crud");
  revalidatePath("/manager/reports");
  revalidatePath("/");
  // Push a lightweight "menu changed" event so already-open /menu and Waiter
  // terminals refetch the authoritative catalog immediately (real-time sync).
  // Reuses the existing SSE eventHub � no second event system, one event per
  // mutation (revalidateAll runs once per CRUD action).
  try {
    publish({ type: "menu-changed" });
  } catch {
    /* event hub is best-effort; DB commit above already succeeded */
  }
}

export async function createCategory(prevState, formData) {
  const authErr = await assertManager(formData);
  if (authErr) return authErr;
  const hasLocalizedNames = ["nameEn", "nameAm", "nameOm"].some((key) => formData.has(key));
  const legacyName = formData.get("name")?.toString().trim() || "";
  const nameEn = (hasLocalizedNames ? formData.get("nameEn") : legacyName)?.toString().trim() || "";
  const nameAm = (hasLocalizedNames ? formData.get("nameAm") : legacyName)?.toString().trim() || "";
  const nameOm = (hasLocalizedNames ? formData.get("nameOm") : legacyName)?.toString().trim() || "";
  if (!nameEn && !nameAm && !nameOm) return { success: false, error: "Category name required" };
  // Match Menu Item creation: use the first provided locale for any omitted locale.
  const primaryName = nameEn || nameAm || nameOm;
  const finalNameEn = nameEn || primaryName;
  const finalNameAm = nameAm || primaryName;
  const finalNameOm = nameOm || primaryName;
  const slug = slugify(finalNameEn || finalNameAm || finalNameOm);
  const rawStation = formData.get("targetStation")?.toString().trim().toUpperCase();
  const targetStation = rawStation === "BARISTA" ? "BARISTA" : rawStation === "HOT_DRINK" ? "HOT_DRINK" : "KITCHEN";
  try {
    const { Category } = await getDbModels();
    const existing = await Category.findOne({ slug }).lean();
    if (existing) return { success: false, error: `Category "${primaryName}" already exists` };
    const doc = new Category({
      name: { en: finalNameEn, am: finalNameAm, om: finalNameOm },
      slug,
      type: stationType(targetStation),
      targetStation,
      isActive: true,
      order: Date.now() % 10000,
      displayOrder: Date.now() % 10000,
    });
    await doc.save();
    revalidateAll();
    return {
      success: true,
      message: `Category "${primaryName}" created`,
      category: {
        _id: String(doc._id),
        id: String(doc._id),
        name: { en: finalNameEn, am: finalNameAm, om: finalNameOm },
        nameObj: { en: finalNameEn, am: finalNameAm, om: finalNameOm },
        nameEn: finalNameEn,
        nameAm: finalNameAm,
        nameOm: finalNameOm,
        slug,
        type: stationType(targetStation),
        targetStation,
        station: targetStation,
      },
    };
  } catch (e) {
    return { success: false, error: e.message || "Failed to create category" };
  }
}

export async function deleteCategory(formDataOrId) {
  const authErr = await assertManager(formDataOrId);
  if (authErr) return authErr;
  const id = typeof formDataOrId === "string" ? formDataOrId : formDataOrId.get("id")?.toString() || formDataOrId.get("_id")?.toString();
  if (!id) return { success: false, error: "Category id required" };
  try {
    const { conn, Category, MenuItem } = await getDbModels();
    // Advisory pre-transaction count (canonical _id match, both aliases). UI relatedCount is
    // advisory only and is never trusted here � the transaction-time recount below is authoritative.
    const count = await MenuItem.countDocuments({
      $or: [{ category: id }, { categoryId: id }],
      isDeleted: { $ne: true },
    });
    // Attempt transactional cascade delete for atomicity (requires replica set)
    let session = null;
    try {
      session = await conn.startSession();
      session.startTransaction();
      // FIX3 H1: authoritative recount inside the transaction snapshot (both aliases, canonical _id).
      // Ensures items committed before the transaction snapshot are included in the delete.
      // Does NOT claim to prevent concurrent inserts after the snapshot � MongoDB snapshot
      // isolation does not lock the collection; concurrent inserts after snapshot may survive.
      // Food/Drink/category isolation preserved: filter is strictly this category _id.
      const txCount = await MenuItem.countDocuments({
        $or: [{ category: id }, { categoryId: id }],
        isDeleted: { $ne: true },
      }).session(session);
      // H1: archive the category's items instead of hard-deleting them so
      // Recipe and historical order references survive the category removal.
      const menuRes = await MenuItem.updateMany(
        {
          $or: [{ category: id }, { categoryId: id }],
          isDeleted: { $ne: true },
        },
        {
          $set: {
            isDeleted: true,
            deletedAt: new Date(),
            isAvailable: false,
            inStock: false,
          },
        },
        { session }
      );
      const catRes = await Category.deleteOne({ _id: id }, { session });
      if (catRes.deletedCount === 0) {
        try { await session.abortTransaction(); } catch {}
        return { success: false, error: "Category not found" };
      }
      await session.commitTransaction();
      revalidateAll();
      const authoritativeCount = typeof txCount === "number" ? txCount : count;
      const archivedCount = menuRes.modifiedCount ?? menuRes.nModified ?? 0;
      const msg = authoritativeCount > 0 ? `Category and ${archivedCount} menu item(s) archived` : "Category deleted";
      return { success: true, message: msg, deletedCount: archivedCount };
    } catch (txErr) {
      if (session) {
        try { await session.abortTransaction(); } catch {}
      }
      const low = String(txErr.message || "").toLowerCase();
      const isTxnUnsupported = low.includes("transaction") || low.includes("replica") || low.includes("session") || low.includes("not supported");
      if (isTxnUnsupported) {
        // Fallback: non-transactional sequential delete with explicit partial-failure handling
        try {
          const menuRes = await MenuItem.updateMany(
            {
              $or: [{ category: id }, { categoryId: id }],
              isDeleted: { $ne: true },
            },
            {
              $set: {
                isDeleted: true,
                deletedAt: new Date(),
                isAvailable: false,
                inStock: false,
              },
            }
          );
          const catRes = await Category.deleteOne({ _id: id });
          if (catRes.deletedCount === 0) {
            // Items may have been archived but category missing � do not report success
            return { success: false, error: `Category not found � ${menuRes.modifiedCount ?? 0} item(s) were archived before failure` };
          }
          revalidateAll();
          const msg = (menuRes.modifiedCount ?? menuRes.nModified ?? 0) > 0 ? `Category and ${menuRes.modifiedCount ?? menuRes.nModified ?? 0} menu item(s) archived` : "Category deleted";
          return { success: true, message: msg, deletedCount: menuRes.modifiedCount ?? menuRes.nModified ?? 0 };
        } catch (fallbackErr) {
          return { success: false, error: fallbackErr.message || "Failed to delete category and items" };
        }
      }
      return { success: false, error: txErr.message || "Failed to delete category" };
    } finally {
      if (session) { try { await session.endSession(); } catch {} }
    }
  } catch (e) {
    return { success: false, error: e.message || "Failed to delete category" };
  }
}

export async function updateCategory(prevState, formData) {
  const authErr = await assertManager(formData);
  if (authErr) return authErr;
  const id = formData.get("id")?.toString().trim();
  const hasLocalizedNames = ["nameEn", "nameAm", "nameOm"].some((key) => formData.has(key));
  const legacyName = formData.get("name")?.toString().trim() || "";
  if (!id || (!hasLocalizedNames && !legacyName)) return { success: false, error: "id and name required" };
  const submittedNameEn = (hasLocalizedNames ? formData.get("nameEn") : legacyName)?.toString().trim() || "";
  const submittedNameAm = (hasLocalizedNames ? formData.get("nameAm") : legacyName)?.toString().trim() || "";
  const submittedNameOm = (hasLocalizedNames ? formData.get("nameOm") : legacyName)?.toString().trim() || "";
  const rawStation = formData.get("targetStation")?.toString().trim().toUpperCase();
  const targetStation = rawStation === "BARISTA" ? "BARISTA" : rawStation === "KITCHEN" ? "KITCHEN" : rawStation === "HOT_DRINK" ? "HOT_DRINK" : null;
  try {
    const { Category } = await getDbModels();
    const cat = await Category.findById(id);
    if (!cat) return { success: false, error: "Category not found" };
    const existingName = cat.name || {};
    const isLocalized = typeof existingName === "object" && (existingName.en || existingName.am || existingName.om);
    const baseEn = isLocalized ? (existingName.en || "") : (typeof existingName === "string" ? existingName : "");
    const baseAm = isLocalized ? (existingName.am || "") : baseEn;
    const baseOm = isLocalized ? (existingName.om || "") : baseEn;
    // Match Menu Item updates: an empty submitted locale keeps its existing value.
    const finalNameEn = submittedNameEn || baseEn;
    const finalNameAm = submittedNameAm || baseAm;
    const finalNameOm = submittedNameOm || baseOm;
    if (!finalNameEn && !finalNameAm && !finalNameOm) {
      return { success: false, error: "Category name required" };
    }
    const slug = slugify(finalNameEn || finalNameAm || finalNameOm);
    cat.name = { en: finalNameEn, am: finalNameAm, om: finalNameOm };
    cat.slug = slug;
    if (targetStation) {
      cat.targetStation = targetStation;
      cat.type = stationType(targetStation);
    }
    await cat.save();
    revalidateAll();
    return {
      success: true,
      message: "Category updated",
      category: {
        _id: String(cat._id),
        id: String(cat._id),
        name: { en: finalNameEn, am: finalNameAm, om: finalNameOm },
        nameObj: { en: finalNameEn, am: finalNameAm, om: finalNameOm },
        nameEn: finalNameEn,
        nameAm: finalNameAm,
        nameOm: finalNameOm,
        slug: cat.slug,
        type: cat.type,
        targetStation: cat.targetStation,
        station: cat.targetStation,
      },
    };
  } catch (e) {
    return { success: false, error: e.message || "Failed to update category" };
  }
}

export async function createMenuItem(prevState, formData) {
  const authErr = await assertManager(formData);
  if (authErr) return authErr;
  try {
    const nameEn = formData.get("nameEn")?.toString().trim() || "";
    const nameAm = formData.get("nameAm")?.toString().trim() || "";
    const nameOm = formData.get("nameOm")?.toString().trim() || "";
    const descEn = formData.get("descriptionEn")?.toString().trim() || "";
    const descAm = formData.get("descriptionAm")?.toString().trim() || "";
    const descOm = formData.get("descriptionOm")?.toString().trim() || "";
    const priceRaw = formData.get("price")?.toString().trim();
    const category = formData.get("category")?.toString().trim();
    const imageFile = formData.get("image");
    const imageUrlFromInput = formData.get("imageUrl")?.toString().trim() || "";
    const isSpecial = parseBool(formData.get("isSpecial"));
    const isNew = parseBool(formData.get("isNew") || formData.get("isItemNew") || formData.get("isPopular"));
    const isAvailable = formData.get("isAvailable") == null ? true : parseBool(formData.get("isAvailable"));
    const isFasting = parseBool(formData.get("isFasting"));
    const isNonFasting = parseBool(formData.get("isNonFasting"));
    if (!nameEn && !nameAm && !nameOm) return { success: false, error: "At least one name (EN/AM/OM) is required" };
    if (!category) return { success: false, error: "Category is required" };
    // H1: a new MenuItem must state an explicit TRACKED/UNTRACKED policy.
    // Legacy items are unaffected; this only governs new catalog writes.
    const inventoryPolicyCheck = validateExplicitInventoryPolicy(
      formData.get("inventoryPolicy")
    );
    if (!inventoryPolicyCheck.ok) {
      return { success: false, error: inventoryPolicyCheck.error };
    }
    const price = Number(priceRaw);
    if (!Number.isFinite(price) || price < 0) return { success: false, error: "Price must be a non-negative number" };
    const primaryName = nameEn || nameAm || nameOm;
    const finalNameEn = nameEn || primaryName;
    const finalNameAm = nameAm || primaryName;
    const finalNameOm = nameOm || primaryName;
    const finalDescEn = descEn || descAm || descOm || "";
    const finalDescAm = descAm || descEn || "";
    const finalDescOm = descOm || descEn || "";
    let finalImageUrl = "";
    if (imageUrlFromInput) finalImageUrl = imageUrlFromInput;
    if (imageFile && typeof imageFile === "object" && "arrayBuffer" in imageFile && imageFile.size > 0) {
      try {
        finalImageUrl = await uploadToCloudinary(imageFile);
      } catch (err) {
        return { success: false, error: `Image upload failed: ${err.message}` };
      }
    }
    // No fallback stored in DB � empty string preserved, display fallback via MENU_IMAGE_FALLBACK ('/placeholders/avenue.png') in UI component
    const fastingFlags = {};
    if (formData.get("isFasting") == null && formData.get("isNonFasting") == null) {
      fastingFlags.isFasting = false;
      fastingFlags.isNonFasting = true;
    } else {
      fastingFlags.isFasting = isFasting;
      fastingFlags.isNonFasting = isNonFasting;
      if (!isFasting && !isNonFasting) fastingFlags.isNonFasting = true;
    }
    const { MenuItem, Category } = await getDbModels();
    let catDoc = null;
    try {
      catDoc = await Category.findById(category).lean();
      if (!catDoc) catDoc = await Category.findOne({ slug: category }).lean();
    } catch {}
    if (!catDoc) return { success: false, error: "Category not found" };
    const catId = catDoc._id;
    const rawStation = formData.get("targetStation")?.toString().trim().toUpperCase();
    const forcedStation = rawStation === "BARISTA" ? "BARISTA" : rawStation === "KITCHEN" ? "KITCHEN" : rawStation === "HOT_DRINK" ? "HOT_DRINK" : null;
    const catStation = resolveCategoryStation(catDoc);
    const resolvedStation = forcedStation || catStation;
    // Ensure category itself carries correct station tag for reports
    if (catDoc.targetStation !== resolvedStation) {
      try { await Category.updateOne({ _id: catId }, { $set: { targetStation: resolvedStation, type: stationType(resolvedStation) } }); } catch {}
    }
    const payload = {
      name: { am: finalNameAm, en: finalNameEn, om: finalNameOm },
      description: { am: finalDescAm, en: finalDescEn, om: finalDescOm },
      price: Math.round(price * 100) / 100,
      category: catId,
      categoryId: catId,
      categoryType: stationType(resolvedStation),
      station: resolvedStation,
      targetStation: resolvedStation,
      imageUrl: finalImageUrl,
      image: finalImageUrl,
      isSpecial,
      isNew,
      isItemNew: isNew,
      isPopular: isNew,
      isAvailable,
      isFasting: fastingFlags.isFasting,
      isNonFasting: fastingFlags.isNonFasting,
      inStock: isAvailable,
      inventoryPolicy: inventoryPolicyCheck.policy,
    };
    const doc = new MenuItem(payload);
    const saved = await doc.save();
    revalidateAll();
    return { success: true, message: `Menu item "${finalNameEn}" created`, itemId: String(saved._id) };
  } catch (e) {
    return { success: false, error: e.message || "Failed to create menu item" };
  }
}

export async function updateMenuItem(prevState, formData) {
  const { payload: sessionPayload, error: sessionError } = await getManagerSession(formData);
  if (sessionError) return { success: false, error: sessionError };
  const actor = { staffId: sessionPayload?.staffId, role: "MANAGER" };
  try {
    const id = formData.get("id")?.toString().trim() || formData.get("_id")?.toString().trim();
    if (!id) return { success: false, error: "Item id required" };
    const nameEn = formData.get("nameEn")?.toString().trim();
    const nameAm = formData.get("nameAm")?.toString().trim();
    const nameOm = formData.get("nameOm")?.toString().trim();
    const descEn = formData.get("descriptionEn")?.toString().trim();
    const descAm = formData.get("descriptionAm")?.toString().trim();
    const descOm = formData.get("descriptionOm")?.toString().trim();
    const priceRaw = formData.get("price")?.toString().trim();
    const category = formData.get("category")?.toString().trim();
    const imageFile = formData.get("image");
    const hasSpecial = formData.has("isSpecial");
    const hasNew = formData.has("isNew") || formData.has("isItemNew");
    const hasAvailable = formData.has("isAvailable");
    const hasFasting = formData.has("isFasting");
    const hasNonFasting = formData.has("isNonFasting");
    const update = {};
    if (imageFile && typeof imageFile === "object" && "arrayBuffer" in imageFile && imageFile.size > 0) {
      try {
        update.imageUrl = await uploadToCloudinary(imageFile);
        update.image = update.imageUrl;
      } catch (err) {
        return { success: false, error: `Image upload failed: ${err.message}` };
      }
    }
    if (priceRaw !== undefined && priceRaw !== null && priceRaw !== "") {
      const price = Number(priceRaw);
      if (!Number.isFinite(price) || price < 0) return { success: false, error: "Price must be non-negative" };
      update.price = Math.round(price * 100) / 100;
    }
    const { conn, MenuItem, Category } = await getDbModels();
    let existing = null;
    try {
      existing = await MenuItem.findById(id).lean();
    } catch {}
    if (!existing) return { success: false, error: "Item not found" };
    if (existing.isDeleted === true) return { success: false, error: "Item not found" };
    // H1: an update cannot silently classify a legacy item or inject an
    // unsupported value. Policy changes belong to the audited review workflow
    // (deferred); an unchanged value is accepted as a no-op.
    if (formData.has("inventoryPolicy")) {
      const policyCheck = validateExplicitInventoryPolicy(formData.get("inventoryPolicy"));
      if (!policyCheck.ok) return { success: false, error: policyCheck.error };
      if (policyCheck.policy !== resolveInventoryPolicy(existing)) {
        return {
          success: false,
          error:
            "Inventory tracking can only be changed through the inventory review workflow.",
        };
      }
    }
    const exName = existing.name || {};
    const isLocalized = typeof exName === "object" && (exName.en || exName.am || exName.om);
    const baseEn = isLocalized ? (exName.en || "") : (typeof exName === "string" ? exName : "");
    const baseAm = isLocalized ? (exName.am || "") : baseEn;
    const baseOm = isLocalized ? (exName.om || "") : baseEn;
    const anyNameProvided = formData.has("nameEn") || formData.has("nameAm") || formData.has("nameOm");
    if (anyNameProvided) {
      const finalEn = formData.get("nameEn")?.toString().trim() || baseEn;
      const finalAm = formData.get("nameAm")?.toString().trim() || baseAm;
      const finalOm = formData.get("nameOm")?.toString().trim() || baseOm;
      if (finalEn || finalAm || finalOm) {
        update.name = { en: finalEn || baseEn, am: finalAm || baseAm, om: finalOm || baseOm };
      }
    }
    const exDesc = existing.description || {};
    const isDescLoc = typeof exDesc === "object" && (exDesc.en || exDesc.am || exDesc.om);
    const baseDescEn = isDescLoc ? (exDesc.en || "") : (typeof exDesc === "string" ? exDesc : "");
    const baseDescAm = isDescLoc ? (exDesc.am || "") : baseDescEn;
    const baseDescOm = isDescLoc ? (exDesc.om || "") : baseDescEn;
    const anyDescProvided = formData.has("descriptionEn") || formData.has("descriptionAm") || formData.has("descriptionOm");
    if (anyDescProvided) {
      const finalDE = formData.get("descriptionEn")?.toString().trim();
      const finalDA = formData.get("descriptionAm")?.toString().trim();
      const finalDO = formData.get("descriptionOm")?.toString().trim();
      if (finalDE === "" && finalDA === "" && finalDO === "") {
        // keep as is
      } else {
        update.description = {
          en: finalDE !== undefined && finalDE !== "" ? finalDE : baseDescEn,
          am: finalDA !== undefined && finalDA !== "" ? finalDA : baseDescAm,
          om: finalDO !== undefined && finalDO !== "" ? finalDO : baseDescOm,
        };
      }
      if (formData.get("descriptionEn") != null) {
        const v = formData.get("descriptionEn").toString().trim();
        if (v) update.description = { ...update.description, en: v };
      }
      if (formData.get("descriptionAm") != null) {
        const v = formData.get("descriptionAm").toString().trim();
        if (v) update.description = { ...update.description, am: v };
      }
      if (formData.get("descriptionOm") != null) {
        const v = formData.get("descriptionOm").toString().trim();
        if (v) update.description = { ...update.description, om: v };
      }
      if (update.description) {
        update.description = {
          en: update.description.en ?? baseDescEn,
          am: update.description.am ?? baseDescAm,
          om: update.description.om ?? baseDescOm,
        };
      }
    }
    if (category) {
      let catDoc = await Category.findById(category).lean().catch(() => null);
      if (!catDoc) catDoc = await Category.findOne({ slug: category }).lean().catch(() => null);
      if (!catDoc) return { success: false, error: "Category not found" };
      update.category = catDoc._id;
      update.categoryId = catDoc._id;
      const catStation = resolveCategoryStation(catDoc);
      update.categoryType = stationType(catStation);
      update.station = catStation;
      update.targetStation = catStation;
    }
    // Explicit targetStation override for reports routing (Foods/Drinks toggle)
    const rawStationUpd = formData.get("targetStation")?.toString().trim().toUpperCase();
    if (rawStationUpd === "KITCHEN" || rawStationUpd === "BARISTA" || rawStationUpd === "HOT_DRINK") {
      update.targetStation = rawStationUpd;
      update.station = rawStationUpd;
      update.categoryType = stationType(rawStationUpd);
    }
    if (hasSpecial) update.isSpecial = parseBool(formData.get("isSpecial"));
    if (hasNew) update.isNew = parseBool(formData.get("isNew") || formData.get("isItemNew") || formData.get("isPopular"));
    if (update.isNew !== undefined) {
      update.isItemNew = update.isNew;
      update.isPopular = update.isNew;
    }
    if (hasAvailable) {
      update.isAvailable = parseBool(formData.get("isAvailable"));
      update.inStock = update.isAvailable;
    }
    if (hasFasting) update.isFasting = parseBool(formData.get("isFasting"));
    if (hasNonFasting) update.isNonFasting = parseBool(formData.get("isNonFasting"));

    // WP-2F: detect an effective canonical station change (category and/or
    // explicit targetStation resolve through `resolveMenuItemStation`).
    const currentStation = resolveMenuItemStation(existing);
    const proposedStation = resolveMenuItemStation({ ...existing, ...update });
    const stationChanged = proposedStation !== currentStation;

    let res;
    if (stationChanged) {
      const { res: updated, stationChanged: didStation } = await applyMenuItemUpdateWithStationGuard(
        conn,
        MenuItem,
        id,
        update,
        actor
      );
      res = updated;
      void didStation;
    } else {
      res = await MenuItem.findByIdAndUpdate(id, { $set: update }, { returnDocument: 'after', runValidators: false });
    }
    if (!res) return { success: false, error: "Failed to update � not found" };
    revalidateAll();
    return {
      success: true,
      message: "Menu item updated",
      itemId: String(res._id),
      imageUrl: res.imageUrl || "",
    };
  } catch (e) {
    return { success: false, error: e.message || "Failed to update menu item", code: e.code || null };
  }
}

// WP-2F: apply a MenuItem update where the effective canonical station changes.
// Runs in one transaction; revalidates any active TRACKED Recipe against the

// Dedicated, audited classification path. The ordinary updateMenuItem action
// above still refuses policy changes, so this is the only way to reclassify an
// existing MenuItem. Client identity fields are never read: the actor comes
// exclusively from the live Manager session via getManagerSession().
export async function setMenuItemInventoryPolicy(prevState, formData) {
  const { payload, error } = await getManagerSession(formData);
  if (error) return { success: false, error };
  try {
    const menuItemId =
      formData?.get?.("id")?.toString().trim() ||
      formData?.get?.("menuItemId")?.toString().trim();
    const requestedPolicy = formData?.get?.("inventoryPolicy")?.toString().trim();
    const { conn } = await getDbModels();
    const result = await classifyMenuItemInventoryPolicy(conn, {
      menuItemId,
      requestedPolicy,
      actor: {
        staffId: payload.staffId,
        role: payload.role,
      },
    });
    if (result.changed) revalidateAll();
    return {
      success: true,
      changed: result.changed,
      itemId: result.itemId,
      inventoryPolicy: result.inventoryPolicy,
      message: result.changed
        ? `Inventory classification saved as ${result.inventoryPolicy}.`
        : `Inventory classification is already ${result.inventoryPolicy}.`,
    };
  } catch (e) {
    if (isMenuPolicyChangeError(e)) return { success: false, error: e.message };
    return { success: false, error: e?.message || "Failed to change inventory classification" };
  }
}

// Narrowly scoped Server Action for beginning TRACKED recipe setup on an
// existing MenuItem: persists `inventoryPolicy: "TRACKED"` under the same live
// Manager session, open-order, policyVersion CAS, and durable audit guards
// before navigating to Recipe setup.
export async function beginMenuItemTrackedRecipeSetup(prevState, formData) {
  const { payload, error } = await getManagerSession(formData);
  if (error) return { success: false, error };
  try {
    const menuItemId =
      formData?.get?.("id")?.toString().trim() ||
      formData?.get?.("menuItemId")?.toString().trim();
    const { conn } = await getDbModels();
    const result = await beginTrackedRecipeSetup(conn, {
      menuItemId,
      actor: {
        staffId: payload.staffId,
        role: payload.role,
      },
    });
    if (result.changed) revalidateAll();
    return {
      success: true,
      changed: result.changed,
      itemId: result.itemId,
      inventoryPolicy: result.inventoryPolicy,
      message: result.changed
        ? "Inventory classification saved as TRACKED. Configure its recipe to make it orderable."
        : "Inventory classification is already TRACKED.",
    };
  } catch (e) {
    if (isMenuPolicyChangeError(e)) return { success: false, error: e.message };
    return { success: false, error: e?.message || "Failed to begin tracked recipe setup" };
  }
}

export async function deleteMenuItem(formDataOrId) {
  const authErr = await assertManager(formDataOrId);
  if (authErr) return authErr;
  const id = typeof formDataOrId === "string" ? formDataOrId : formDataOrId.get("id")?.toString() || formDataOrId.get("_id")?.toString() || formDataOrId.get("itemId")?.toString();
  if (!id) return { success: false, error: "Item id required" };
  try {
    const { MenuItem } = await getDbModels();
    // H1 soft deletion: retain the catalog row so Recipe and historical order
    // references survive. Hard deletion is never used here, so it can never
    // orphan a Recipe or destroy history. isDeleted:true excludes the item from
    // every active read path (menu, new orders, recipe writes).
    const res = await MenuItem.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true } },
      {
        $set: {
          isDeleted: true,
          deletedAt: new Date(),
          isAvailable: false,
          inStock: false,
        },
      },
      { returnDocument: 'after' }
    );
    if (!res) return { success: false, error: "Item not found or already archived" };
    revalidateAll();
    return { success: true, message: "Menu item archived; recipe and order history preserved" };
  } catch (e) {
    return { success: false, error: e.message || "Failed to archive menu item" };
  }
}

export const createMenuCategory = createCategory;
export const updateMenuCategory = updateCategory;
export const deleteMenuCategory = deleteCategory;
