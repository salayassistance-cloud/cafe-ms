'use client';

import React from 'react';
import { IconChefHat } from '@tabler/icons-react';
import { getLocalizedSingleString } from '@/lib/displayName';
import { safeManagerText } from '@/lib/managerUiSanitize';

/**
 * Renders the Recipes Menu ↔ Inventory list across UNKNOWN, UNTRACKED,
 * TRACKED, and ALL classification filters without exposing raw backend IDs.
 */
export default function RecipesMenuInventoryList({
  recipeClassificationFilter,
  unknownItems,
  unknownCount,
  untrackedItems,
  loadingRecipes,
  scopedRecipes,
  policyOfMenuId,
  hasRecipeIssue,
  getMenuDisplayName,
  fmtCost,
  lang,
  t,
  onCreateRecipeFor,
  onEditRecipe,
  onDeactivateRecipe,
}) {
  const unavailableLabel = t('invUnavailable') || 'Unavailable';

  if (recipeClassificationFilter === 'UNKNOWN') {
    if (unknownItems.length === 0) {
      return (
        <div className="px-4 sm:px-5 py-12 text-center">
          <p className="text-sm font-black text-[var(--c-text)]">{t('invNoUnknownCatalog')}</p>
        </div>
      );
    }

    return (
      <div className="divide-y divide-[var(--c-border-soft)]">
        <div className="px-4 sm:px-5 py-2.5 bg-[var(--c-bg)]/40 text-xs font-semibold text-[var(--c-muted)] flex items-center justify-between">
          <span>{t('invUnknownHint')}</span>
          <span>{unknownCount} {t('invAllCatalog')}</span>
        </div>
        {unknownItems.map((item) => (
          <div key={item._id || item.id} className="px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 hover:bg-[var(--c-bg)]/20">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-black text-[var(--c-text)]">
                {getMenuDisplayName(item, lang, unavailableLabel)}
              </p>
              <span className="inline-flex rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 px-2 py-0.5 text-[10px] font-black uppercase text-slate-600 dark:text-slate-300">
                {t('invUnknown') || 'Needs review'}
              </span>
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (recipeClassificationFilter === 'UNTRACKED') {
    if (untrackedItems.length === 0) {
      return (
        <div className="px-4 sm:px-5 py-12 text-center">
          <p className="text-sm font-black text-[var(--c-text)]">{t('invNoUntrackedCatalog')}</p>
          <p className="mt-1 text-xs font-medium text-[var(--c-muted)]">{t('inventoryPolicyReviewHint')}</p>
        </div>
      );
    }

    return (
      <div className="divide-y divide-[var(--c-border-soft)]">
        <div className="px-4 sm:px-5 py-2.5 bg-[var(--c-bg)]/40 text-xs font-semibold text-[var(--c-muted)] flex items-center justify-between">
          <span>{t('invUntrackedCatalogHint')}</span>
          <span>{untrackedItems.length} {t('invAllCatalog')}</span>
        </div>
        {untrackedItems.map((item) => {
          const categoryDisplay = safeManagerText(
            getLocalizedSingleString(item.category?.name || item.category, lang),
            'General',
            [item.category?._id, item.category?.id, typeof item.category === 'string' ? item.category : null]
          );
          return (
            <div key={item._id || item.id} className="px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 hover:bg-[var(--c-bg)]/20">
              <div>
                <p className="text-sm font-black text-[var(--c-text)]">
                  {getMenuDisplayName(item, lang, unavailableLabel)}
                </p>
                <div className="mt-1 flex items-center gap-2">
                  <span className="inline-flex rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2 py-0.5 text-[11px] font-bold text-[var(--c-muted)]">
                    {categoryDisplay}
                  </span>
                  {item.price != null && (
                    <span className="text-xs font-bold text-[var(--c-text)]">{fmtCost(item.price)}</span>
                  )}
                  <span className="inline-flex rounded-full bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/40 px-2 py-0.5 text-[10px] font-black uppercase text-amber-700 dark:text-amber-400">
                    {t('invUntracked') || 'Untracked'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onCreateRecipeFor(item)}
                className="inline-flex h-8 items-center justify-center rounded-xl bg-[var(--c-accent)] px-3 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm"
              >
                + {t('invCreateRecipeFor') || 'Create Recipe'}
              </button>
            </div>
          );
        })}
      </div>
    );
  }

  if (loadingRecipes) {
    return (
      <div className="p-6 space-y-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="h-20 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
        ))}
      </div>
    );
  }

  if (scopedRecipes.length === 0) {
    return (
      <div className="px-4 sm:px-5 py-12 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] text-[var(--c-muted)] mb-3"><IconChefHat size={20} className="h-5 w-5" /></div>
        <p className="text-sm font-black text-[var(--c-text)]">{t('invNoRecipes')}</p>
        <p className="mt-1 text-xs font-medium text-[var(--c-muted)] max-w-[40ch] mx-auto">{t('invRecipesGuide')} <em>Cappuccino</em> → Coffee Beans, Milk, Sugar. {t('invRecipesNoDeduct')}</p>
      </div>
    );
  }

  return (
    <div className="divide-y divide-[var(--c-border-soft)]">
      {scopedRecipes
        .filter((r) => {
          if (recipeClassificationFilter === 'ALL') return true;
          const id = String(r?.menuItemId || r?.menuItem?._id || '');
          return policyOfMenuId(id) === recipeClassificationFilter;
        })
        .map((r) => {
          const menuId = String(r?.menuItemId || r?.menuItem?._id || '');
          const savedPolicy = policyOfMenuId(menuId);
          const isTracked = savedPolicy === 'TRACKED';
          const issue = hasRecipeIssue(menuId);
          return (
            <div key={r._id || r.id} className="px-4 sm:px-5 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-black text-[var(--c-text)]">
                      {r.menuItem
                        ? safeManagerText(getMenuDisplayName(r.menuItem, lang, unavailableLabel), unavailableLabel, [r.menuItemId, r.menuItem._id, r.menuItem.id])
                        : unavailableLabel}
                    </p>
                    {r.type === 'DIRECT_ITEM' && (
                      <span className="inline-flex rounded-full border border-blue-200 bg-blue-50 dark:bg-blue-950/30 dark:border-blue-800/40 px-2 py-0.5 text-[10px] font-black uppercase text-blue-700 dark:text-blue-300">
                        1:1 Direct Item
                      </span>
                    )}
                    <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-black uppercase ${
                      isTracked
                        ? 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7]'
                        : savedPolicy === 'UNTRACKED'
                        ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/30 dark:text-amber-400'
                        : 'bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800 dark:text-slate-300'
                    }`}>
                      {isTracked ? (t('invTracked') || 'Tracked') : savedPolicy === 'UNTRACKED' ? (t('invUntracked') || 'Untracked') : (t('invUnknown') || 'Needs review')}
                    </span>
                    {issue && (
                      <span className="inline-flex rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2 py-0.5 text-[10px] font-black uppercase text-[#DC2626]">
                        {t('invRecipeIssue') || 'Recipe issue'}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 flex flex-wrap gap-1.5">
                    {(r.ingredients || []).map((ing, idx) => {
                      const rawIngName = typeof ing.inventoryItem?.name === 'object'
                        ? getLocalizedSingleString(ing.inventoryItem.name, lang)
                        : ing.inventoryItem?.name;
                      const ingDisplay = safeManagerText(
                        rawIngName,
                        unavailableLabel,
                        [ing.inventoryItemId, ing.inventoryItem?._id, ing.inventoryItem?.id]
                      );
                      return (
                        <span key={idx} className="inline-flex items-center gap-1 rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2 py-0.5 text-xs font-bold text-[var(--c-muted)]">
                          {ingDisplay}: <strong>{ing.quantity} {ing.unit}</strong>
                        </span>
                      );
                    })}
                    {(!r.ingredients || r.ingredients.length === 0) && <span className="text-xs text-[var(--c-muted)]">{t('invNoIngredients')}</span>}
                  </p>
                  <p className="mt-1 text-xs font-medium text-[var(--c-muted)]">{r.ingredients?.length || 0} {t('invIngredientsCount')} {r.isActive === false ? t('uiDisabled') : t('uiActive')}</p>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-black uppercase ${r.isActive === false ? 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]' : 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0]'}`}>{r.isActive === false ? t('uiDisabled') : t('uiActive')}</span>
                  <button type="button" onClick={() => onEditRecipe(r)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">{t('edit')}</button>
                  {r.isActive !== false && (
                    <button type="button" onClick={() => onDeactivateRecipe(r)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[#FECACA] bg-white px-2.5 text-xs font-bold text-[#DC2626]">{t('invDeactivate')}</button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
    </div>
  );
}
