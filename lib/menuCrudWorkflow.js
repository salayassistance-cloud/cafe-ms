// Pure client-side workflow & state reconciliation helpers for Menu Management
// TRACKED / UNTRACKED classification (WP-MENU-TRACKING-2B).

export function buildReconciledMenuItemSnapshot(
  existingItem,
  { form, priceNum, categories = [], activeTab, resolvedImageUrl = "" }
) {
  if (!existingItem) return existingItem;
  const catName =
    categories.find((c) => String(c._id) === String(form.category))?.name || "";
  const nextImageUrl = resolvedImageUrl || existingItem.imageUrl || "";
  return {
    ...existingItem,
    nameEn: form.nameEn.trim() || existingItem.nameEn,
    nameAm: form.nameAm.trim() || existingItem.nameAm,
    nameOm: form.nameOm.trim() || existingItem.nameOm,
    descriptionEn: form.descriptionEn.trim(),
    descriptionAm: form.descriptionAm.trim(),
    descriptionOm: form.descriptionOm.trim(),
    price: priceNum,
    category: form.category || existingItem.category,
    categoryId: form.category || existingItem.categoryId,
    categoryName: catName || existingItem.categoryName,
    imageUrl: nextImageUrl,
    image: nextImageUrl || existingItem.image,
    isSpecial: Boolean(form.isSpecial),
    isNew: Boolean(form.isNew),
    isAvailable: Boolean(form.isAvailable),
    isFasting: Boolean(form.isFasting),
    isNonFasting: Boolean(form.isNonFasting),
    targetStation: activeTab || existingItem.targetStation,
    station: activeTab || existingItem.station,
  };
}

/**
 * Orchestrate Edit-mode Configure Recipe:
 * 1. If pending MenuItem edits exist, persist them first via `updateMenuItemFn`.
 * 2. Immediately reconcile saved edits into local state + refresh, so a
 *    subsequent classification failure never leaves stale dirty state or causes
 *    image re-upload on retry.
 * 3. Persist `TRACKED` via `beginTrackedSetupFn`.
 * 4. Navigate to Recipe configuration ONLY after `beginTrackedSetupFn` succeeds.
 */
export async function runConfigureRecipeWorkflow({
  editingId,
  hasEdits,
  updateMenuItemFn,
  beginTrackedSetupFn,
  reconcileSavedItemFn,
  refreshFn,
  onTrackedPersistedFn,
  navigateFn,
  onErrorFn,
  partialFailureMessagePrefix = "",
  defaultUpdateError = "Failed to save menu item edits",
  defaultSetupError = "Failed to begin tracked recipe setup",
}) {
  let savedEditsThisAttempt = false;
  if (hasEdits) {
    const updateRes = await updateMenuItemFn(editingId);
    if (!updateRes?.success) {
      onErrorFn(updateRes?.error || defaultUpdateError);
      return { ok: false, stage: "UPDATE" };
    }
    savedEditsThisAttempt = true;
    reconcileSavedItemFn?.(updateRes);
    refreshFn?.();
  }

  const setupRes = await beginTrackedSetupFn(editingId);
  if (!setupRes?.success) {
    const baseErr = setupRes?.error || defaultSetupError;
    const msg =
      savedEditsThisAttempt && partialFailureMessagePrefix
        ? `${partialFailureMessagePrefix} ${baseErr}`.trim()
        : baseErr;
    onErrorFn(msg);
    return { ok: false, stage: "SETUP", editsSaved: savedEditsThisAttempt };
  }

  onTrackedPersistedFn?.(setupRes);
  navigateFn?.(editingId);
  return { ok: true, editsSaved: savedEditsThisAttempt };
}

/**
 * Post-create navigation & recovery for Create TRACKED:
 * - Attempts navigation BEFORE resetting the create form.
 * - If navigation throws, preserves submitted form values, clears stale
 *   success feedback, and transitions into Edit mode for `createdItemId`
 *   so retry invokes Configure Recipe (never duplicate `createMenuItem`).
 */
export function runCreateTrackedNavigation({
  createdItemId,
  wasTrackStock,
  navigateFn,
  resetCreateFormFn,
  onNavFailureFn,
  refreshFn,
}) {
  if (wasTrackStock && createdItemId) {
    try {
      navigateFn(createdItemId);
      resetCreateFormFn?.();
      return { navigated: true, recoveredToEdit: false };
    } catch (navErr) {
      onNavFailureFn?.({ createdItemId, error: navErr });
      refreshFn?.();
      return { navigated: false, recoveredToEdit: true };
    }
  }
  resetCreateFormFn?.();
  refreshFn?.();
  return { navigated: false, recoveredToEdit: false };
}
