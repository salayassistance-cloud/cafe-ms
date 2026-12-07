'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { safeFetchJson } from '@/lib/clientFetch';
import { getLocalizedSingleString } from '@/lib/displayName';
import { useLanguage } from '@/app/components/LanguageProvider';
import ManagerTopControls from '@/app/components/ManagerTopControls';
import RecipesMenuInventoryList from '@/app/components/RecipesMenuInventoryList';
import {
  IconAlertTriangleFilled,
  IconClipboardListFilled,
  IconChefHat,
  IconStackFilled,
  IconShieldCheck,
} from '@tabler/icons-react';
import {
  addisYMDToUTCStart,
  formatEthiopianDate,
  formatEthiopianDateTime,
} from '@/lib/ethiopianCalendar';
import {
  deriveInventoryStatus,
  availableStockOf,
} from '@/lib/inventoryStatus';
import {
  STOCK_GROUP,
  STOCK_GROUP_LABELS,
  STOCK_GROUP_VALUES,
  STOCK_ACCESS,
  EXTRA_ITEM_CATEGORY,
  stockGroupLabel,
  stationForStockGroup,
  isStockAccessEligibleGroup,
} from '@/lib/inventoryCategories';
import {
  resolveFormStockAccess,
  buildAddInventoryPayload,
  buildEditFormInitialState,
  buildEditInventoryPayload,
  isSharedStockBadgeVisible,
  formatRecipeIngredientOptionLabel,
} from '@/lib/inventorySharedStockUi';
import {
  INVENTORY_UNIT_OPTIONS,
  isValidInventoryUnit,
} from '@/lib/inventoryUnitGuard';
import {
  safeManagerText,
  formatManagerPolicyLabel,
  formatManagerAuditAction,
  formatMovementItemDisplay,
  formatAuditItemDisplay,
  formatAuditActorDisplay,
  formatExtraOptionDisplay,
  formatExtraRowDisplay,
} from '@/lib/managerUiSanitize';
import {
  buildRecipeEditPatch,
  resolveDirectStockContext,
  buildDirectStockPayload,
  INGREDIENT_ID_REQUIRED,
  INGREDIENT_QTY_INVALID,
  INGREDIENT_QTY_PRECISION,
  INGREDIENT_UNIT_REQUIRED,
  INGREDIENT_UNIT_INVALID,
  DIRECT_ITEM_SINGLE_INGREDIENT,
  DIRECT_STOCK_MENU_REQUIRED,
  DIRECT_STOCK_UNIT_REQUIRED,
  DIRECT_STOCK_UNIT_INVALID,
  DIRECT_STOCK_QTY_INVALID,
  DIRECT_STOCK_QTY_PRECISION,
  DIRECT_STOCK_INITIAL_INVALID,
  DIRECT_STOCK_MIN_INVALID,
  DIRECT_STOCK_COST_INVALID,
  DIRECT_STOCK_SHARED_ITEM_REQUIRED,
} from '@/lib/recipeEditDraft';
import {
  recipeInventoryItemId,
  resolveRecipeIngredientSelection,
} from '@/lib/recipeIngredientCandidates';
import {
  isTrackedRecipeUsable,
  resolveSavedMenuItemPolicy,
} from '@/lib/inventoryPolicy';
import {
  INVENTORY_STORE,
  INVENTORY_STORE_VALUES,
  INVENTORY_STORE_LABELS,
  inventoryStoreLabel,
} from '@/lib/inventoryStores';
import {
  availableExtraDesignationCandidates,
  buildEditExtraFormDraft,
  buildExtraDesignationPayload,
  computeWorkspaceSummaryMetrics,
  eligibleExtraStockCandidates,
  filterAlertsByWorkspaceScope,
  filterExtrasByWorkspace,
  filterItemsByWorkspaceScope,
  filterMenuItemsByWorkspaceScope,
  filterMovementsByWorkspaceScope,
  filterRecipesByWorkspaceScope,
  formatExtraApiError,
  isPreparationStationScope,
  resolveExtraWaiterDisplayUnit,
  stockGroupOfItem,
  validateExtraDesignationDraft,
} from '@/lib/managerInventoryContext';

// The only units a Manager can submit. The blank option is a "not chosen yet"
// placeholder and is rejected by the handlers below; legacy values are shown
// read-only so an unsupported stored unit is visible instead of silently
// replaced with a valid one.
const INVALID_UNIT_UI_MESSAGE = 'Invalid unit — choose g, kg, ml, L, or pcs';

function generateIdempotencyKey() {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      try {
        return crypto.randomUUID();
      } catch {}
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
    }
  }
  throw new Error('Cryptographically secure randomness is unavailable');
}

// M-2: an incomplete legacy row blocks the save instead of being filtered out
// of the PATCH body. The row number makes the offending ingredient obvious and
// the form keeps every entered value.
function recipeEditErrorMessage(result, t) {
  const row = result.index >= 0 ? ` (#${result.index + 1})` : '';
  switch (result.code) {
    case INGREDIENT_ID_REQUIRED:
      return `${t('invErrSelectItem')}${row}`;
    case INGREDIENT_QTY_INVALID:
      return `${t('invErrIngQty')}${row}`;
    case INGREDIENT_QTY_PRECISION:
      return `${t('invErrPrecision3')}${row}`;
    case INGREDIENT_UNIT_REQUIRED:
      return `${t('invErrIngUnit')}${row}`;
    case DIRECT_ITEM_SINGLE_INGREDIENT:
      return 'Direct Item (1:1) requires exactly one inventory ingredient.';
    case INGREDIENT_UNIT_INVALID:
      return `${INVALID_UNIT_UI_MESSAGE}${row}`;
    default:
      return t('invErrIngredients');
  }
}

function directStockErrorMessage(result, t) {
  switch (result?.code) {
    case DIRECT_STOCK_MENU_REQUIRED:
      return t('invErrMenuItem');
    case DIRECT_STOCK_UNIT_REQUIRED:
      return t('invErrIngUnit');
    case DIRECT_STOCK_UNIT_INVALID:
      return INVALID_UNIT_UI_MESSAGE;
    case DIRECT_STOCK_QTY_INVALID:
      return 'Quantity deducted per sale must be a number greater than 0.';
    case DIRECT_STOCK_QTY_PRECISION:
      return t('invErrPrecision3');
    case DIRECT_STOCK_INITIAL_INVALID:
      return 'Initial stock must be a number greater than or equal to 0.';
    case DIRECT_STOCK_MIN_INVALID:
      return 'Minimum stock must be a number greater than or equal to 0.';
    case DIRECT_STOCK_COST_INVALID:
      return 'Cost must be a number greater than or equal to 0.';
    case DIRECT_STOCK_SHARED_ITEM_REQUIRED:
      return 'Select an existing inventory item to link, or uncheck shared-stock linking.';
    default:
      return t('invErrCreateRecipe');
  }
}

function formatDirectStockApiError(err, t, fallbackKey = 'invErrCreateRecipe') {
  const code = err?.data?.code || err?.code;
  if (code === 'RECIPE_VERSION_CONFLICT') return t('invRecipeStaleConflict');
  if (code === 'DIRECT_ITEM_UNIT_MISMATCH') {
    return err?.message || 'Stock unit cannot be changed while linked to an existing InventoryItem.';
  }
  if (code === 'DIRECT_ITEM_EXISTING_RECIPE_CONFLICT') {
    return err?.message || 'This menu item already has a multi-ingredient recipe.';
  }
  if (code === 'DIRECT_ITEM_REQUIRES_TRACKED_POLICY') {
    return err?.message || 'This menu item must be set to Tracked before configuring direct stock.';
  }
  if (code === 'RECIPE_STOCK_AREA_MISMATCH') {
    return err?.message || 'This menu item station does not map to a valid preparation stock area.';
  }
  return err?.message || t(fallbackKey);
}

function UnitSelect({ value, onChange, className = '' }) {
  const current = value == null ? '' : String(value);
  const isOption = INVENTORY_UNIT_OPTIONS.some((u) => u.value === current);
  return (
    <select
      value={current}
      onChange={(e) => onChange(e.target.value)}
      className={`h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30 ${className}`}
    >
      <option value="">—</option>
      {INVENTORY_UNIT_OPTIONS.map((u) => (
        <option key={u.value} value={u.value}>{u.label}</option>
      ))}
      {current && !isOption && (
        <option value={current}>
          {isValidInventoryUnit(current) ? `${current} — approved alias` : `${current} — legacy / invalid`}
        </option>
      )}
    </select>
  );
}

// WP-2C: one shared candidate picker for Recipe Add and Edit. Only inventory in
// the selected MenuItem's canonical stock area is offered. A stored ingredient
// that is legacy/incompatible stays visible as a selected option (it is never
// dropped or silently replaced) and is explained to the Manager.
function RecipeIngredientItemSelect({
  items,
  menuItem,
  value,
  onChange,
  fallbackLabel = '',
  t,
}) {
  const selection = resolveRecipeIngredientSelection({
    items,
    menuItem,
    selectedId: value,
  });
  const legacyLabel =
    fallbackLabel ||
    safeManagerText(
      selection.selectedItem?.name,
      t('invUnavailable') || 'Unavailable',
      [selection.selectedId]
    );
  const noMenu = !menuItem;

  return (
    <>
      <select
        value={value == null ? '' : String(value)}
        onChange={(e) => onChange(e.target.value)}
        className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
      >
        <option value="">{t('invSelectItem')}</option>
        {selection.candidates.map((it) => {
          const id = recipeInventoryItemId(it);
          const optionLabel = formatRecipeIngredientOptionLabel(it, selection.stockGroup, {
            sharedWord: t('invStockAccessOwnerLabel') || 'Shared',
            getGroupLabel: (g) =>
              t(`invStockGroup${g.charAt(0)}${g.slice(1).toLowerCase()}`) ||
              stockGroupLabel(g),
          });
          return (
            <option key={id} value={id}>
              {optionLabel}
            </option>
          );
        })}
        {selection.isSelectedLegacy && (
          <option value={selection.selectedId}>
            {legacyLabel} — {t('invRecipeLegacyIngredientOption')}
          </option>
        )}
      </select>
      {selection.isSelectedLegacy && (
        <p className="mt-1 text-[11px] font-semibold leading-snug text-amber-700 dark:text-amber-400">
          {t('invRecipeLegacyIngredientWarning')}
        </p>
      )}
      {!selection.isSelectedLegacy && noMenu && (
        <p className="mt-1 text-[11px] font-medium leading-snug text-[var(--c-muted)]">
          {t('invRecipeSelectMenuItemHint')}
        </p>
      )}
      {!selection.isSelectedLegacy && !noMenu && selection.candidates.length === 0 && (
        <p className="mt-1 text-[11px] font-medium leading-snug text-[var(--c-muted)]">
          {t('invRecipeNoEligibleItems')}
        </p>
      )}
    </>
  );
}

// WP-2U: Direct-Stock Configuration panel for DIRECT_ITEM MenuItems.
// Replaces the ingredient-builder UI so the Manager never has to create or
// select an ingredient merely to configure a directly stocked MenuItem.
function DirectStockPanel({
  menuItem,
  existingRecipe = null,
  items = [],
  form,
  onChange,
  getMenuDisplayName,
  fmtCost,
  t,
}) {
  const ctx = resolveDirectStockContext({ menuItem, recipe: existingRecipe, items });
  const linked = ctx.linkedInventoryItem;
  const isExisting = ctx.hasExistingDirectItem;
  const unitValue = isExisting && linked?.unit ? linked.unit : (form.unit ?? 'pcs');

  return (
    <div className="rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--c-border-soft)] pb-2.5">
        <div>
          <span className="text-xs font-black uppercase tracking-wide text-[var(--c-text)]">
            Direct Stock
          </span>
          <p className="text-[11px] font-medium text-[var(--c-muted)]">
            Track this menu item directly as a stocked product. Configure the stock unit and quantity deducted per sale.
          </p>
        </div>
        {ctx.stockAreaLabel && (
          <span className="inline-flex items-center rounded-full border border-[var(--c-border-soft)] bg-[var(--c-bg)] px-2.5 py-0.5 text-[11px] font-bold text-[var(--c-text)]">
            {ctx.station} → {ctx.stockAreaLabel}
          </span>
        )}
      </div>

      <div className="grid gap-2 sm:grid-cols-2 text-xs">
        <div>
          <span className="block text-[11px] font-bold text-[var(--c-muted)]">{t('invMenuItem')}</span>
          <span className="font-bold text-[var(--c-text)]">
            {menuItem ? getMenuDisplayName(menuItem) : 'Select a menu item above'}
          </span>
        </div>
        <div>
          <span className="block text-[11px] font-bold text-[var(--c-muted)]">Resolved Stock Area</span>
          <span className="font-semibold text-[var(--c-text)]">
            {ctx.stockAreaLabel ? `${ctx.station} (${ctx.stockAreaLabel})` : '—'}
          </span>
        </div>
      </div>

      {isExisting && linked ? (
        <div className="rounded-xl border border-[var(--c-border-soft)] bg-[var(--c-bg)]/40 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-black uppercase tracking-wide text-[var(--c-muted)]">
              Linked InventoryItem
            </span>
            <span className="text-xs font-bold text-[var(--c-text)]">{linked.name}</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
            <div>
              <span className="block text-[10px] font-bold text-[var(--c-muted)]">Current Stock</span>
              <span className="font-bold text-[var(--c-text)]">
                {linked.currentStock != null ? `${linked.currentStock} ${linked.unit || ''}` : '—'}
              </span>
            </div>
            {linked.reservedStock != null && (
              <div>
                <span className="block text-[10px] font-bold text-[var(--c-muted)]">Reserved</span>
                <span className="font-bold text-[var(--c-text)]">{linked.reservedStock}</span>
              </div>
            )}
            {linked.currentStock != null && linked.reservedStock != null && (
              <div>
                <span className="block text-[10px] font-bold text-[var(--c-muted)]">Available</span>
                <span className="font-bold text-[var(--c-text)]">
                  {Math.max(0, availableStockOf(linked.currentStock, linked.reservedStock))}
                </span>
              </div>
            )}
            {linked.minimumStock != null && (
              <div>
                <span className="block text-[10px] font-bold text-[var(--c-muted)]">Minimum Stock</span>
                <span className="font-bold text-[var(--c-text)]">{linked.minimumStock}</span>
              </div>
            )}
            {linked.cost != null && (
              <div>
                <span className="block text-[10px] font-bold text-[var(--c-muted)]">Cost</span>
                <span className="font-bold text-[var(--c-text)]">{fmtCost(linked.cost)}</span>
              </div>
            )}
          </div>
          <p className="text-[11px] font-medium text-[var(--c-muted)]">
            Existing stock balances, reservations, and unit ({linked.unit}) are preserved. Use Stock Receive or Adjustment to change physical counts.
          </p>
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">Stock Unit *</span>
          {ctx.isUnitLocked || form.useSharedStock ? (
            <input
              type="text"
              readOnly
              value={unitValue}
              aria-label="Stock Unit (locked to linked inventory item)"
              className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-[var(--c-bg)]/60 px-3 text-sm font-semibold text-[var(--c-muted)] cursor-not-allowed"
            />
          ) : (
            <UnitSelect
              value={unitValue}
              onChange={(v) => onChange({ ...form, unit: v })}
            />
          )}
        </label>
        <label className="block">
          <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">
            Quantity Deducted Per Sale *
          </span>
          <input
            type="number"
            min="0.001"
            step="0.001"
            value={form.quantityPerSale}
            onChange={(e) => onChange({ ...form, quantityPerSale: e.target.value })}
            placeholder="1"
            className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
          />
        </label>
      </div>

      {!isExisting && (
        <>
          {!form.useSharedStock && (
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block">
                <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">
                  Initial Stock (Main Store)
                </span>
                <input
                  type="number"
                  min="0"
                  step="0.001"
                  value={form.initialStock}
                  onChange={(e) => onChange({ ...form, initialStock: e.target.value })}
                  placeholder="0"
                  className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">
                  Minimum Stock
                </span>
                <input
                  type="number"
                  min="0"
                  step="0.001"
                  value={form.minimumStock}
                  onChange={(e) => onChange({ ...form, minimumStock: e.target.value })}
                  placeholder="0"
                  className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">
                  Cost
                </span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.cost}
                  onChange={(e) => onChange({ ...form, cost: e.target.value })}
                  placeholder="0.00"
                  className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                />
              </label>
            </div>
          )}

          <div className="pt-1 border-t border-[var(--c-border-soft)] space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(form.useSharedStock)}
                onChange={(e) =>
                  onChange({
                    ...form,
                    useSharedStock: e.target.checked,
                    sharedInventoryItemId: e.target.checked ? form.sharedInventoryItemId : '',
                  })
                }
                className="h-4 w-4 rounded border-[var(--c-border-soft)]"
              />
              <span className="text-[11px] font-bold text-[var(--c-muted)]">
                Advanced: Link to existing inventory item instead (shared stock)
              </span>
            </label>
            {form.useSharedStock && (
              <label className="block">
                <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">
                  Existing Inventory Item *
                </span>
                <RecipeIngredientItemSelect
                  items={items}
                  menuItem={menuItem}
                  value={form.sharedInventoryItemId || ''}
                  onChange={(v) => {
                    const picked = items.find((it) => String(it._id || it.id) === String(v));
                    onChange({
                      ...form,
                      sharedInventoryItemId: v,
                      unit: picked?.unit || form.unit,
                    });
                  }}
                  t={t}
                />
              </label>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// Phase F — Recipe System: Menu ↔ Inventory relationship layer
// No stock deduction, no order hooks, presentation + CRUD only.

const TABS = [
  { key: 'stock', label: 'Stock' },
  { key: 'movements', label: 'Movements' },
  { key: 'suppliers', label: 'Suppliers' },
  { key: 'recipes', label: 'Recipes' },
  { key: 'reports', label: 'Reports' },
];

// Three physically separate stock areas (KITCHEN, BARISTA, JEBENA) plus ALL.
// `ALL` is a view/report scope only; it never changes an item's persisted group.
const STOCK_GROUP_FILTERS = [
  { key: 'ALL', label: 'All Stock', labelKey: 'invStockGroupAll' },
  ...STOCK_GROUP_VALUES.map((key) => ({
    key,
    label: STOCK_GROUP_LABELS[key],
    labelKey: `invStockGroup${key.charAt(0)}${key.slice(1).toLowerCase()}`,
  })),
];

const EMPTY_EXTRA_FORM = {
  inventoryItemId: '',
  isAvailable: true,
};

function statusCls(status) {
  const s = String(status).toLowerCase();
  if (s === 'low stock') return 'bg-[#FEF3C7] text-[#92400E] border-[#FDE68A] dark:bg-[rgba(255,214,0,0.14)] dark:text-[#FF8A3D] dark:border-[#FFD600]/20';
  if (s === 'out of stock') return 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA] dark:bg-[#2A2B36] dark:text-[#FCA5A5] dark:border-[#2A2B36]';
  return 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7] dark:border-[#10B981]/20';
}

function fmtCost(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return `ETB ${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

// `Number(missing)` is NaN and `NaN ?? 0` stays NaN — never render "NaN".
function numOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// Business timestamps are Addis wall-clock, never browser-local formatting.
function fmtDateTime(iso, lang) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return formatEthiopianDateTime(d, lang === 'en' ? 'en' : 'am');
  } catch {
    return '—';
  }
}

const MOVEMENT_TYPE_KEYS = {
  IN: 'invMovementIn',
  OUT: 'invMovementOut',
  ADJUSTMENT: 'invMovementAdjustment',
};

// Canonical Phase F: transport YYYY-MM-DD (Addis wall) → Ethiopian business
// date for display. Never browser-local formatting for business dates.
function fmtTrendDate(ymd, lang) {
  try {
    const start = addisYMDToUTCStart(ymd);
    if (!start) return String(ymd || '—');
    return formatEthiopianDate(start, lang === 'en' ? 'en' : 'am');
  } catch {
    return String(ymd || '—');
  }
}

function getMenuDisplayName(m, lang = 'en', fallback = '—') {
  if (!m) return fallback;
  const resolved = getLocalizedSingleString(m.name || m.title || m.displayName, lang);
  return safeManagerText(resolved, fallback, [m._id, m.id]);
}

export default function InventoryUI({ menuPolicies = {} }) {
  const { t, lang } = useLanguage();
  const [activeTab, setActiveTab] = useState('stock');
  const [returnToUrl, setReturnToUrl] = useState('');
  const handledDeepLink = useRef(false);

  // Data
  const [items, setItems] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [recipes, setRecipes] = useState([]);
  const [menuItems, setMenuItems] = useState([]);
  const [extras, setExtras] = useState([]);
  const [loadingItems, setLoadingItems] = useState(true);
  const [loadingSuppliers, setLoadingSuppliers] = useState(true);
  const [loadingRecipes, setLoadingRecipes] = useState(true);
  const [loadingMenu, setLoadingMenu] = useState(true);
  const [loadingExtras, setLoadingExtras] = useState(true);
  const [itemsError, setItemsError] = useState('');
  const [suppliersError, setSuppliersError] = useState('');
  const [recipesError, setRecipesError] = useState('');
  const [extrasError, setExtrasError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Workspace context across Stock, Movements, and Recipes.
  const [stockGroupFilter, setStockGroupFilter] = useState('ALL');
  const [stockSearch, setStockSearch] = useState('');
  const [stockStatusFilter, setStockStatusFilter] = useState('ALL');
  const [stockPage, setStockPage] = useState(1);
  const STOCK_PAGE_SIZE = 25;

  // Extra Items — sellable wrappers around an existing InventoryItem. No recipe.
  const [showExtraAdd, setShowExtraAdd] = useState(false);
  const [extraForm, setExtraForm] = useState(EMPTY_EXTRA_FORM);
  const [extraBusy, setExtraBusy] = useState(false);
  const [extraFormError, setExtraFormError] = useState('');
  const [editExtra, setEditExtra] = useState(null);
  const [editExtraForm, setEditExtraForm] = useState(EMPTY_EXTRA_FORM);
  const [editExtraBusy, setEditExtraBusy] = useState(false);
  const [editExtraError, setEditExtraError] = useState('');

  // Stock movements + audit trail + server-authoritative low-stock alerts.
  // These endpoints existed with no UI consumer; wiring them (read-only for
  // movements/audits, waste POST) keeps the Manager view consistent with the
  // reservation/deduction trail instead of a separate presentation-only cache.
  const [movements, setMovements] = useState([]);
  const [loadingMovements, setLoadingMovements] = useState(true);
  const [movementsError, setMovementsError] = useState('');
  const [movementItemId, setMovementItemId] = useState('');
  const [movementTypeFilter, setMovementTypeFilter] = useState('ALL');
  const [movementSubTab, setMovementSubTab] = useState('movements');
  const [recipeClassificationFilter, setRecipeClassificationFilter] = useState('ALL');
  const [audits, setAudits] = useState([]);
  const [loadingAudits, setLoadingAudits] = useState(true);
  const [auditsError, setAuditsError] = useState('');
  const [alerts, setAlerts] = useState(null);
  const [loadingAlerts, setLoadingAlerts] = useState(true);
  const [alertsError, setAlertsError] = useState('');

  // Record Waste — writes StockMovement(OUT, reason Waste) + InventoryAudit in
  // one server transaction; the server refuses to consume reserved stock.
  const [wasteForm, setWasteForm] = useState({ itemId: '', storeId: '', quantity: '', notes: '' });
  const [wasteBusy, setWasteBusy] = useState(false);
  const [wasteError, setWasteError] = useState('');

  // Add Item form
  const [showAdd, setShowAdd] = useState(false);
  const [addForm, setAddForm] = useState({ name: '', category: '', stockGroup: '', stockAccess: STOCK_ACCESS.OWN_STATION, unit: '', currentStock: '', minimumStock: '', cost: '', supplier: '' });
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');

  // WP-3.9.1 (OD-02): Enable multi-store tracking on legacy items
  const [enableStoresModalItem, setEnableStoresModalItem] = useState(null);
  const [enableStoresSubmitting, setEnableStoresSubmitting] = useState(false);
  const [enableStoresError, setEnableStoresError] = useState('');

  // Idempotency draft persistence — scoped to active receiving draft, survives reload for transient/ambiguous retry
  // Cleared only on confirmed success or explicit Cancel/Close. Fingerprint prevents silently reusing a key for a changed payload.
  // Edit Item
  const [editItem, setEditItem] = useState(null);
  const [editForm, setEditForm] = useState({ name: '', category: '', stockGroup: '', stockAccess: STOCK_ACCESS.OWN_STATION, unit: '', minimumStock: '', cost: '', supplier: '' });
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');

  // Add Supplier
  const [showSupAdd, setShowSupAdd] = useState(false);
  const [supForm, setSupForm] = useState({ name: '', contact: '', address: '', status: 'Active' });
  const [supBusy, setSupBusy] = useState(false);
  const [supError, setSupError] = useState('');

  // Edit Supplier
  const [editSup, setEditSup] = useState(null);
  const [editSupForm, setEditSupForm] = useState({ name: '', contact: '', address: '', status: '' });
  const [editSupBusy, setEditSupBusy] = useState(false);
  const [editSupError, setEditSupError] = useState('');

  // Dashboard
  const [dashboard, setDashboard] = useState(null);
  const [loadingDashboard, setLoadingDashboard] = useState(true);
  const [dashboardError, setDashboardError] = useState('');

  // Food Cost Analytics (H6.1)
  const [foodCostData, setFoodCostData] = useState(null);
  const [loadingFoodCost, setLoadingFoodCost] = useState(true);
  const [foodCostError, setFoodCostError] = useState('');

  // Recipe — Add
  const [showRecipeAdd, setShowRecipeAdd] = useState(false);
  const [recipeForm, setRecipeForm] = useState({
    menuItemId: '',
    type: 'RECIPE',
    ingredients: [{ inventoryItemId: '', quantity: '', unit: '' }],
    directStock: {
      unit: 'pcs',
      quantityPerSale: '1',
      initialStock: '0',
      minimumStock: '0',
      cost: '0',
      useSharedStock: false,
      sharedInventoryItemId: '',
    },
  });
  const [recipeBusy, setRecipeBusy] = useState(false);
  const [recipeError, setRecipeError] = useState('');

  // Recipe — Edit
  const [editRecipe, setEditRecipe] = useState(null);
  const [editRecipeForm, setEditRecipeForm] = useState({
    menuItemId: '',
    type: 'RECIPE',
    ingredients: [],
    directStock: { unit: 'pcs', quantityPerSale: '1' },
    isActive: true,
  });
  const [editRecipeBusy, setEditRecipeBusy] = useState(false);
  const [editRecipeError, setEditRecipeError] = useState('');

  // Parse deep-link query parameters on client mount: ?tab=recipes&createMenuId=...&returnTo=...
  // Declared after all state hooks and deferred into a timeout callback so Strict Mode
  // and react-hooks/set-state-in-effect remain satisfied without cascading sync renders.
  useEffect(() => {
    if (handledDeepLink.current || typeof window === 'undefined') return;
    const timeoutId = setTimeout(() => {
      if (handledDeepLink.current) return;
      try {
        const params = new URLSearchParams(window.location.search);
        const tabParam = params.get('tab');
        const createMenuId = params.get('createMenuId');
        const rawReturnTo = params.get('returnTo');
        let safeReturn = '';
        if (rawReturnTo && typeof rawReturnTo === 'string') {
          const trimmed = rawReturnTo.trim();
          if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
            safeReturn = trimmed;
          }
        }
        if (safeReturn) setReturnToUrl(safeReturn);
        if (tabParam === 'recipes') {
          setActiveTab('recipes');
          if (createMenuId) {
            setShowRecipeAdd(true);
            setRecipeForm((prev) => ({ ...prev, menuItemId: createMenuId }));
          }
        }
        handledDeepLink.current = true;
      } catch {}
    }, 0);
    return () => clearTimeout(timeoutId);
  }, []);

  const fetchItems = useCallback(async () => {
    setLoadingItems(true);
    setItemsError('');
    try {
      const data = await safeFetchJson('/api/inventory/items', { cache: 'no-store' });
      const list = data?.data?.items || data?.items || [];
      setItems(Array.isArray(list) ? list : []);
    } catch (err) {
      const m = err?.message || 'Failed to load inventory';
      if (err?.status === 401) setItemsError(t('invErrUnauthorized'));
      else if (err?.status === 403) setItemsError(t('invErrForbidden'));
      else setItemsError(m);
    } finally {
      setLoadingItems(false);
    }
  }, [t]);

  const fetchSuppliers = useCallback(async () => {
    setLoadingSuppliers(true);
    setSuppliersError('');
    try {
      const data = await safeFetchJson('/api/inventory/suppliers', { cache: 'no-store' });
      const list = data?.data?.suppliers || data?.suppliers || [];
      setSuppliers(Array.isArray(list) ? list : []);
    } catch (err) {
      const m = err?.message || 'Failed to load suppliers';
      if (err?.status === 401) setSuppliersError(t('invErrUnauthorized'));
      else if (err?.status === 403) setSuppliersError(t('invErrForbidden'));
      else setSuppliersError(m);
    } finally {
      setLoadingSuppliers(false);
    }
  }, [t]);

  const fetchRecipes = useCallback(async () => {
    setLoadingRecipes(true);
    setRecipesError('');
    try {
      const data = await safeFetchJson('/api/recipes', { cache: 'no-store' });
      const list = data?.data?.recipes || data?.recipes || [];
      setRecipes(Array.isArray(list) ? list : []);
    } catch (err) {
      const m = err?.message || 'Failed to load recipes';
      if (err?.status === 401) setRecipesError(t('invErrUnauthorized'));
      else if (err?.status === 403) setRecipesError(t('invErrForbidden'));
      else setRecipesError(m);
    } finally {
      setLoadingRecipes(false);
    }
  }, [t]);

  const fetchMenu = useCallback(async () => {
    setLoadingMenu(true);
    try {
      const data = await safeFetchJson('/api/menu?all=true', { cache: 'no-store' });
      const list = data?.data?.items || data?.items || [];
      setMenuItems(Array.isArray(list) ? list : []);
    } catch {
      // fallback try without all
      try {
        const data2 = await safeFetchJson('/api/menu', { cache: 'no-store' });
        const list2 = data2?.data?.items || data2?.items || [];
        setMenuItems(Array.isArray(list2) ? list2 : []);
      } catch {
        setMenuItems([]);
      }
    } finally {
      setLoadingMenu(false);
    }
  }, []);

  const fetchExtras = useCallback(async () => {
    setLoadingExtras(true);
    setExtrasError('');
    try {
      const data = await safeFetchJson('/api/extra-items', { cache: 'no-store' });
      const list = data?.data?.items || data?.items || [];
      setExtras(Array.isArray(list) ? list : []);
    } catch (err) {
      const m = err?.message || 'Failed to load Extra Items';
      if (err?.status === 401) setExtrasError(t('invErrUnauthorized'));
      else if (err?.status === 403) setExtrasError(t('invErrForbidden'));
      else setExtrasError(m);
    } finally {
      setLoadingExtras(false);
    }
  }, [t]);

  const effectiveDashboardScope =
    stockGroupFilter === 'KITCHEN' || stockGroupFilter === 'BARISTA' || stockGroupFilter === 'JEBENA'
      ? stockGroupFilter
      : 'ALL';

  const dashboardSeqRef = useRef(0);
  const fetchDashboard = useCallback(async () => {
    const reqId = ++dashboardSeqRef.current;
    setLoadingDashboard(true);
    setDashboardError('');
    setDashboard(null);
    try {
      const data = await safeFetchJson(
        `/api/manager/inventory-dashboard?stockGroup=${encodeURIComponent(effectiveDashboardScope)}`,
        { cache: 'no-store' }
      );
      if (reqId !== dashboardSeqRef.current) return;
      const payload = data?.data || data || {};
      setDashboard(payload);
    } catch (err) {
      if (reqId !== dashboardSeqRef.current) return;
      const m = err?.message || 'Failed to load dashboard';
      if (err?.status === 401) setDashboardError(t('invErrUnauthorized'));
      else if (err?.status === 403) setDashboardError(t('invErrForbidden'));
      else setDashboardError(m);
    } finally {
      if (reqId === dashboardSeqRef.current) {
        setLoadingDashboard(false);
      }
    }
  }, [t, effectiveDashboardScope]);

  const foodCostSeqRef = useRef(0);
  const fetchFoodCost = useCallback(async () => {
    const reqId = ++foodCostSeqRef.current;
    setLoadingFoodCost(true);
    setFoodCostError('');
    setFoodCostData(null);
    try {
      const data = await safeFetchJson(
        `/api/manager/food-cost-analytics?stockGroup=${encodeURIComponent(effectiveDashboardScope)}`,
        { cache: 'no-store' }
      );
      if (reqId !== foodCostSeqRef.current) return;
      const payload = data?.data || data || {};
      setFoodCostData(payload);
    } catch (err) {
      if (reqId !== foodCostSeqRef.current) return;
      const m = err?.message || 'Failed to load food cost';
      if (err?.status === 401) setFoodCostError(t('invErrUnauthorized'));
      else if (err?.status === 403) setFoodCostError(t('invErrForbidden'));
      else setFoodCostError(m);
    } finally {
      if (reqId === foodCostSeqRef.current) {
        setLoadingFoodCost(false);
      }
    }
  }, [t, effectiveDashboardScope]);

  // Movements/audits/alerts are read-only Manager views over the same
  // collections the reservation lifecycle writes. No polling/SSE: explicit
  // refresh only, so the displayed snapshot is always deliberate.
  const movementSeqRef = useRef(0);
  const fetchMovements = useCallback(async (itemId) => {
    const seq = ++movementSeqRef.current;
    setLoadingMovements(true);
    setMovementsError('');
    setMovements([]);
    try {
      const params = new URLSearchParams();
      if (itemId) params.set('item', itemId);
      params.set('stockGroup', effectiveDashboardScope);
      const data = await safeFetchJson(`/api/inventory/movements?${params.toString()}`, { cache: 'no-store' });
      if (seq !== movementSeqRef.current) return;
      const list = data?.data?.movements || data?.movements || [];
      setMovements(Array.isArray(list) ? list : []);
    } catch (err) {
      if (seq !== movementSeqRef.current) return;
      const m = err?.message || 'Failed to load stock movements';
      if (err?.status === 401) setMovementsError(t('invErrUnauthorized'));
      else if (err?.status === 403) setMovementsError(t('invErrForbidden'));
      else setMovementsError(m);
    } finally {
      if (seq === movementSeqRef.current) {
        setLoadingMovements(false);
      }
    }
  }, [t, effectiveDashboardScope]);

  const fetchAudits = useCallback(async () => {
    setLoadingAudits(true);
    setAuditsError('');
    try {
      const data = await safeFetchJson('/api/inventory/audits?limit=100', { cache: 'no-store' });
      const list = data?.data?.audits || data?.audits || [];
      setAudits(Array.isArray(list) ? list : []);
    } catch (err) {
      const m = err?.message || 'Failed to load audit trail';
      if (err?.status === 401) setAuditsError(t('invErrUnauthorized'));
      else if (err?.status === 403) setAuditsError(t('invErrForbidden'));
      else setAuditsError(m);
    } finally {
      setLoadingAudits(false);
    }
  }, [t]);

  const alertsSeqRef = useRef(0);
  const fetchAlerts = useCallback(async () => {
    const reqId = ++alertsSeqRef.current;
    setLoadingAlerts(true);
    setAlertsError('');
    setAlerts({ lowStock: [], outOfStock: [] });
    try {
      const data = await safeFetchJson(
        `/api/manager/inventory-alerts?stockGroup=${encodeURIComponent(effectiveDashboardScope)}`,
        { cache: 'no-store' }
      );
      if (reqId !== alertsSeqRef.current) return;
      const payload = data?.data || data || {};
      setAlerts({
        lowStock: Array.isArray(payload.lowStock) ? payload.lowStock : [],
        outOfStock: Array.isArray(payload.outOfStock) ? payload.outOfStock : [],
      });
    } catch (err) {
      if (reqId !== alertsSeqRef.current) return;
      const m = err?.message || 'Failed to load stock alerts';
      if (err?.status === 401) setAlertsError(t('invErrUnauthorized'));
      else if (err?.status === 403) setAlertsError(t('invErrForbidden'));
      else setAlertsError(m);
    } finally {
      if (reqId === alertsSeqRef.current) {
        setLoadingAlerts(false);
      }
    }
  }, [t, effectiveDashboardScope]);

  const handleRecordWaste = async (e) => {
    e.preventDefault();
    setWasteError('');
    if (!wasteForm.itemId) {
      setWasteError(t('invErrSelectItem'));
      return;
    }
    const qty = Number(wasteForm.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      setWasteError(t('invErrWasteQty'));
      return;
    }
    const storeId = wasteForm.storeId || 'MAIN';
    const key = generateIdempotencyKey();
    setWasteBusy(true);
    try {
      await safeFetchJson('/api/inventory/waste', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          itemId: wasteForm.itemId,
          quantity: qty,
          storeId,
          notes: wasteForm.notes ? wasteForm.notes.trim() : undefined,
          idempotencyKey: key,
        }),
      });
      setSuccessMsg(t('invWasteRecorded'));
      setWasteForm({ itemId: '', storeId: '', quantity: '', notes: '' });
      // Server decremented currentStock atomically; refresh every derivation
      // (items, movements, audit trail, alerts) instead of patching local state.
      try {
        await Promise.all([
          fetchItems(),
          fetchDashboard(),
          fetchMovements(movementItemId),
          fetchAudits(),
          fetchAlerts(),
        ]);
      } catch (refreshErr) {
        setItemsError('Waste recorded, but background refresh failed. Click Refresh to update stock view.');
      }
    } catch (err) {
      setWasteError(err?.message || t('invErrWaste'));
    } finally {
      setWasteBusy(false);
    }
  };

  useEffect(() => {
    // Defer initial data load to avoid cascading render; callbacks set state outside direct effect body (subscription pattern)
    const timeoutId = setTimeout(() => {
      fetchItems();
      fetchSuppliers();
      fetchRecipes();
      fetchMenu();
      fetchExtras();
      fetchDashboard();
      fetchFoodCost();
      fetchMovements('');
      fetchAudits();
      fetchAlerts();
    }, 0);
    return () => clearTimeout(timeoutId);
  }, [fetchItems, fetchSuppliers, fetchRecipes, fetchMenu, fetchExtras, fetchDashboard, fetchFoodCost, fetchMovements, fetchAudits, fetchAlerts]);

  useEffect(() => {
    if (successMsg) {
      const t = setTimeout(() => setSuccessMsg(''), 4000);
      return () => clearTimeout(t);
    }
  }, [successMsg]);

  // Dashboard derived from real server-side aggregation (`overviewByScope` / `overview`),
  // scoped to the selected workspace context. Falls back to loaded items only if
  // dashboard aggregation is unavailable.
  const availableOf = (it) => availableStockOf(it.currentStock, it.reservedStock);
  const statusOf = (it) =>
    deriveInventoryStatus(it.currentStock, it.minimumStock, it.reservedStock);
  const overviewByScope = dashboard?.overviewByScope || null;
  const overview = dashboard?.overview || null;
  const kpiMetrics = computeWorkspaceSummaryMetrics(
    items,
    stockGroupFilter,
    overviewByScope || overview,
    items.length >= 200
  );
  const totalItems = kpiMetrics.totalItems;
  const kpiLowStockCount = kpiMetrics.lowStockCount;
  const kpiOutOfStockCount = kpiMetrics.outOfStockCount;
  const kpiInStockCount = kpiMetrics.inStockCount;
  const kpiInventoryValue = kpiMetrics.inventoryValue;
  const loadingKpis = loadingDashboard && !dashboard && loadingItems;
  const kpiUnavailable =
    (Boolean(dashboardError) && !dashboard && Boolean(itemsError)) ||
    (kpiMetrics.source !== 'server_overview' && Boolean(itemsError));

  // Inventory Classification comes from the canonical saved inventoryPolicy
  // supplied by the Manager-only server page. Recipe presence is a separate
  // health signal: it never changes a saved classification.
  const menuItemByMenuId = new Map(
    menuItems.map((m) => [String(m._id || m.id), m])
  );
  const policyOfMenuItem = (m) =>
    resolveSavedMenuItemPolicy(menuPolicies, String(m?._id || m?.id || ''));
  const policyOfMenuId = (id) =>
    resolveSavedMenuItemPolicy(menuPolicies, String(id || ''));
  const recipeByMenuId = new Map();
  for (const r of (Array.isArray(recipes) ? recipes : [])) {
    const key = String(r?.menuItemId || r?.menuItem?._id || '');
    if (key && !recipeByMenuId.has(key)) recipeByMenuId.set(key, r);
  }
  const scopedMenuItems = filterMenuItemsByWorkspaceScope(menuItems, stockGroupFilter);
  const scopedRecipes = filterRecipesByWorkspaceScope(recipes, menuItemByMenuId, stockGroupFilter);
  // A saved TRACKED item with a missing/inactive/invalid Recipe is still
  // TRACKED; its issue is reported separately rather than reclassifying it.
  const hasRecipeIssue = (id) =>
    policyOfMenuId(id) === 'TRACKED' &&
    !isTrackedRecipeUsable(recipeByMenuId.get(String(id || '')));
  const trackedItems = scopedMenuItems.filter((m) => policyOfMenuItem(m) === 'TRACKED');
  const untrackedItems = scopedMenuItems.filter((m) => policyOfMenuItem(m) === 'UNTRACKED');
  const unknownItems = scopedMenuItems.filter((m) => policyOfMenuItem(m) === 'UNKNOWN');
  const trackedCount = trackedItems.length;
  const untrackedCount = untrackedItems.length;
  const unknownCount = unknownItems.length;

  const itemNameOf = (itemId) => {
    if (!itemId) return '—';
    const found = items.find((it) => String(it._id || it.id) === String(itemId));
    return safeManagerText(found?.name, t('invUnavailable') || 'Unavailable', [itemId]);
  };
  // WP-2C: Recipe ingredient candidates are derived from the currently selected
  // MenuItem via the canonical station → stockGroup helpers. A missing menu item
  // (legacy reference or still loading) yields no new candidates rather than an
  // unsafe unfiltered list.
  const recipeMenuOf = (menuId) =>
    menuItemByMenuId.get(String(menuId || '')) || null;
  const supplierNameOf = (supplierId) => {
    if (!supplierId) return '';
    const found = suppliers.find((s) => String(s._id || s.id) === String(supplierId));
    return found?.name || '';
  };

  const stockGroupOf = (it) => stockGroupOfItem(it);
  const scopedItems = filterItemsByWorkspaceScope(items, stockGroupFilter);
  const visibleItems = filterItemsByWorkspaceScope(
    items,
    stockGroupFilter,
    stockSearch,
    stockStatusFilter
  );
  const stockTotalPages = Math.max(1, Math.ceil(visibleItems.length / STOCK_PAGE_SIZE));
  const safeStockPage = Math.min(stockPage, stockTotalPages);
  const pagedItems = visibleItems.slice(
    (safeStockPage - 1) * STOCK_PAGE_SIZE,
    safeStockPage * STOCK_PAGE_SIZE
  );
  const visibleAlerts = filterAlertsByWorkspaceScope(alerts, items, stockGroupFilter);
  const visibleMovements = filterMovementsByWorkspaceScope(
    movements,
    items,
    stockGroupFilter,
    movementTypeFilter
  );
  const unassignedItemCount =
    overviewByScope?.UNASSIGNED?.totalItems ??
    items.filter((it) => !stockGroupOf(it)).length;

  const isAddDraftDirty = () => {
    return !!(
      addForm.name.trim() ||
      addForm.category.trim() ||
      addForm.unit.trim() ||
      addForm.currentStock !== '' ||
      addForm.minimumStock !== '' ||
      addForm.cost !== '' ||
      addForm.supplier
    );
  };

  const handleWorkspaceChange = (targetKey) => {
    if (targetKey === stockGroupFilter) return;
    if (showAdd && isAddDraftDirty()) {
      const confirmDiscard = confirm(
        t('invConfirmDiscardDraft') ||
          'You have an unsaved item in progress. Discard this draft to switch workspaces?'
      );
      if (!confirmDiscard) return;
    }
    setStockGroupFilter(targetKey);
    setStockPage(1);
    const nextGroup =
      targetKey !== 'ALL' && targetKey !== 'UNASSIGNED' ? targetKey : '';
    setAddForm((prev) => ({
      ...prev,
      name: '',
      category: '',
      stockGroup: nextGroup,
      unit: '',
      currentStock: '',
      minimumStock: '',
      cost: '',
      supplier: '',
    }));
    setShowAdd(false);
    setAddError('');
  };

  const toggleAddForm = () => {
    if (showAdd) {
      setShowAdd(false);
      setAddError('');
      return;
    }
    const defaultGroup =
      stockGroupFilter !== 'ALL' && stockGroupFilter !== 'UNASSIGNED'
        ? stockGroupFilter
        : '';
    setAddForm({
      name: '',
      category: '',
      stockGroup: defaultGroup,
      stockAccess: STOCK_ACCESS.OWN_STATION,
      unit: '',
      currentStock: '',
      minimumStock: '',
      cost: '',
      supplier: '',
    });
    setAddError('');
    setShowAdd(true);
  };

  const getContextualAddButtonLabel = () => {
    switch (stockGroupFilter) {
      case 'KITCHEN':
        return t('invAddKitchenItem') || '+ Add Kitchen Item';
      case 'BARISTA':
        return t('invAddBaristaItem') || '+ Add Barista Item';
      case 'JEBENA':
        return t('invAddJebenaItem') || '+ Add Jebena Item';
      case 'EXTRA':
        return t('invAddExtraStockItem') || '+ Add Extra Stock Item';
      default:
        return `+ ${t('invAddItem')}`;
    }
  };

  const getWorkspaceTitle = () => {
    switch (stockGroupFilter) {
      case 'KITCHEN':
        return `${t('invStockGroupKitchen') || 'Kitchen Stock'} Workspace`;
      case 'BARISTA':
        return `${t('invStockGroupBarista') || 'Barista Stock'} Workspace`;
      case 'JEBENA':
        return `${t('invStockGroupJebena') || 'Jebena Buna Stock'} Workspace`;
      case 'EXTRA':
        return `${t('invStockGroupExtra') || 'Extra Items Stock'} Workspace`;
      case 'UNASSIGNED':
        return `${t('invUnassignedTriage') || 'Unassigned Legacy Stock (Triage)'}`;
      default:
        return t('invStockTitle') || 'All Stock Overview';
    }
  };

  // Linked stock picker: only canonical InventoryItems in KITCHEN, BARISTA, or JEBENA
  // are eligible sources for Sellable Extras (WP-2AD-REARCHITECT-P2).
  const extraStockCandidates = eligibleExtraStockCandidates(items);
  const unlinkedExtraCandidates = availableExtraDesignationCandidates(items, extras);
  const scopedExtras = filterExtrasByWorkspace(extras, items, stockGroupFilter);

  const handleAddItem = async (e) => {
    e.preventDefault();
    setAddError('');
    if (!addForm.name.trim() || !addForm.category.trim() || !isValidInventoryUnit(addForm.unit)) {
      setAddError(addForm.unit.trim() ? INVALID_UNIT_UI_MESSAGE : t('invErrItemFields'));
      return;
    }

    // WP-2B: Contextual workspace automatically binds stockGroup.
    // ALL and UNASSIGNED triage workspaces require an explicit selection.
    const resolvedStockGroup =
      stockGroupFilter !== 'ALL' && stockGroupFilter !== 'UNASSIGNED'
        ? stockGroupFilter
        : addForm.stockGroup;

    if (!resolvedStockGroup) {
      setAddError(
        t('invErrStockAreaRequired') || 'Stock area classification is required'
      );
      return;
    }

    setAddBusy(true);
    try {
      const payload = buildAddInventoryPayload({ addForm, stockGroupFilter });
      await safeFetchJson('/api/inventory/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setSuccessMsg(t('invItemAdded'));
      setShowAdd(false);
      setAddForm({ name: '', category: '', stockGroup: '', stockAccess: STOCK_ACCESS.OWN_STATION, unit: '', currentStock: '', minimumStock: '', cost: '', supplier: '' });
      fetchItems();
      fetchDashboard();
    } catch (err) {
      setAddError(err?.message || t('invErrAddItem'));
    } finally {
      setAddBusy(false);
    }
  };

  const openEdit = (it) => {
    setEditItem(it);
    setEditForm(buildEditFormInitialState(it));
    setEditError('');
  };

  const handleEditItem = async (e) => {
    e.preventDefault();
    if (!editItem) return;
    setEditError('');
    if (!isValidInventoryUnit(editForm.unit)) {
      setEditError(INVALID_UNIT_UI_MESSAGE);
      return;
    }
    setEditBusy(true);
    try {
      const beforeSupplier = editItem.supplier ? String(editItem.supplier) : '';
      const payload = buildEditInventoryPayload({ editForm, beforeSupplier });
      await safeFetchJson(`/api/inventory/items/${editItem._id || editItem.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setSuccessMsg(t('invItemUpdated'));
      setEditItem(null);
      fetchItems();
      fetchDashboard();
    } catch (err) {
      setEditError(err?.message || t('invErrUpdateItem'));
    } finally {
      setEditBusy(false);
    }
  };

  const openEnableStoresModal = (item) => {
    setEnableStoresModalItem(item);
    setEnableStoresError('');
  };

  const closeEnableStoresModal = () => {
    if (enableStoresSubmitting) return;
    setEnableStoresModalItem(null);
    setEnableStoresError('');
  };

  const handleConfirmEnableStores = async () => {
    if (!enableStoresModalItem || enableStoresSubmitting) return;
    setEnableStoresSubmitting(true);
    setEnableStoresError('');
    try {
      const itemId = enableStoresModalItem._id || enableStoresModalItem.id;
      const res = await safeFetchJson(`/api/inventory/items/${itemId}/enable-stores`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': generateIdempotencyKey(),
        },
      });
      const msg = res?.replayed
        ? `Multi-store tracking is already enabled for ${enableStoresModalItem.name}. Authoritative stock reloaded.`
        : `Multi-store tracking enabled for ${enableStoresModalItem.name}. Stock initialized in Main Store.`;
      setSuccessMsg(msg);
      setEnableStoresModalItem(null);
      Promise.allSettled([fetchItems(), fetchAudits()]).catch(() => {});
    } catch (err) {
      const isAlreadyEnabled =
        err?.status === 409 &&
        (err?.data?.code === 'ALREADY_STORE_ENABLED' ||
         String(err?.message || '').toLowerCase().includes('already store-enabled'));
      if (isAlreadyEnabled) {
        setSuccessMsg(`Multi-store tracking is already enabled for ${enableStoresModalItem.name}. Authoritative stock reloaded.`);
        setEnableStoresModalItem(null);
        Promise.allSettled([fetchItems(), fetchAudits()]).catch(() => {});
      } else {
        setEnableStoresError(err?.message || 'Failed to enable store tracking');
      }
    } finally {
      setEnableStoresSubmitting(false);
    }
  };

  const handleAddSupplier = async (e) => {
    e.preventDefault();
    setSupError('');
    if (!supForm.name.trim()) {
      setSupError(t('invErrNameRequired'));
      return;
    }
    setSupBusy(true);
    try {
      const payload = {
        name: supForm.name.trim(),
        contact: supForm.contact.trim(),
        address: supForm.address.trim(),
        status: supForm.status,
      };
      await safeFetchJson('/api/inventory/suppliers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setSuccessMsg(t('invSupplierAdded'));
      setShowSupAdd(false);
      setSupForm({ name: '', contact: '', address: '', status: 'Active' });
      fetchSuppliers();
    } catch (err) {
      setSupError(err?.message || t('invErrAddSupplier'));
    } finally {
      setSupBusy(false);
    }
  };

  const openEditSup = (s) => {
    setEditSup(s);
    setEditSupForm({ name: s.name || '', contact: s.contact || '', address: s.address || '', status: s.status || 'Active' });
    setEditSupError('');
  };

  const handleEditSupplier = async (e) => {
    e.preventDefault();
    if (!editSup) return;
    setEditSupError('');
    setEditSupBusy(true);
    try {
      const payload = {
        name: editSupForm.name.trim(),
        contact: editSupForm.contact.trim(),
        address: editSupForm.address.trim(),
        status: editSupForm.status,
      };
      await safeFetchJson(`/api/inventory/suppliers/${editSup._id || editSup.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setSuccessMsg(t('invSupplierUpdated'));
      setEditSup(null);
      fetchSuppliers();
    } catch (err) {
      setEditSupError(err?.message || t('invErrUpdateSupplier'));
    } finally {
      setEditSupBusy(false);
    }
  };

  // Recipe handlers
  const handleAddRecipe = async (e) => {
    e.preventDefault();
    if (recipeBusy) return;
    setRecipeError('');
    if (!recipeForm.menuItemId) {
      setRecipeError(t('invErrMenuItem'));
      return;
    }

    if (recipeForm.type === 'DIRECT_ITEM') {
      const existingDirect = recipes.find(
        (r) => String(r.menuItemId || r.menuItem?._id || '') === String(recipeForm.menuItemId) && r.type === 'DIRECT_ITEM'
      ) || null;
      const builtDirect = buildDirectStockPayload({
        menuItemId: recipeForm.menuItemId,
        form: recipeForm.directStock,
        existingRecipe: existingDirect,
      });
      if (!builtDirect.ok) {
        setRecipeError(directStockErrorMessage(builtDirect, t));
        return;
      }
      setRecipeBusy(true);
      try {
        await safeFetchJson('/api/recipes/direct-stock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(builtDirect.payload),
        });
        setSuccessMsg(t('invRecipeCreated'));
        setShowRecipeAdd(false);
        setRecipeForm({
          menuItemId: '',
          type: 'RECIPE',
          ingredients: [{ inventoryItemId: '', quantity: '', unit: '' }],
          directStock: {
            unit: 'pcs',
            quantityPerSale: '1',
            initialStock: '0',
            minimumStock: '0',
            cost: '0',
            useSharedStock: false,
            sharedInventoryItemId: '',
          },
        });
        fetchRecipes();
        fetchItems();
      } catch (err) {
        setRecipeError(formatDirectStockApiError(err, t, 'invErrCreateRecipe'));
      } finally {
        setRecipeBusy(false);
      }
      return;
    }

    const cleanIngredients = recipeForm.ingredients
      .filter((r) => r.inventoryItemId && r.quantity && r.unit)
      .map((r) => ({ inventoryItemId: r.inventoryItemId, quantity: Number(r.quantity), unit: String(r.unit).trim() }));
    if (cleanIngredients.length === 0) {
      setRecipeError(t('invErrIngredients'));
      return;
    }
    for (const ing of cleanIngredients) {
      if (!Number.isFinite(ing.quantity) || ing.quantity <= 0) {
        setRecipeError(t('invErrIngQty'));
        return;
      }
      const parts = String(ing.quantity).split('.');
      if (parts[1] && parts[1].length > 3) {
        setRecipeError(t('invErrPrecision3'));
        return;
      }
      if (!ing.unit) {
        setRecipeError(t('invErrIngUnit'));
        return;
      }
      if (!isValidInventoryUnit(ing.unit)) {
        setRecipeError(INVALID_UNIT_UI_MESSAGE);
        return;
      }
    }
    setRecipeBusy(true);
    try {
      await safeFetchJson('/api/recipes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          menuItemId: recipeForm.menuItemId,
          type: 'RECIPE',
          ingredients: cleanIngredients,
        }),
      });
      setSuccessMsg(t('invRecipeCreated'));
      setShowRecipeAdd(false);
      setRecipeForm({
        menuItemId: '',
        type: 'RECIPE',
        ingredients: [{ inventoryItemId: '', quantity: '', unit: '' }],
        directStock: {
          unit: 'pcs',
          quantityPerSale: '1',
          initialStock: '0',
          minimumStock: '0',
          cost: '0',
          useSharedStock: false,
          sharedInventoryItemId: '',
        },
      });
      fetchRecipes();
    } catch (err) {
      setRecipeError(err?.message || t('invErrCreateRecipe'));
    } finally {
      setRecipeBusy(false);
    }
  };

  const openEditRecipe = (r) => {
    setEditRecipe(r);
    const firstIng = Array.isArray(r.ingredients) && r.ingredients[0] ? r.ingredients[0] : null;
    setEditRecipeForm({
      menuItemId: r.menuItemId || (r.menuItem?._id || ''),
      type: r.type === 'DIRECT_ITEM' ? 'DIRECT_ITEM' : 'RECIPE',
      ingredients: (r.ingredients || []).map((ing) => {
        const inventoryItemId = String(ing.inventoryItemId || ing.itemId || (ing.inventoryItem?._id || ''));
        return {
          inventoryItemId,
          quantity: String(ing.quantity ?? ''),
          // Keep the stored recipe unit visible. A legacy unsupported or missing
          // unit must be shown (and repaired by the Manager) instead of being
          // silently replaced by the inventory item's unit.
          unit: String(ing.unit || ''),
          // WP-2C: keep the stored label so an ingredient missing from the
          // current inventory page (or any legacy row) stays identifiable.
          inventoryItemName: ing.inventoryItem?.name || '',
        };
      }),
      directStock: {
        unit: String(firstIng?.unit || firstIng?.inventoryItem?.unit || 'pcs'),
        quantityPerSale: String(firstIng?.quantity ?? '1'),
        initialStock: '0',
        minimumStock: '0',
        cost: '0',
        useSharedStock: false,
        sharedInventoryItemId: '',
      },
      isActive: r.isActive !== false,
    });
    setEditRecipeError('');
  };

  const handleEditRecipe = async (e) => {
    e.preventDefault();
    if (!editRecipe || editRecipeBusy) return;
    setEditRecipeError('');

    const currentVersion = Number.isInteger(Number(editRecipe.version)) && Number(editRecipe.version) >= 0
      ? Number(editRecipe.version)
      : (Number.isInteger(Number(editRecipe.__v)) && Number(editRecipe.__v) >= 0 ? Number(editRecipe.__v) : 0);

    // WP-2U / WP-2W: DIRECT_ITEM edits use the WP-2T direct-stock endpoint unless the
    // Manager is explicitly toggling deactivation (isActive: false) on an existing DIRECT_ITEM.
    // Always preserve the persisted MenuItem identity for an existing DIRECT_ITEM.
    if (editRecipeForm.type === 'DIRECT_ITEM' && !(editRecipe.type === 'DIRECT_ITEM' && editRecipeForm.isActive === false)) {
      const persistedDirectMenuId = editRecipe.type === 'DIRECT_ITEM'
        ? String(editRecipe.menuItemId || editRecipe.menuItem?._id || editRecipeForm.menuItemId)
        : editRecipeForm.menuItemId;
      const builtDirect = buildDirectStockPayload({
        menuItemId: persistedDirectMenuId,
        form: editRecipeForm.directStock,
        existingRecipe: editRecipe.type === 'DIRECT_ITEM' ? editRecipe : null,
      });
      if (!builtDirect.ok) {
        setEditRecipeError(directStockErrorMessage(builtDirect, t));
        return;
      }
      setEditRecipeBusy(true);
      try {
        await safeFetchJson('/api/recipes/direct-stock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(builtDirect.payload),
        });
        setSuccessMsg(t('invRecipeUpdated'));
        setEditRecipe(null);
        fetchRecipes();
        fetchItems();
      } catch (err) {
        setEditRecipeError(formatDirectStockApiError(err, t, 'invErrUpdateRecipe'));
      } finally {
        setEditRecipeBusy(false);
      }
      return;
    }

    // M-2: never filter rows. The builder either returns a complete, validated
    // ingredient list or refuses the save with the offending row number; an
    // unchanged tuple sends no ingredient array at all.
    const built = buildRecipeEditPatch({
      current: editRecipe,
      form: {
        menuItemId: editRecipeForm.menuItemId,
        type: editRecipeForm.type,
        ingredients: editRecipeForm.ingredients,
        isActive: editRecipeForm.isActive,
      },
    });
    if (!built.ok) {
      setEditRecipeError(recipeEditErrorMessage(built, t));
      return;
    }
    const payload = built.payload;
    // WP-2G: send the recipe version captured when editing began for backend
    // CAS. Stale conflicts preserve the unsaved draft; no auto-retry/replace.
    payload.version = currentVersion;
    setEditRecipeBusy(true);
    try {
      await safeFetchJson(`/api/recipes/${editRecipe._id || editRecipe.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setSuccessMsg(t('invRecipeUpdated'));
      setEditRecipe(null);
      fetchRecipes();
    } catch (err) {
      const code = err?.data?.code || err?.code;
      if (code === 'RECIPE_VERSION_CONFLICT') {
        // Preserve the user's draft; inform stale; never silently overwrite.
        setEditRecipeError(t('invRecipeStaleConflict'));
      } else {
        setEditRecipeError(err?.message || t('invErrUpdateRecipe'));
      }
    } finally {
      setEditRecipeBusy(false);
    }
  };

  const handleDeactivateRecipe = async (r) => {
    const label = safeManagerText(
      r.menuItem ? getMenuDisplayName(r.menuItem, lang) : '',
      t('invUnavailable') || 'Unavailable',
      [r.menuItemId]
    );
    if (!confirm(`Deactivate recipe for ${label}?`)) return;
    const version =
      Number.isInteger(Number(r?.version)) && Number(r.version) >= 0
        ? Number(r.version)
        : Number.isInteger(Number(r?.__v)) && Number(r.__v) >= 0
          ? Number(r.__v)
          : 0;
    try {
      await safeFetchJson(`/api/recipes/${r._id || r.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version }),
      });
      setSuccessMsg(t('invRecipeDeactivated'));
      fetchRecipes();
    } catch (err) {
      if (err?.status === 409) {
        setRecipesError(err?.data?.code === 'RECIPE_VERSION_CONFLICT' ? t('invRecipeStaleConflict') : (err?.message || t('invErrDeactivate')));
        fetchRecipes();
      } else {
        setRecipesError(err?.message || t('invErrDeactivate'));
      }
    }
  };

  // Extra Items — Manager designates existing canonical Kitchen, Barista, or
  // Jebena InventoryItems as Waiter-selectable Extras. No separate stock,
  // price, stockQuantity, or Parent MenuItem association is configured here.
  const validateExtraForm = (form) =>
    validateExtraDesignationDraft(form, {
      stockRequired: t('invErrExtraStock'),
    });

  const extraPayloadOf = (form) => buildExtraDesignationPayload(form);

  const handleAddExtra = async (e) => {
    e.preventDefault();
    if (extraBusy) return;
    setExtraFormError('');
    const invalid = validateExtraForm(extraForm);
    if (invalid) {
      setExtraFormError(invalid);
      return;
    }
    setExtraBusy(true);
    try {
      await safeFetchJson('/api/extra-items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(extraPayloadOf(extraForm)),
      });
      setSuccessMsg(t('invExtraCreated'));
      setShowExtraAdd(false);
      setExtraForm(EMPTY_EXTRA_FORM);
      fetchExtras();
    } catch (err) {
      setExtraFormError(formatExtraApiError(err, t('invErrCreateExtra')));
    } finally {
      setExtraBusy(false);
    }
  };

  const openEditExtra = (ex) => {
    setEditExtra(ex);
    setEditExtraForm(buildEditExtraFormDraft(ex));
    setEditExtraError('');
  };

  const handleEditExtra = async (e) => {
    e.preventDefault();
    if (!editExtra || editExtraBusy) return;
    setEditExtraError('');
    const invalid = validateExtraForm(editExtraForm);
    if (invalid) {
      setEditExtraError(invalid);
      return;
    }
    setEditExtraBusy(true);
    try {
      await safeFetchJson(`/api/extra-items/${editExtra._id || editExtra.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(extraPayloadOf(editExtraForm)),
      });
      setSuccessMsg(t('invExtraUpdated'));
      setEditExtra(null);
      fetchExtras();
    } catch (err) {
      setEditExtraError(formatExtraApiError(err, t('invErrUpdateExtra')));
    } finally {
      setEditExtraBusy(false);
    }
  };

  const handleToggleExtraAvailability = async (ex) => {
    try {
      await safeFetchJson(`/api/extra-items/${ex._id || ex.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isAvailable: ex.isAvailable === false }),
      });
      setSuccessMsg(t('invExtraUpdated'));
      fetchExtras();
    } catch (err) {
      setExtrasError(formatExtraApiError(err, t('invErrUpdateExtra')));
    }
  };

  const handleDeleteExtra = async (ex) => {
    if (!confirm(`${t('invDeleteExtraConfirm')} ${getLocalizedSingleString(ex.name, lang)}?`)) return;
    try {
      await safeFetchJson(`/api/extra-items/${ex._id || ex.id}`, { method: 'DELETE' });
      setSuccessMsg(t('invExtraDeleted'));
      fetchExtras();
    } catch (err) {
      setExtrasError(err?.message || t('invErrDeleteExtra'));
    }
  };

  const updateRecipeIngredient = (idx, field, value, isEdit) => {
    const patch = { [field]: value };
    if (field === 'inventoryItemId') {
      // POST/PATCH /api/recipes rejects a recipe unit that does not exactly
      // match the inventory item unit. Pre-fill it so a valid selection can
      // never produce a guaranteed 400.
      const picked = items.find((it) => String(it._id || it.id) === String(value));
      if (picked?.unit) patch.unit = picked.unit;
    }
    if (isEdit) {
      const next = [...editRecipeForm.ingredients];
      next[idx] = { ...next[idx], ...patch };
      setEditRecipeForm({ ...editRecipeForm, ingredients: next });
    } else {
      const next = [...recipeForm.ingredients];
      next[idx] = { ...next[idx], ...patch };
      setRecipeForm({ ...recipeForm, ingredients: next });
    }
  };
  const addRecipeRow = (isEdit) => {
    if (isEdit) {
      if (editRecipeForm.type === 'DIRECT_ITEM') return;
      setEditRecipeForm({ ...editRecipeForm, ingredients: [...editRecipeForm.ingredients, { inventoryItemId: '', quantity: '', unit: '' }] });
    } else {
      if (recipeForm.type === 'DIRECT_ITEM') return;
      setRecipeForm({ ...recipeForm, ingredients: [...recipeForm.ingredients, { inventoryItemId: '', quantity: '', unit: '' }] });
    }
  };
  const removeRecipeRow = (idx, isEdit) => {
    if (isEdit) {
      if (editRecipeForm.type === 'DIRECT_ITEM' && editRecipeForm.ingredients.length <= 1) return;
      const next = editRecipeForm.ingredients.filter((_, i) => i !== idx);
      setEditRecipeForm({ ...editRecipeForm, ingredients: next.length ? next : [{ inventoryItemId: '', quantity: '', unit: '' }] });
    } else {
      if (recipeForm.type === 'DIRECT_ITEM' && recipeForm.ingredients.length <= 1) return;
      const next = recipeForm.ingredients.filter((_, i) => i !== idx);
      setRecipeForm({ ...recipeForm, ingredients: next.length ? next : [{ inventoryItemId: '', quantity: '', unit: '' }] });
    }
  };

  return (
    <div className="min-h-screen bg-[var(--c-bg)] text-[var(--c-text)]">
      {/* Header — contained curved container matching Menu CRUD / Manager Reports */}
      <header className="sticky top-4 z-20 mx-4 sm:mx-6 mt-4 rounded-2xl bg-white dark:bg-[#1C1D24] border border-[var(--c-border-soft)] dark:border-[#2A2B36] shadow-sm">
        <div className="mx-auto max-w-[1600px] px-4 sm:px-6 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="min-w-0">
                <h1 className="text-lg sm:text-xl font-black tracking-tight leading-none text-[var(--c-text)]">{t('invTitle')}</h1>
              </div>
            </div>
            <ManagerTopControls />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1600px] px-4 sm:px-6 py-6 space-y-6">
        {/* Success / error banner */}
        {successMsg && (
          <div role="status" className="rounded-xl border border-[#BBF7D0] bg-[#F0FDF4] px-3.5 py-2.5 text-xs font-bold text-[#15803D]">{successMsg}</div>
        )}
        {itemsError && activeTab === 'stock' && (
          <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3">
            <span>{itemsError}</span>
            <button type="button" onClick={fetchItems} className="shrink-0 rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626] hover:bg-[#FFF7ED]">{t('uiRetry')}</button>
          </div>
        )}

        {/* Tabs */}
        <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-2 bg-[var(--c-card)]">
          <nav role="tablist" className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1" aria-label="Inventory tabs">
            {TABS.map((tab) => {
              const active = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  onClick={() => setActiveTab(tab.key)}
                  aria-selected={active}
                  className={`shrink-0 whitespace-nowrap rounded-full px-4 py-2 text-xs font-black uppercase tracking-wide border transition-all duration-150 ease-out active:shadow-inner inline-flex items-center gap-1.5 ${
                    active ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white border-transparent shadow-sm' : 'bg-white dark:bg-[#12131A] text-[var(--c-muted)] border-[var(--c-border-soft)]'
                  }`}
                >
                  <span>{{ stock: t('invStock'), extras: t('invExtras'), movements: t('invMovements'), suppliers: t('invSuppliers'), recipes: t('invRecipes'), reports: t('invReports') }[tab.key] || tab.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Global Station / Stock-Area Workspace Context */}
        <section aria-label="Inventory Filters" className="space-y-2">
          <div aria-label={t('invStockArea')} className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-1 text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invStockArea')}:</span>
              {STOCK_GROUP_FILTERS.map((group) => {
                const active = stockGroupFilter === group.key;
                const count =
                  overviewByScope?.[group.key]?.totalItems ??
                  (group.key === 'ALL'
                    ? items.length
                    : items.filter((it) => stockGroupOf(it) === group.key).length);
                return (
                  <button
                    key={group.key}
                    type="button"
                    onClick={() => handleWorkspaceChange(group.key)}
                    aria-pressed={active}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11px] font-black uppercase tracking-wide transition-colors ${
                      active
                        ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white border-transparent shadow-sm'
                        : 'bg-white dark:bg-[#12131A] text-[var(--c-muted)] border-[var(--c-border-soft)]'
                    }`}
                  >
                    {t(group.labelKey) || group.label}
                    <span className={`rounded-full px-1.5 py-0.5 text-[10px] ${active ? 'bg-black/10 dark:bg-white/20' : 'bg-[var(--c-bg)]'}`}>{count}</span>
                  </button>
                );
              })}
              {unassignedItemCount > 0 && (
                <button
                  type="button"
                  onClick={() => handleWorkspaceChange('UNASSIGNED')}
                  aria-pressed={stockGroupFilter === 'UNASSIGNED'}
                  className={`ml-auto inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold transition-colors ${
                    stockGroupFilter === 'UNASSIGNED'
                      ? 'bg-amber-500 text-white border-transparent shadow-sm'
                      : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60 hover:bg-amber-100'
                  }`}
                  title={t('invUnassignedTriage')}
                >
                  <span>{t('invUnassigned')}:</span>
                  <span className={`rounded-full px-1.5 py-0.2 text-[10px] font-black ${
                    stockGroupFilter === 'UNASSIGNED' ? 'bg-black/20 text-white' : 'bg-amber-200/80 dark:bg-amber-900 text-amber-900 dark:text-amber-200'
                  }`}>
                    {unassignedItemCount}
                  </span>
                </button>
              )}
            </div>
          </div>
        </section>

        {/* STOCK TAB */}
        {activeTab === 'stock' ? (
          <>
            {dashboardError && (
              <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs font-semibold text-amber-900 dark:text-amber-200 flex items-center justify-between gap-3">
                <span>
                  {dashboard
                    ? `Server KPI refresh failed (${dashboardError}). Showing fallback/cached metrics.`
                    : `Server KPI aggregation unavailable (${dashboardError}).`}
                </span>
                <button type="button" onClick={fetchDashboard} className="shrink-0 rounded-lg bg-white dark:bg-[#12131A] border border-amber-300 px-2.5 py-1 text-xs font-bold text-amber-900 dark:text-amber-200">{t('uiRetry')}</button>
              </div>
            )}
            {/* Dashboard — server-side exact aggregation scoped to selected workspace */}
            <section aria-label="Stock dashboard" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-3">
                <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invTotalItems')}</p>
                {loadingKpis ? <div className="h-7 w-12 animate-pulse rounded bg-[var(--c-bg)]" /> : kpiUnavailable ? <p className="text-sm font-black text-[#DC2626]">{t('uiRetry')}</p> : <p className="text-2xl font-black text-[var(--c-text)]">{totalItems}</p>}
                <p className="text-xs font-medium text-[var(--c-muted)]">{loadingKpis ? t('invLoading') : `${totalItems} ${t('invItemsInInventory')}${kpiMetrics.truncated ? ' (200+ cap)' : ''}`}</p>
              </div>
              <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-3">
                <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invLowStock')}</p>
                {loadingKpis ? <div className="h-7 w-12 animate-pulse rounded bg-[var(--c-bg)]" /> : kpiUnavailable ? <p className="text-sm font-black text-[#DC2626]">—</p> : <p className="text-2xl font-black text-[#D97706] dark:text-[#FBBF24]">{kpiLowStockCount}</p>}
                <p className="text-xs font-medium text-[var(--c-muted)]">{kpiUnavailable ? '—' : `${kpiOutOfStockCount} ${t('invOutOfStock')}`}</p>
              </div>
              <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-3">
                <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invInventoryValue')}</p>
                {loadingKpis ? <div className="h-7 w-24 animate-pulse rounded bg-[var(--c-bg)]" /> : kpiUnavailable ? <p className="text-sm font-black text-[#DC2626]">—</p> : <p className="text-2xl font-black text-[var(--c-text)]">{fmtCost(kpiInventoryValue)}</p>}
                <p className="text-xs font-medium text-[var(--c-muted)]">{t('invValueFormula')}</p>
              </div>
              <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-3">
                <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invStockStatus')}</p>
                {loadingKpis ? <div className="h-7 w-24 animate-pulse rounded bg-[var(--c-bg)]" /> : kpiUnavailable ? <p className="text-sm font-black text-[#DC2626]">—</p> : <p className="text-sm font-black text-[var(--c-text)]">{kpiOutOfStockCount} {t('invOutShort')} {kpiLowStockCount} {t('invLowShort')} {kpiInStockCount} {t('invOkWord')}</p>}
                <p className="text-xs font-medium text-[var(--c-muted)]">{t('invDistribution')}</p>
              </div>
            </section>

            {/* Server-authoritative low/out-of-stock alerts. Uses availableStock
                (currentStock - reservedStock) from /api/manager/inventory-alerts,
                so an order holding the last units surfaces as a shortage. */}
            <section aria-label="Stock alerts" className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 px-4 sm:px-5 py-4">
                <div>
                  <h2 className="text-sm font-black text-[var(--c-text)]">{t('invStockAlerts')}</h2>
                  <p className="text-xs font-medium text-[var(--c-muted)]">{t('invAlertsHint')}</p>
                </div>
                <button type="button" onClick={fetchAlerts} className="inline-flex h-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-muted)] shadow-sm">{t('invRefresh')}</button>
              </div>
              {alertsError ? (
                <div role="alert" className="px-4 sm:px-5 py-4 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3">
                  <span>{alertsError}</span>
                  <button type="button" onClick={fetchAlerts} className="shrink-0 rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626]">{t('uiRetry')}</button>
                </div>
              ) : loadingAlerts ? (
                <div className="p-4 space-y-2">
                  {Array.from({ length: 2 }).map((_, i) => (
                    <div key={i} className="h-10 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
                  ))}
                </div>
              ) : (visibleAlerts.lowStock.length === 0 && visibleAlerts.outOfStock.length === 0) ? (
                <div className="px-4 sm:px-5 py-6 text-center">
                  <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoAlerts')}</p>
                </div>
              ) : (
                <div className="divide-y divide-[var(--c-border-soft)]">
                  {[...(visibleAlerts.outOfStock || []), ...(visibleAlerts.lowStock || [])].map((alert) => {
                    const status = deriveInventoryStatus(alert.currentStock, alert.minimumStock, alert.reservedStock);
                    return (
                      <div key={alert.itemId} className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3">
                        <div className="min-w-0">
                          <p className="text-sm font-black text-[var(--c-text)]">{alert.name}</p>
                          <p className="mt-0.5 text-[11px] font-medium text-[var(--c-muted)]">
                            {alert.category || '—'} · {t('invAvailable')}: {numOrZero(alert.availableStock)} {alert.unit}
                            {' · '}{t('invReserved')}: {numOrZero(alert.reservedStock)} {alert.unit}
                            {' · '}{t('invMinimum')}: {numOrZero(alert.minimumStock)} {alert.unit}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-[#DC2626] dark:text-[#FCA5A5]">{t('invShortageQty')}: {numOrZero(alert.shortage)} {alert.unit}</span>
                          <span className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-black uppercase ${statusCls(status)}`}>{status}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Stock Table + Add/Edit */}
            <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 px-4 sm:px-5 py-4">
                <div>
                  <h2 className="text-sm font-black text-[var(--c-text)]">{getWorkspaceTitle()}</h2>
                </div>
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 py-1 text-[11px] font-bold text-[var(--c-muted)]">{loadingItems ? '…' : `${visibleItems.length} ${t('invItems')}`}</span>
                  <button type="button" onClick={toggleAddForm} className="inline-flex h-8 items-center justify-center rounded-xl bg-[var(--c-accent)] px-3 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm">{showAdd ? t('close') : getContextualAddButtonLabel()}</button>
                  <button type="button" onClick={fetchItems} className="hidden sm:inline-flex h-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-muted)] shadow-sm">{t('invRefresh')}</button>
                </div>
              </div>

              {/* Add Item form */}
              {showAdd && (
                <div className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/30 px-4 sm:px-5 py-4">
                  <form onSubmit={handleAddItem} className="grid gap-3 sm:grid-cols-3">
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('uiName')} *</span>
                      <input value={addForm.name} onChange={(e) => setAddForm({ ...addForm, name: e.target.value })} placeholder="Coffee Beans" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invCategoryField')} *</span>
                      <input value={addForm.category} onChange={(e) => setAddForm({ ...addForm, category: e.target.value })} placeholder="Beverages" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    {stockGroupFilter !== 'ALL' && stockGroupFilter !== 'UNASSIGNED' ? (
                      <div className="block">
                        <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invStockArea')}</span>
                        <div className="flex h-9 items-center gap-2 rounded-xl border border-[var(--c-border-soft)] bg-[var(--c-bg)]/60 px-3 text-sm font-semibold text-[var(--c-text)]">
                          <IconShieldCheck size={16} className="text-emerald-500 shrink-0" />
                          <span>{t(`invStockGroup${stockGroupFilter.charAt(0)}${stockGroupFilter.slice(1).toLowerCase()}`) || STOCK_GROUP_LABELS[stockGroupFilter] || stockGroupFilter}</span>
                          <span className="ml-auto text-[10px] uppercase tracking-wider text-[var(--c-muted)] font-black">Contextual</span>
                        </div>
                        <input type="hidden" name="stockGroup" value={stockGroupFilter} />
                      </div>
                    ) : (
                      <label className="block">
                        <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invStockArea')} *</span>
                        <select
                          value={addForm.stockGroup}
                          onChange={(e) => {
                            const nextGroup = e.target.value;
                            setAddForm({
                              ...addForm,
                              stockGroup: nextGroup,
                              stockAccess: resolveFormStockAccess(nextGroup, addForm.stockAccess),
                            });
                          }}
                          className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                        >
                          <option value="">{t('invSelectStockArea')}</option>
                          {STOCK_GROUP_VALUES.map((group) => (
                            <option key={group} value={group}>
                              {t(`invStockGroup${group.charAt(0)}${group.slice(1).toLowerCase()}`) || STOCK_GROUP_LABELS[group]}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {(() => {
                      const effectiveAddGroup =
                        stockGroupFilter !== 'ALL' && stockGroupFilter !== 'UNASSIGNED'
                          ? stockGroupFilter
                          : addForm.stockGroup;
                      const addAccessEligible = isStockAccessEligibleGroup(effectiveAddGroup);
                      const effectiveAddAccess = resolveFormStockAccess(effectiveAddGroup, addForm.stockAccess);
                      return (
                        <label className="block">
                          <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invStockAccess')}</span>
                          <select
                            value={effectiveAddAccess}
                            onChange={(e) =>
                              setAddForm({
                                ...addForm,
                                stockAccess: resolveFormStockAccess(effectiveAddGroup, e.target.value),
                              })
                            }
                            className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                          >
                            <option value={STOCK_ACCESS.OWN_STATION}>{t('invStockAccessOwn')}</option>
                            <option value={STOCK_ACCESS.SHARED} disabled={!addAccessEligible}>
                              {t('invStockAccessShared')}
                            </option>
                          </select>
                          <span className="mt-1 block text-[11px] leading-snug text-[var(--c-muted)]">
                            {!addAccessEligible
                              ? t('invStockAccessIneligibleHint')
                              : effectiveAddAccess === STOCK_ACCESS.SHARED
                                ? t('invStockAccessSharedHint')
                                : t('invStockAccessOwnHint')}
                          </span>
                        </label>
                      );
                    })()}
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invUnit')} *</span>
                      <UnitSelect value={addForm.unit} onChange={(v) => setAddForm({ ...addForm, unit: v })} />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invCurrentStock')}</span>
                      <input type="number" min="0" step="1" value={addForm.currentStock} onChange={(e) => setAddForm({ ...addForm, currentStock: e.target.value })} placeholder="12" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invMinStock')}</span>
                      <input type="number" min="0" step="1" value={addForm.minimumStock} onChange={(e) => setAddForm({ ...addForm, minimumStock: e.target.value })} placeholder="5" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invCost')} (ETB)</span>
                      <input type="number" min="0" step="0.01" value={addForm.cost} onChange={(e) => setAddForm({ ...addForm, cost: e.target.value })} placeholder="850" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <div className="sm:col-span-3 flex items-center gap-2">
                      <button type="submit" disabled={addBusy} className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50">{addBusy ? t('invSaving') : t('invCreateItem')}</button>
                      {addError && <span className="text-xs font-semibold text-[#DC2626]">{addError}</span>}
                    </div>
                  </form>
                </div>
              )}

              {/* Search & Status Filter Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/20 px-4 sm:px-5 py-2.5">
                <input
                  type="search"
                  value={stockSearch}
                  onChange={(e) => {
                    setStockSearch(e.target.value);
                    setStockPage(1);
                  }}
                  placeholder={t('uiSearch') || 'Search items...'}
                  aria-label={t('uiSearch') || 'Search items'}
                  className="h-8 w-full sm:w-64 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                />
                <div className="flex flex-wrap items-center gap-1">
                  {[
                    { key: 'ALL', label: t('invAllTypes') || 'All' },
                    { key: 'OUT_OF_STOCK', label: t('invOutOfStock') || 'Out Of Stock' },
                    { key: 'LOW_STOCK', label: t('invLowStock') || 'Low Stock' },
                    { key: 'IN_STOCK', label: t('invOkWord') || 'In Stock' },
                  ].map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => {
                        setStockStatusFilter(opt.key);
                        setStockPage(1);
                      }}
                      aria-pressed={stockStatusFilter === opt.key}
                      className={`h-8 rounded-xl px-2.5 text-[11px] font-bold border ${
                        stockStatusFilter === opt.key
                          ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white border-transparent shadow-sm'
                          : 'bg-white dark:bg-[#12131A] text-[var(--c-muted)] border-[var(--c-border-soft)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Table states */}
              {loadingItems ? (
                <div className="p-6 space-y-3">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
                  ))}
                </div>
              ) : itemsError ? (
                <div className="px-4 sm:px-5 py-8 text-center">
                  <p className="text-sm font-bold text-[#DC2626]">{itemsError}</p>
                  <button type="button" onClick={fetchItems} className="mt-3 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 py-1.5 text-xs font-bold text-[var(--c-muted)]">{t('uiRetry')}</button>
                </div>
              ) : visibleItems.length === 0 ? (
                <div className="px-4 sm:px-5 py-12 text-center">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] text-[var(--c-muted)] mb-3"><IconStackFilled size={20} className="h-5 w-5" /></div>
                  <p className="text-sm font-black text-[var(--c-text)]">{t('invNoItems')}</p>
                  <p className="mt-1 text-xs font-medium text-[var(--c-muted)] max-w-[44ch] mx-auto">
                    {stockGroupFilter === 'KITCHEN'
                      ? t('invEmptyWorkspaceKitchen')
                      : stockGroupFilter === 'BARISTA'
                      ? t('invEmptyWorkspaceBarista')
                      : stockGroupFilter === 'JEBENA'
                      ? t('invEmptyWorkspaceJebena')
                      : stockGroupFilter === 'UNASSIGNED'
                      ? t('invEmptyWorkspaceUnassigned')
                      : `${t('invEmptyStockA')} `}
                    {stockGroupFilter === 'ALL' && <strong className="text-[var(--c-text)]">+ {t('invAddItem')}</strong>}
                  </p>
                  {stockGroupFilter !== 'UNASSIGNED' && (
                    <button
                      type="button"
                      onClick={toggleAddForm}
                      className="mt-3 inline-flex h-8 items-center justify-center rounded-xl bg-[var(--c-accent)] px-3 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm"
                    >
                      {getContextualAddButtonLabel()}
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div className="hidden sm:block overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-[var(--c-bg)] text-left text-xs uppercase tracking-wide text-[var(--c-muted)]">
                        <tr>
                          <th className="px-4 py-3 font-black">{t('invItems')}</th>
                          <th className="px-4 py-3 font-black">{t('invCategoryField')}</th>
                          <th className="px-4 py-3 font-black">{t('invStockArea')}</th>
                          <th className="px-4 py-3 font-black">Store Balances</th>
                          <th className="px-4 py-3 font-black">{t('invUnit')}</th>
                          <th className="px-4 py-3 text-right font-black">{t('invCurrentStock')}</th>
                          <th className="px-4 py-3 text-right font-black">{t('invMinimum')}</th>
                          <th className="px-4 py-3 text-right font-black">{t('invCost')}</th>
                          <th className="px-4 py-3 text-right font-black">{t('status')}</th>
                          <th className="px-4 py-3 text-right font-black">{t('invActions')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--c-border-soft)]">
                        {pagedItems.map((row) => (
                          <tr key={row._id || row.id}>
                            <td className="px-4 py-3.5 font-bold text-[var(--c-text)] whitespace-nowrap">
                              <span className="inline-flex items-center gap-2">
                                <span className="hidden sm:inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--c-bg)] border border-[var(--c-border-soft)] text-[var(--c-muted)]"><IconStackFilled size={14} className="h-3.5 w-3.5" /></span>
                                <span>
                                  {row.name}
                                  {supplierNameOf(row.supplier) && <span className="block text-[10px] font-semibold uppercase tracking-wide text-[var(--c-muted)]">{supplierNameOf(row.supplier)}</span>}
                                </span>
                              </span>
                            </td>
                            <td className="px-4 py-3.5"><span className="inline-flex rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2.5 py-1 text-xs font-bold text-[var(--c-muted)]">{row.category}</span></td>
                            <td className="px-4 py-3.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="inline-flex rounded-full bg-[#F4F5F9] dark:bg-[#12131A] border border-[var(--c-border-soft)] px-2.5 py-1 text-xs font-bold text-[var(--c-muted)]">{stockGroupLabel(row.stockGroup) || t('invUnassigned')}</span>
                                {isSharedStockBadgeVisible(row) && (
                                  <span className="inline-flex rounded-full bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 px-2 py-0.5 text-[10px] font-black uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                                    {t('invStockAccessSharedBadge')}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3.5">
                              {!row.stores ? (
                                <span className="text-[11px] font-semibold text-[var(--c-muted)] italic">Legacy (No Stores)</span>
                              ) : (
                                <div className="flex flex-wrap gap-1.5 max-w-xs">
                                  {INVENTORY_STORE_VALUES.map((sKey) => {
                                    const s = row.stores[sKey];
                                    if (!s) return null;
                                    const onHand = Number(s.onHand) || 0;
                                    const reserved = Number(s.reserved) || 0;
                                    if (onHand === 0 && reserved === 0) return null;
                                    const isIntegrityErr = reserved > onHand;
                                    return (
                                      <span
                                        key={sKey}
                                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-bold border ${
                                          isIntegrityErr
                                            ? 'bg-red-50 text-red-700 border-red-300 dark:bg-red-950/40 dark:text-red-400'
                                            : reserved > 0
                                            ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/30 dark:text-amber-300'
                                            : 'bg-[var(--c-bg)] text-[var(--c-text)] border-[var(--c-border-soft)]'
                                        }`}
                                        title={`${INVENTORY_STORE_LABELS[sKey]}: onHand ${onHand}, reserved ${reserved}, available ${s.available}`}
                                      >
                                        <span className="uppercase text-[9px] opacity-70">{sKey}:</span>
                                        <span>{onHand}</span>
                                        {reserved > 0 && <span className="text-amber-600 font-semibold">({reserved} held)</span>}
                                        {isIntegrityErr && <IconAlertTriangleFilled size={10} className="text-red-500" />}
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3.5 font-semibold text-[var(--c-text)]">{row.unit}</td>
                            <td className="px-4 py-3.5 text-right font-black text-[var(--c-text)]">
                              {numOrZero(row.currentStock)}
                              {numOrZero(row.reservedStock) > 0 && <span className="block text-[10px] font-bold uppercase tracking-wide text-[var(--c-muted)]">{t('invReservedShort')} {numOrZero(row.reservedStock)}</span>}
                            </td>
                            <td className="px-4 py-3.5 text-right font-medium text-[var(--c-muted)]">{numOrZero(row.minimumStock)}</td>
                            <td className="px-4 py-3.5 text-right font-bold text-[var(--c-text)]">{fmtCost(row.cost)}</td>
                            <td className="px-4 py-3.5 text-right"><span className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-black uppercase ${statusCls(statusOf(row))}`}>{statusOf(row)}</span></td>
                            <td className="px-4 py-3.5 text-right whitespace-nowrap">
                              <div className="flex items-center justify-end gap-1.5">
                                {!row.stores && (
                                  <button
                                    type="button"
                                    onClick={() => openEnableStoresModal(row)}
                                    className="inline-flex h-7 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 dark:bg-blue-950/40 dark:border-blue-800 px-2 text-xs font-bold text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50"
                                    title="Enable Multi-Store Tracking"
                                  >
                                    Enable Stores
                                  </button>
                                )}
                                <button type="button" onClick={() => openEdit(row)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">{t('edit')}</button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="sm:hidden divide-y divide-[var(--c-border-soft)]">
                    {pagedItems.map((row) => (
                      <div key={`m-${row._id || row.id}`} className="px-4 py-3.5 flex flex-col gap-2">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-black text-[var(--c-text)]">{row.name}</p>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                              <p className="inline-flex rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2 py-0.5 text-[11px] font-bold text-[var(--c-muted)]">
                                {stockGroupLabel(row.stockGroup) || t('invUnassigned')} · {row.category} {row.unit}
                              </p>
                              {isSharedStockBadgeVisible(row) && (
                                <span className="inline-flex rounded-full bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 px-2 py-0.5 text-[10px] font-black uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                                  {t('invStockAccessSharedBadge')}
                                </span>
                              )}
                            </div>
                          </div>
                          <span className={`shrink-0 rounded-full border px-2 py-1 text-[11px] font-black uppercase ${statusCls(row.status)}`}>{row.status}</span>
                        </div>
                        {row.stores && (
                          <div className="flex flex-wrap gap-1 text-[10px]">
                            {INVENTORY_STORE_VALUES.map((sKey) => {
                              const s = row.stores[sKey];
                              if (!s || (Number(s.onHand) === 0 && Number(s.reserved) === 0)) return null;
                              return (
                                <span key={sKey} className="rounded bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-1.5 py-0.5 font-bold">
                                  {sKey}: {s.onHand} {s.reserved > 0 ? `(${s.reserved} held)` : ''}
                                </span>
                              );
                            })}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center justify-between gap-3 text-xs font-semibold text-[var(--c-muted)]">
                          <span>{t('invCurrentShort')}: <strong className="text-[var(--c-text)]">{Number(row.currentStock) ?? 0}</strong></span>
                          <span>{t('invMinShort')}: <strong className="text-[var(--c-text)]">{Number(row.minimumStock) ?? 0}</strong></span>
                          <span>{t('invCost')}: <strong className="text-[var(--c-text)]">{fmtCost(row.cost)}</strong></span>
                          <div className="ml-auto flex items-center gap-1.5">
                            {!row.stores && (
                              <button
                                type="button"
                                onClick={() => openEnableStoresModal(row)}
                                className="inline-flex h-7 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 dark:bg-blue-950/40 dark:border-blue-800 px-2 text-xs font-bold text-blue-700 dark:text-blue-300"
                              >
                                Enable Stores
                              </button>
                            )}
                            <button type="button" onClick={() => openEdit(row)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">{t('edit')}</button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  {stockTotalPages > 1 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--c-border-soft)] bg-[var(--c-bg)]/30 px-4 sm:px-5 py-3 text-xs">
                      <span className="font-semibold text-[var(--c-muted)]">
                        Page {safeStockPage} / {stockTotalPages} · {visibleItems.length} {t('invItems')}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setStockPage((p) => Math.max(1, p - 1))}
                          disabled={safeStockPage <= 1}
                          className="inline-flex h-8 items-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 font-bold text-[var(--c-text)] disabled:opacity-40"
                        >
                          Previous
                        </button>
                        <button
                          type="button"
                          onClick={() => setStockPage((p) => Math.min(stockTotalPages, p + 1))}
                          disabled={safeStockPage >= stockTotalPages}
                          className="inline-flex h-8 items-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 font-bold text-[var(--c-text)] disabled:opacity-40"
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>

            {/* Enable Stores Confirmation Modal (WP-3.9.1 / OD-02) */}
            {enableStoresModalItem && (
              <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#1E293B]/30 dark:bg-[#12131A]/70 px-4 py-6 backdrop-blur-md">
                <div className="w-full max-w-md rounded-2xl border border-[var(--c-border-soft)] bg-white dark:bg-[#1C1D24] p-6 shadow-[0_10px_25px_-5px_rgba(0,0,0,0.1)]">
                  <div className="flex items-center justify-between gap-3 mb-4">
                    <h3 className="text-sm font-black text-[var(--c-text)]">Enable Store Tracking</h3>
                    <button
                      type="button"
                      disabled={enableStoresSubmitting}
                      onClick={closeEnableStoresModal}
                      className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--c-muted)] hover:text-[var(--c-text)] hover:bg-[var(--c-bg)] dark:hover:bg-[#252631]"
                    >
                      ✕
                    </button>
                  </div>

                  <div className="space-y-4">
                    <div className="rounded-xl border border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 p-3">
                      <div className="text-xs font-bold text-[var(--c-text)]">{enableStoresModalItem.name}</div>
                      <div className="text-[11px] text-[var(--c-muted)] mt-0.5">
                        Category: {enableStoresModalItem.category} · Unit: {enableStoresModalItem.unit}
                      </div>
                      <div className="mt-2 text-xs font-semibold text-[var(--c-text)]">
                        Current Legacy Balance: <strong className="font-black">{numOrZero(enableStoresModalItem.currentStock)} {enableStoresModalItem.unit}</strong>
                      </div>
                    </div>

                    <div className="text-xs text-[var(--c-muted)] leading-relaxed space-y-2">
                      <p>
                        This item currently operates in <strong>Legacy (No Stores)</strong> mode. Enabling store tracking transitions it to the canonical multi-store architecture:
                      </p>
                      <ul className="list-disc pl-4 space-y-1 text-[11px]">
                        <li>Existing balance of <strong>{numOrZero(enableStoresModalItem.currentStock)} {enableStoresModalItem.unit}</strong> will be placed in <strong>Main Store (MAIN)</strong>.</li>
                        <li>Kitchen, Barista, and Jebena stores will be initialized at <strong>0</strong>.</li>
                        <li>Root currentStock remains unchanged at <strong>{numOrZero(enableStoresModalItem.currentStock)} {enableStoresModalItem.unit}</strong>.</li>
                        <li>Enables inter-store transfers, store-specific receiving, waste, and adjustments.</li>
                      </ul>
                      <p className="text-[10px] text-[var(--c-muted)] italic">
                        Note: This operation initializes physical custody. It does not represent a new physical receipt.
                      </p>
                    </div>

                    {Number(enableStoresModalItem.reservedStock) > 0 && (
                      <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 p-3 text-xs text-amber-900 dark:text-amber-200">
                        <div className="font-bold flex items-center gap-1.5">
                          <IconAlertTriangleFilled size={14} className="text-amber-600" />
                          <span>Active Reservations Exist</span>
                        </div>
                        <p className="mt-1 text-[11px]">
                          This item has <strong>{enableStoresModalItem.reservedStock} {enableStoresModalItem.unit}</strong> held by active orders. To prevent stock corruption, all pending orders must be completed or cancelled before store tracking can be enabled.
                        </p>
                      </div>
                    )}

                    {enableStoresError && (
                      <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-3 text-xs font-semibold text-[#DC2626]">
                        {enableStoresError}
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-2">
                      <button
                        type="button"
                        disabled={enableStoresSubmitting}
                        onClick={closeEnableStoresModal}
                        className="h-9 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-4 text-xs font-bold text-[var(--c-muted)]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={enableStoresSubmitting || Number(enableStoresModalItem.reservedStock) > 0}
                        onClick={handleConfirmEnableStores}
                        className="h-9 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 text-xs font-black uppercase tracking-wide text-white shadow-sm disabled:opacity-50"
                      >
                        {enableStoresSubmitting ? 'Enabling...' : 'Confirm Enable Stores'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Edit Item Modal */}
            {editItem && (
              <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#1E293B]/30 dark:bg-[#12131A]/70 px-4 py-6 backdrop-blur-md">
                <div className="w-full max-w-lg rounded-2xl border border-[var(--c-border-soft)] bg-white dark:bg-[#1C1D24] p-6 shadow-[0_10px_25px_-5px_rgba(0,0,0,0.1)]">
                  <div className="flex items-center justify-between gap-3 mb-4">
                    <h3 className="text-sm font-black text-[var(--c-text)]">{t('invEditItem')} {editItem.name}</h3>
                    <button type="button" onClick={() => setEditItem(null)} className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--c-muted)] hover:text-[var(--c-text)] hover:bg-[var(--c-bg)] dark:hover:bg-[#252631]">✕</button>
                  </div>
                  <form onSubmit={handleEditItem} className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('uiName')}</span>
                      <input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invCategoryField')}</span>
                      <input value={editForm.category} onChange={(e) => setEditForm({ ...editForm, category: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invStockArea')}</span>
                      <select
                        value={editForm.stockGroup}
                        onChange={(e) => {
                          const nextGroup = e.target.value;
                          setEditForm({
                            ...editForm,
                            stockGroup: nextGroup,
                            stockAccess: resolveFormStockAccess(nextGroup, editForm.stockAccess),
                          });
                        }}
                        className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                      >
                        <option value="">{t('invUnassigned')}</option>
                        {STOCK_GROUP_VALUES.map((group) => (
                          <option key={group} value={group}>{t(`invStockGroup${group.charAt(0)}${group.slice(1).toLowerCase()}`) || STOCK_GROUP_LABELS[group]}</option>
                        ))}
                      </select>
                    </label>
                    {(() => {
                      const editAccessEligible = isStockAccessEligibleGroup(editForm.stockGroup);
                      const effectiveEditAccess = resolveFormStockAccess(editForm.stockGroup, editForm.stockAccess);
                      return (
                        <label className="block">
                          <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invStockAccess')}</span>
                          <select
                            value={effectiveEditAccess}
                            onChange={(e) =>
                              setEditForm({
                                ...editForm,
                                stockAccess: resolveFormStockAccess(editForm.stockGroup, e.target.value),
                              })
                            }
                            className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                          >
                            <option value={STOCK_ACCESS.OWN_STATION}>{t('invStockAccessOwn')}</option>
                            <option value={STOCK_ACCESS.SHARED} disabled={!editAccessEligible}>
                              {t('invStockAccessShared')}
                            </option>
                          </select>
                          <span className="mt-1 block text-[11px] leading-snug text-[var(--c-muted)]">
                            {!editAccessEligible
                              ? t('invStockAccessIneligibleHint')
                              : effectiveEditAccess === STOCK_ACCESS.SHARED
                                ? t('invStockAccessSharedHint')
                                : `${t('invStockAccessOwnHint')} ${t('invStockAccessConflictHint')}`}
                          </span>
                        </label>
                      );
                    })()}
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invUnit')}</span>
                      <UnitSelect value={editForm.unit} onChange={(v) => setEditForm({ ...editForm, unit: v })} />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invMinStock')}</span>
                      <input type="number" min="0" value={editForm.minimumStock} onChange={(e) => setEditForm({ ...editForm, minimumStock: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invCost')}</span>
                      <input type="number" min="0" step="0.01" value={editForm.cost} onChange={(e) => setEditForm({ ...editForm, cost: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('status')}</span>
                      <select value={editForm.status} onChange={(e) => setEditForm({ ...editForm, status: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30">
                        <option value="In Stock">{t('invInStock')}</option>
                        <option value="Low Stock">{t('invLowStock')}</option>
                        <option value="Out Of Stock">{t('invOutOfStock')}</option>
                      </select>
                    </label>
                    <div className="sm:col-span-2 flex items-center gap-2">
                      <button type="submit" disabled={editBusy} className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50">{editBusy ? t('invSaving') : t('invSave')}</button>
                      <button type="button" onClick={() => setEditItem(null)} className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-4 text-xs font-bold text-[var(--c-muted)]">{t('invCancel')}</button>
                      {editError && <span className="text-xs font-semibold text-[#DC2626]">{editError}</span>}
                    </div>
                    <p className="sm:col-span-2 text-[11px] font-medium text-[var(--c-muted)]">{t('invStockNoteLocked')}</p>
                  </form>
                </div>
              </div>
            )}

            {/* Sellable Extras designation subsection (WP-2AD-REARCHITECT-P2) */}
            <section aria-labelledby="sellable-extras-heading" className="mt-6 border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 px-4 sm:px-5 py-4">
                <div>
                  <h2 id="sellable-extras-heading" className="text-sm font-black text-[var(--c-text)]">Sellable Extras</h2>
                </div>
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 py-1 text-[11px] font-bold text-[var(--c-muted)]">
                    {loadingExtras ? '…' : `${scopedExtras.length} ${t('invItems')}`}
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowExtraAdd((v) => !v)}
                    className="inline-flex h-8 items-center justify-center rounded-xl bg-[var(--c-accent)] px-3 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm"
                  >
                    {showExtraAdd ? t('close') : `+ ${t('invAddExtra')}`}
                  </button>
                  <button
                    type="button"
                    onClick={fetchExtras}
                    className="inline-flex h-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-muted)] shadow-sm"
                  >
                    {t('invRefresh')}
                  </button>
                </div>
              </div>

              {(() => {
                const renderExtraFields = (formState, setFormState, { isEdit = false, currentExtraId = null } = {}) => {
                  const candidates = availableExtraDesignationCandidates(items, extras, isEdit ? currentExtraId : null);
                  const selectedInv =
                    items.find((it) => String(it._id || it.id) === String(formState.inventoryItemId)) ||
                    (isEdit && editExtra?.inventory && String(editExtra.inventory._id || editExtra.inventory.id) === String(formState.inventoryItemId)
                      ? editExtra.inventory
                      : null);
                  const selectedInCandidates = candidates.some(
                    (it) => String(it._id || it.id) === String(formState.inventoryItemId),
                  );
                  const selectedStation = selectedInv
                    ? stationForStockGroup(selectedInv.stockGroup) || stockGroupLabel(selectedInv.stockGroup)
                    : '';
                  const waiterUnit = selectedInv ? resolveExtraWaiterDisplayUnit(selectedInv.unit) : null;

                  return (
                    <>
                      <div className="sm:col-span-2">
                        <label className="block">
                          <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">Source Station Stock Item (Kitchen / Barista / Jebena) *</span>
                          <select
                            value={formState.inventoryItemId}
                            onChange={(e) => setFormState({ ...formState, inventoryItemId: e.target.value })}
                            className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                          >
                            <option value="">{t('invSelectItem')}</option>
                            {isEdit && formState.inventoryItemId && !selectedInCandidates && (
                              <option value={formState.inventoryItemId}>
                                {formatExtraOptionDisplay(
                                  selectedInv
                                    ? {
                                        ...selectedInv,
                                        stockGroupLabel: stockGroupLabel(selectedInv.stockGroup),
                                      }
                                    : null,
                                  formState.inventoryItemId,
                                  {
                                    unassignedLabel: t('invUnassigned'),
                                    unavailableLabel: t('invUnavailable') || 'Unavailable',
                                    localizedName: selectedInv
                                      ? getLocalizedSingleString(selectedInv.name, lang)
                                      : null,
                                  }
                                )}
                              </option>
                            )}
                            {candidates.map((it) => {
                              const wUnit = resolveExtraWaiterDisplayUnit(it.unit);
                              return (
                                <option key={it._id || it.id} value={it._id || it.id}>
                                  {getLocalizedSingleString(it.name, lang)} · {stationForStockGroup(it.stockGroup) || stockGroupLabel(it.stockGroup)} · {it.unit}{wUnit && wUnit !== it.unit ? ` → Waiter: ${wUnit}` : ''}
                                </option>
                              );
                            })}
                          </select>
                        </label>
                        {extraStockCandidates.length === 0 ? (
                          <p className="mt-1 text-[11px] font-medium text-[#D97706]">
                            No eligible Kitchen, Barista, or Jebena stock items found. Create the stock item in the Stock table above first.
                          </p>
                        ) : !isEdit && unlinkedExtraCandidates.length === 0 ? (
                          <p className="mt-1 text-[11px] font-medium text-[var(--c-muted)]">
                            All eligible Kitchen, Barista, and Jebena stock items are already designated as Extras.
                          </p>
                        ) : selectedInv ? (
                          <p className="mt-1 text-[11px] font-medium text-[var(--c-muted)]">
                            Canonical item: <strong className="text-[var(--c-text)]">{getLocalizedSingleString(selectedInv.name, lang)}</strong> · Station <strong className="text-[var(--c-text)]">{selectedStation || t('invUnassigned')}</strong> · Stock unit <strong className="text-[var(--c-text)]">{selectedInv.unit || '—'}</strong> · Waiter input unit <strong className="text-[var(--c-text)]">{waiterUnit || selectedInv.unit || '—'}</strong>
                          </p>
                        ) : null}
                      </div>

                      <label className="sm:col-span-2 flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={formState.isAvailable}
                          onChange={(e) => setFormState({ ...formState, isAvailable: e.target.checked })}
                          className="h-4 w-4 rounded border-[var(--c-border-soft)] text-[var(--c-accent)] focus:ring-[var(--c-accent)]/30"
                        />
                        <span className="text-xs font-bold text-[var(--c-muted)]">{t('invAvailable')}</span>
                      </label>
                    </>
                  );
                };

                return (
                  <>
                    {/* Designate Extra form */}
                    {showExtraAdd && (
                      <div className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/30 px-4 sm:px-5 py-4">
                        <form onSubmit={handleAddExtra} className="grid gap-3 sm:grid-cols-2">
                          {renderExtraFields(extraForm, setExtraForm, { isEdit: false })}
                          <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
                            <button
                              type="submit"
                              disabled={extraBusy}
                              className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50"
                            >
                              {extraBusy ? t('invSaving') : t('invCreateExtra')}
                            </button>
                            <button
                              type="button"
                              onClick={() => { setShowExtraAdd(false); setExtraFormError(''); setExtraForm(EMPTY_EXTRA_FORM); }}
                              className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-4 text-xs font-bold text-[var(--c-muted)]"
                            >
                              {t('invCancel')}
                            </button>
                            {extraFormError && (
                              <span role="alert" className="text-xs font-semibold text-[#DC2626]">{extraFormError}</span>
                            )}
                          </div>
                        </form>
                      </div>
                    )}

                    {loadingExtras ? (
                      <div className="p-6 space-y-3">
                        {Array.from({ length: 3 }).map((_, i) => (
                          <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
                        ))}
                      </div>
                    ) : extrasError ? (
                      <div className="px-4 sm:px-5 py-8 text-center">
                        <p role="alert" className="text-sm font-bold text-[#DC2626]">{extrasError}</p>
                        <button type="button" onClick={fetchExtras} className="mt-3 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 py-1.5 text-xs font-bold text-[var(--c-muted)]">{t('uiRetry')}</button>
                      </div>
                    ) : scopedExtras.length === 0 ? (
                      <div className="px-4 sm:px-5 py-10 text-center">
                        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] text-[var(--c-muted)] mb-3"><IconStackFilled size={20} className="h-5 w-5" /></div>
                        <p className="text-sm font-black text-[var(--c-text)]">{t('invNoExtras')}</p>
                        <p className="mt-1 text-xs font-medium text-[var(--c-muted)] max-w-[46ch] mx-auto">Approve existing Kitchen, Barista, or Jebena stock items here so Waiters can select them as Extras.</p>
                      </div>
                    ) : (
                      <>
                        <div className="hidden sm:block overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead className="bg-[var(--c-bg)] text-left text-xs uppercase tracking-wide text-[var(--c-muted)]">
                              <tr>
                                <th className="px-4 py-3 font-black">{t('uiName')}</th>
                                <th className="px-4 py-3 font-black">Station</th>
                                <th className="px-4 py-3 font-black">Stock Unit → Waiter Unit</th>
                                <th className="px-4 py-3 text-right font-black">{t('invAvailable')}</th>
                                <th className="px-4 py-3 text-right font-black">{t('invActions')}</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--c-border-soft)]">
                              {scopedExtras.map((ex) => {
                                const inv = ex.inventory || items.find((it) => String(it._id || it.id) === String(ex.inventoryItemId));
                                const { title: extraTitle } = formatExtraRowDisplay(ex, inv, {
                                  unavailableLabel: t('invUnavailable') || 'Unavailable',
                                  localizedName: getLocalizedSingleString(inv?.name || ex.name, lang),
                                });
                                const stockUnit = ex.stockUnit || inv?.unit || null;
                                const waiterUnit = ex.waiterUnit || (stockUnit ? resolveExtraWaiterDisplayUnit(stockUnit) : null);
                                const invStation = ex.consumingStation || (inv ? stationForStockGroup(inv.stockGroup) || stockGroupLabel(inv.stockGroup) : '');
                                return (
                                  <tr key={ex._id || ex.id}>
                                    <td className="px-4 py-3.5 font-bold text-[var(--c-text)]">{extraTitle}</td>
                                    <td className="px-4 py-3.5">
                                      {inv ? (
                                        <span className="inline-flex rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2.5 py-1 text-xs font-bold text-[var(--c-muted)]">
                                          {invStation || t('invUnassigned')}
                                        </span>
                                      ) : (
                                        <span className="text-xs font-semibold text-[#DC2626]">{t('invExtraStockMissing')}</span>
                                      )}
                                    </td>
                                    <td className="px-4 py-3.5 text-xs font-semibold text-[var(--c-text)]">
                                      {stockUnit ? `${stockUnit} → Waiter: ${waiterUnit || stockUnit}` : '—'}
                                    </td>
                                    <td className="px-4 py-3.5 text-right">
                                      <button type="button" onClick={() => handleToggleExtraAvailability(ex)} className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-black uppercase ${ex.isAvailable === false ? 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]' : 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0]'}`}>
                                        {ex.isAvailable === false ? t('invUnavailable') : t('invAvailable')}
                                      </button>
                                    </td>
                                    <td className="px-4 py-3.5 text-right whitespace-nowrap">
                                      <button type="button" onClick={() => openEditExtra(ex)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">{t('edit')}</button>
                                      <button type="button" onClick={() => handleDeleteExtra(ex)} className="ml-1.5 inline-flex h-7 items-center justify-center rounded-lg border border-[#FECACA] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[#DC2626]">{t('delete')}</button>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        <div className="sm:hidden divide-y divide-[var(--c-border-soft)]">
                          {scopedExtras.map((ex) => {
                            const inv = ex.inventory || items.find((it) => String(it._id || it.id) === String(ex.inventoryItemId));
                            const { title: extraTitle } = formatExtraRowDisplay(ex, inv, {
                              unavailableLabel: t('invUnavailable') || 'Unavailable',
                              localizedName: getLocalizedSingleString(inv?.name || ex.name, lang),
                            });
                            const stockUnit = ex.stockUnit || inv?.unit || null;
                            const waiterUnit = ex.waiterUnit || (stockUnit ? resolveExtraWaiterDisplayUnit(stockUnit) : null);
                            const invStation = ex.consumingStation || (inv ? stationForStockGroup(inv.stockGroup) || stockGroupLabel(inv.stockGroup) : '');
                            return (
                              <div key={`m-${ex._id || ex.id}`} className="px-4 py-3.5 flex flex-col gap-2">
                                <div className="flex items-start justify-between gap-3">
                                  <div className="min-w-0">
                                    <p className="truncate text-sm font-black text-[var(--c-text)]">{extraTitle}</p>
                                    <p className="mt-1 inline-flex rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2 py-0.5 text-[11px] font-bold text-[var(--c-muted)]">{invStation || t('invUnassigned')}</p>
                                  </div>
                                  <span className="shrink-0 text-xs font-bold text-[var(--c-muted)]">{stockUnit ? `${stockUnit} → ${waiterUnit || stockUnit}` : '—'}</span>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <button type="button" onClick={() => handleToggleExtraAvailability(ex)} className={`inline-flex h-7 items-center justify-center rounded-lg border px-2.5 text-[11px] font-black uppercase ${ex.isAvailable === false ? 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]' : 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0]'}`}>
                                    {ex.isAvailable === false ? t('invUnavailable') : t('invAvailable')}
                                  </button>
                                  <button type="button" onClick={() => openEditExtra(ex)} className="ml-auto inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">{t('edit')}</button>
                                  <button type="button" onClick={() => handleDeleteExtra(ex)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[#FECACA] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[#DC2626]">{t('delete')}</button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </>
                    )}

                    {/* Edit Extra Designation modal */}
                    {editExtra && (
                      <div role="dialog" aria-modal="true" aria-labelledby="edit-extra-modal-title" className="fixed inset-0 z-[100] flex items-center justify-center bg-[#1E293B]/30 dark:bg-[#12131A]/70 px-4 py-6 backdrop-blur-md">
                        <div className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl border border-[var(--c-border-soft)] bg-white dark:bg-[#1C1D24] p-6 shadow-[0_10px_25px_-5px_rgba(0,0,0,0.1)]">
                          <div className="flex items-center justify-between gap-3 mb-4">
                            <h3 id="edit-extra-modal-title" className="text-sm font-black text-[var(--c-text)]">
                              {t('invEditExtra')}{' '}
                              {formatExtraRowDisplay(editExtra, editExtra.inventory, {
                                unavailableLabel: t('invUnavailable') || 'Unavailable',
                                localizedName: getLocalizedSingleString(editExtra.name, lang),
                              }).title}
                            </h3>
                            <button type="button" onClick={() => setEditExtra(null)} className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--c-muted)] hover:text-[var(--c-text)] hover:bg-[var(--c-bg)] dark:hover:bg-[#252631]">✕</button>
                          </div>
                          <form onSubmit={handleEditExtra} className="grid gap-3 sm:grid-cols-2">
                            {renderExtraFields(editExtraForm, setEditExtraForm, { isEdit: true, currentExtraId: editExtra._id || editExtra.id })}
                            <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
                              <button type="submit" disabled={editExtraBusy} className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50">{editExtraBusy ? t('invSaving') : t('invSave')}</button>
                              <button type="button" onClick={() => setEditExtra(null)} className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-4 text-xs font-bold text-[var(--c-muted)]">{t('invCancel')}</button>
                              {editExtraError && <span role="alert" className="text-xs font-semibold text-[#DC2626]">{editExtraError}</span>}
                            </div>
                          </form>
                        </div>
                      </div>
                    )}
                  </>
                );
              })()}
            </section>
          </>
        ) : activeTab === 'movements' ? (
          <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 px-4 sm:px-5 py-4">
              <div className="flex items-center gap-3">
                <h2 className="text-sm font-black text-[var(--c-text)]">
                  {movementSubTab === 'movements' ? (t('invMovements') || 'Stock Movements') : (t('invAudits') || 'Audit Trail')}
                </h2>
                <div className="inline-flex rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] p-0.5 text-xs font-bold shadow-sm">
                  <button
                    type="button"
                    onClick={() => setMovementSubTab('movements')}
                    className={`rounded-lg px-2.5 py-1 transition-all ${
                      movementSubTab === 'movements'
                        ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white shadow-sm'
                        : 'text-[var(--c-muted)] hover:text-[var(--c-text)]'
                    }`}
                  >
                    {t('invMovements') || 'Movements'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setMovementSubTab('audits')}
                    className={`rounded-lg px-2.5 py-1 transition-all ${
                      movementSubTab === 'audits'
                        ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white shadow-sm'
                        : 'text-[var(--c-muted)] hover:text-[var(--c-text)]'
                    }`}
                  >
                    {t('invAudits') || 'Audits'}
                  </button>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex rounded-full border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 py-1 text-[11px] font-bold text-[var(--c-muted)]">
                  {movementSubTab === 'movements'
                    ? (loadingMovements ? '…' : `${visibleMovements.length} ${t('invMovementsCount') || 'movements'}`)
                    : (loadingAudits ? '…' : `${audits.length} ${t('invAuditsCount') || 'audits'}`)}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    fetchMovements(movementItemId);
                    fetchAudits();
                  }}
                  className="inline-flex h-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-muted)] shadow-sm"
                >
                  {t('invRefresh') || 'Refresh'}
                </button>
              </div>
            </div>

            {/* Filter controls */}
            <div className="flex flex-wrap items-center gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/20 px-4 sm:px-5 py-3 text-xs">
              <div className="flex items-center gap-1.5">
                <span className="font-bold text-[var(--c-muted)]">{t('invFilterByItem') || 'Item'}:</span>
                <select
                  value={movementItemId}
                  onChange={(e) => {
                    setMovementItemId(e.target.value);
                    fetchMovements(e.target.value);
                  }}
                  className="h-8 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2 text-xs font-semibold text-[var(--c-text)]"
                >
                  <option value="">{t('invAllItems') || 'All Items'}</option>
                  {scopedItems.map((it) => (
                    <option key={it._id || it.id} value={it._id || it.id}>
                      {it.name} ({it.unit})
                    </option>
                  ))}
                </select>
              </div>

              {movementSubTab === 'movements' && (
                <div className="flex items-center gap-1.5">
                  <span className="font-bold text-[var(--c-muted)]">{t('invFilterByType') || 'Type'}:</span>
                  <select
                    value={movementTypeFilter}
                    onChange={(e) => setMovementTypeFilter(e.target.value)}
                    className="h-8 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2 text-xs font-semibold text-[var(--c-text)]"
                  >
                    <option value="ALL">{t('invAllTypes') || 'All Types'}</option>
                    <option value="IN">{t('invMovementIn') || 'IN (Receive)'}</option>
                    <option value="OUT">{t('invMovementOut') || 'OUT (Sale/Waste)'}</option>
                    <option value="ADJUSTMENT">{t('invMovementAdjustment') || 'ADJUSTMENT'}</option>
                  </select>
                </div>
              )}
            </div>

            {movementSubTab === 'movements' ? (
              loadingMovements ? (
                <div className="p-6 space-y-3">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
                  ))}
                </div>
              ) : movementsError ? (
                <div className="m-4 rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-4 text-xs font-semibold text-[#DC2626] flex items-center justify-between">
                  <span>{movementsError}</span>
                  <button type="button" onClick={() => fetchMovements(movementItemId)} className="rounded-lg bg-white border border-[#FECACA] px-2.5 py-1">{t('uiRetry') || 'Retry'}</button>
                </div>
              ) : visibleMovements.length === 0 ? (
                <div className="p-12 text-center text-sm font-bold text-[var(--c-muted)]">
                  {t('invNoMovements') || 'No stock movements recorded'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)] text-[11px] font-black uppercase tracking-wider text-[var(--c-muted)]">
                      <tr>
                        <th className="px-4 sm:px-5 py-3">{t('invDate') || 'Date'}</th>
                        <th className="px-4 sm:px-5 py-3">{t('invItemField') || 'Item'}</th>
                        <th className="px-4 sm:px-5 py-3">Store Custody</th>
                        <th className="px-4 sm:px-5 py-3">{t('invMovementType') || 'Type'}</th>
                        <th className="px-4 sm:px-5 py-3 text-right">{t('qty') || 'Quantity'}</th>
                        <th className="px-4 sm:px-5 py-3">{t('invMovementReason') || 'Reason'}</th>
                        <th className="px-4 sm:px-5 py-3">{t('invNotes') || 'Notes'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--c-border-soft)] text-xs">
                      {visibleMovements
                        .map((m) => {
                          const matchedItem = items.find((it) => String(it._id || it.id) === String(m.item));
                          const itemName = formatMovementItemDisplay(
                            m,
                            items,
                            t('invUnavailable') || 'Unavailable'
                          );
                          const unit = m.unit || matchedItem?.unit || '';
                          const isOut = m.type === 'OUT';
                          const isIn = m.type === 'IN';
                          return (
                            <tr key={m._id || m.id} className="hover:bg-[var(--c-bg)]/30">
                              <td className="px-4 sm:px-5 py-3 font-semibold text-[var(--c-muted)] whitespace-nowrap">
                                {fmtDateTime(m.createdAt, lang)}
                              </td>
                              <td className="px-4 sm:px-5 py-3 font-bold text-[var(--c-text)]">
                                {itemName}
                              </td>
                              <td className="px-4 sm:px-5 py-3 font-semibold whitespace-nowrap">
                                {m.reason === 'Transfer' || m.fromStore || m.toStore ? (
                                  <span className="inline-flex items-center gap-1 rounded bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2 py-0.5 text-[10px] font-bold text-[var(--c-text)]">
                                    <span className="text-[var(--c-muted)]">{m.fromStore || '—'}</span>
                                    <span>→</span>
                                    <span className="text-[var(--c-accent)]">{m.toStore || '—'}</span>
                                    {m.storeId && <span className="opacity-60 text-[9px]">({m.storeId})</span>}
                                  </span>
                                ) : m.storeId ? (
                                  <span className="inline-flex items-center rounded bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--c-text)]">
                                    {m.storeId}
                                  </span>
                                ) : (
                                  <span className="text-[10px] text-[var(--c-muted)] italic">Legacy</span>
                                )}
                              </td>
                              <td className="px-4 sm:px-5 py-3">
                                <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-black uppercase ${
                                  isIn
                                    ? 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7]'
                                    : isOut
                                    ? 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA] dark:bg-[#2A2B36] dark:text-[#FCA5A5]'
                                    : 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]'
                                }`}>
                                  {m.type}
                                </span>
                              </td>
                              <td className={`px-4 sm:px-5 py-3 text-right font-black ${
                                isIn ? 'text-[#15803D] dark:text-[#6EE7B7]' : 'text-[var(--c-text)]'
                              }`}>
                                {isIn ? '+' : isOut ? '-' : ''}{m.quantity} {unit}
                              </td>
                              <td className="px-4 sm:px-5 py-3 text-[var(--c-muted)] font-semibold">
                                <span>{m.reason || '—'}</span>
                                {m.refOrderNumber && (
                                  <span className="ml-1 text-[10px] font-bold text-[var(--c-accent)]">
                                    ({m.refOrderNumber})
                                  </span>
                                )}
                              </td>
                              <td className="px-4 sm:px-5 py-3 text-[var(--c-muted)] max-w-xs truncate">
                                {m.notes || '—'}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              )
            ) : (
              loadingAudits ? (
                <div className="p-6 space-y-3">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
                  ))}
                </div>
              ) : auditsError ? (
                <div className="m-4 rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-4 text-xs font-semibold text-[#DC2626] flex items-center justify-between">
                  <span>{auditsError}</span>
                  <button type="button" onClick={fetchAudits} className="rounded-lg bg-white border border-[#FECACA] px-2.5 py-1">{t('uiRetry') || 'Retry'}</button>
                </div>
              ) : audits.length === 0 ? (
                <div className="p-12 text-center text-sm font-bold text-[var(--c-muted)]">
                  {t('invNoAudits') || 'No audit records found'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)] text-[11px] font-black uppercase tracking-wider text-[var(--c-muted)]">
                      <tr>
                        <th className="px-4 sm:px-5 py-3">{t('invDate') || 'Date'}</th>
                        <th className="px-4 sm:px-5 py-3">{t('invItemField') || 'Item'}</th>
                        <th className="px-4 sm:px-5 py-3">Action</th>
                        <th className="px-4 sm:px-5 py-3">Actor</th>
                        <th className="px-4 sm:px-5 py-3 text-right">Delta / Detail</th>
                        <th className="px-4 sm:px-5 py-3">{t('invNotes') || 'Notes'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--c-border-soft)] text-xs">
                      {audits.map((a) => {
                        const itemName = formatAuditItemDisplay(
                          a,
                          items,
                          t('invUnavailable') || 'Unavailable'
                        );
                        const isPolicyChange =
                          a.entity === 'MenuItem' ||
                          String(a.reason || '').startsWith('MENU_ITEM_INVENTORY_POLICY_CHANGE');
                        const beforePolicy =
                          a.beforeSnapshot?.resolvedPolicy ?? a.beforeSnapshot?.inventoryPolicy;
                        const afterPolicy =
                          a.afterSnapshot?.resolvedPolicy ?? a.afterSnapshot?.inventoryPolicy;
                        const policyDetail =
                          beforePolicy != null || afterPolicy != null
                            ? `${beforePolicy ? formatManagerPolicyLabel(beforePolicy, t) : '—'} → ${afterPolicy ? formatManagerPolicyLabel(afterPolicy, t) : '—'}`
                            : '';
                        return (
                          <tr key={a._id || a.id} className="hover:bg-[var(--c-bg)]/30">
                            <td className="px-4 sm:px-5 py-3 font-semibold text-[var(--c-muted)] whitespace-nowrap">
                              {fmtDateTime(a.createdAt, lang)}
                            </td>
                            <td className="px-4 sm:px-5 py-3 font-bold text-[var(--c-text)]">
                              {isPolicyChange && (
                                <span className="mr-1 inline-flex rounded-full border border-[#BBF7D0] bg-[#F0FDF4] px-2 py-0.5 text-[10px] font-black uppercase text-[#15803D] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7]">
                                  {t('invPolicyChange') || 'Menu classification'}
                                </span>
                              )}
                              {itemName}
                            </td>
                            <td className="px-4 sm:px-5 py-3">
                              <span className="inline-flex rounded-full border border-[var(--c-border-soft)] bg-[var(--c-bg)] px-2 py-0.5 text-[10px] font-black uppercase text-[var(--c-text)]">
                                {isPolicyChange
                                  ? (t('invPolicyChange') || 'Menu classification')
                                  : formatManagerAuditAction(a.action, t)}
                              </span>
                            </td>
                            <td className="px-4 sm:px-5 py-3 text-[var(--c-muted)] font-medium">
                              {formatAuditActorDisplay(a, 'System')}
                            </td>
                            <td className="px-4 sm:px-5 py-3 text-right font-black text-[var(--c-text)]">
                              {isPolicyChange ? '—' : (a.delta?.currentStock != null ? `${a.delta.currentStock > 0 ? '+' : ''}${a.delta.currentStock} ${a.unit || ''}` : '—')}
                            </td>
                            <td className="px-4 sm:px-5 py-3 text-[var(--c-muted)] max-w-xs truncate">
                              {isPolicyChange
                                ? `${policyDetail || a.notes || a.reason || '—'}${a.reason ? ` · ${a.reason}` : ''}`
                                : (a.notes || a.reason || '—')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )
            )}
          </section>
        ) : activeTab === 'suppliers' ? (
          <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 px-4 sm:px-5 py-4">
              <div>
                <h2 className="text-sm font-black text-[var(--c-text)]">{t('invSuppliers')}</h2>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex rounded-full border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 py-1 text-[11px] font-bold text-[var(--c-muted)]">{loadingSuppliers ? '…' : `${suppliers.length} ${t('invSuppliersCount')}`}</span>
                <button type="button" onClick={() => setShowSupAdd((v) => !v)} className="inline-flex h-8 items-center justify-center rounded-xl bg-[var(--c-accent)] px-3 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm">{showSupAdd ? t('close') : `+ ${t('invAddSupplier')}`}</button>
                <button type="button" onClick={fetchSuppliers} className="hidden sm:inline-flex h-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-muted)]">{t('invRefresh')}</button>
              </div>
            </div>
            {suppliersError && (
              <div className="mx-4 sm:mx-5 mt-4 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3">
                <span>{suppliersError}</span>
                <button type="button" onClick={fetchSuppliers} className="shrink-0 rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626]">{t('uiRetry')}</button>
              </div>
            )}
            {successMsg && !itemsError && <div className="mx-4 sm:mx-5 mt-4 rounded-xl border border-[#BBF7D0] bg-[#F0FDF4] px-3.5 py-2.5 text-xs font-bold text-[#15803D]">{successMsg}</div>}
            {showSupAdd && (
              <div className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/30 px-4 sm:px-5 py-4">
                <form onSubmit={handleAddSupplier} className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('uiName')} *</span>
                      <input value={supForm.name} onChange={(e) => setSupForm({ ...supForm, name: e.target.value })} placeholder="Fresh Farms" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invContact')}</span>
                      <input value={supForm.contact} onChange={(e) => setSupForm({ ...supForm, contact: e.target.value })} placeholder="+251 9..." className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block sm:col-span-2">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invAddress')}</span>
                      <input value={supForm.address} onChange={(e) => setSupForm({ ...supForm, address: e.target.value })} placeholder="Addis Ababa" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('status')}</span>
                      <select value={supForm.status} onChange={(e) => setSupForm({ ...supForm, status: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]">
                        <option value="Active">{t('uiActive')}</option>
                        <option value="Inactive">{t('uiDisabled')}</option>
                      </select>
                    </label>
                    <div className="sm:col-span-2 flex items-center gap-2">
                      <button type="submit" disabled={supBusy} className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50">{supBusy ? t('invSaving') : t('invCreateSupplier')}</button>
                    {supError && <span className="text-xs font-semibold text-[#DC2626]">{supError}</span>}
                  </div>
                </form>
              </div>
            )}
            {loadingSuppliers ? (
              <div className="p-6 space-y-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="h-14 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
                ))}
              </div>
            ) : suppliers.length === 0 ? (
              <div className="px-4 sm:px-5 py-12 text-center">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] text-[var(--c-muted)] mb-3"><IconClipboardListFilled size={20} className="h-5 w-5" /></div>
                <p className="text-sm font-black text-[var(--c-text)]">{t('invNoSuppliers')}</p>
                <p className="mt-1 text-xs font-medium text-[var(--c-muted)]">{t('invAddSupplierFirst')} <strong className="text-[var(--c-text)]">+ {t('invAddSupplier')}</strong></p>
              </div>
            ) : (
              <div className="divide-y divide-[var(--c-border-soft)]">
                {suppliers.map((s) => (
                  <div key={s._id || s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-black text-[var(--c-text)]">{s.name}</p>
                      <p className="mt-1 text-xs font-medium text-[var(--c-muted)]">{s.contact || '—'} {s.address || '—'}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-black uppercase ${s.status === 'Active' ? 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7]' : 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]'}`}>{s.status}</span>
                      <button type="button" onClick={() => openEditSup(s)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">{t('edit')}</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {editSup && (
              <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#1E293B]/30 dark:bg-[#12131A]/70 px-4 py-6 backdrop-blur-md">
                <div className="w-full max-w-lg rounded-2xl border border-[var(--c-border-soft)] bg-white dark:bg-[#1C1D24] p-6 shadow-[0_10px_25px_-5px_rgba(0,0,0,0.1)]">
                  <div className="flex items-center justify-between gap-3 mb-4">
                    <h3 className="text-sm font-black text-[var(--c-text)]">{t('invEditSupplier')} {editSup.name}</h3>
                    <button type="button" onClick={() => setEditSup(null)} className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--c-muted)] hover:text-[var(--c-text)] hover:bg-[var(--c-bg)] dark:hover:bg-[#252631]">✕</button>
                  </div>
                  <form onSubmit={handleEditSupplier} className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('uiName')}</span>
                      <input value={editSupForm.name} onChange={(e) => setEditSupForm({ ...editSupForm, name: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invContact')}</span>
                      <input value={editSupForm.contact} onChange={(e) => setEditSupForm({ ...editSupForm, contact: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]" />
                    </label>
                    <label className="block sm:col-span-2">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invAddress')}</span>
                      <input value={editSupForm.address} onChange={(e) => setEditSupForm({ ...editSupForm, address: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]" />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('status')}</span>
                      <select value={editSupForm.status} onChange={(e) => setEditSupForm({ ...editSupForm, status: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]">
                        <option value="Active">{t('uiActive')}</option>
                        <option value="Inactive">{t('uiDisabled')}</option>
                      </select>
                    </label>
                    <div className="sm:col-span-2 flex items-center gap-2">
                      <button type="submit" disabled={editSupBusy} className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50">{editSupBusy ? t('invSaving') : t('invSave')}</button>
                      <button type="button" onClick={() => setEditSup(null)} className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-4 text-xs font-bold text-[var(--c-muted)]">{t('invCancel')}</button>
                      {editSupError && <span className="text-xs font-semibold text-[#DC2626]">{editSupError}</span>}
                    </div>
                  </form>
                </div>
              </div>
            )}
          </section>
        ) : activeTab === 'recipes' ? (
          <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 px-4 sm:px-5 py-4">
              <div>
                <h2 className="text-sm font-black text-[var(--c-text)]">{t('invRecipesMenuTitle')}</h2>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex rounded-full border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 py-1 text-[11px] font-bold text-[var(--c-muted)]">{loadingRecipes ? '…' : `${scopedRecipes.length} ${t('invRecipesCount')}`}</span>
                {(stockGroupFilter === 'ALL' || isPreparationStationScope(stockGroupFilter)) && (
                  <button type="button" onClick={() => setShowRecipeAdd((v) => !v)} className="inline-flex h-8 items-center justify-center rounded-xl bg-[var(--c-accent)] px-3 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm">{showRecipeAdd ? t('close') : `+ ${t('invAddRecipe')}`}</button>
                )}
                <button type="button" onClick={() => { fetchRecipes(); fetchMenu(); }} className="hidden sm:inline-flex h-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-muted)]">{t('invRefresh')}</button>
              </div>
            </div>

            {stockGroupFilter !== 'ALL' && !isPreparationStationScope(stockGroupFilter) ? (
              <div className="px-4 sm:px-5 py-10 text-center space-y-3">
                <p className="text-sm font-black text-[var(--c-text)]">
                  UNASSIGNED items do not belong to a preparation station.
                </p>
                <p className="text-xs font-medium text-[var(--c-muted)]">
                  Recipes belong to preparation stations (KITCHEN, BARISTA, JEBENA). Select a station or All Stock above, or manage Extra Items in the Extras tab.
                </p>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleWorkspaceChange('ALL')}
                    className="inline-flex h-8 items-center rounded-xl bg-[var(--c-accent)] px-3 text-xs font-black uppercase text-[#1E293B] dark:text-white"
                  >
                    Switch to All Stock
                  </button>
                </div>
              </div>
            ) : (
              <>
            {/* Classification Summary & Filter Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/30 px-4 sm:px-5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-bold text-[var(--c-muted)] mr-1">{t('invClassification') || 'Classification'}:</span>
                <button
                  type="button"
                  onClick={() => setRecipeClassificationFilter('ALL')}
                  className={`rounded-xl px-3 py-1 font-bold transition-all ${
                    recipeClassificationFilter === 'ALL'
                      ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white shadow-sm'
                      : 'text-[var(--c-muted)] hover:text-[var(--c-text)] bg-white dark:bg-[#12131A] border border-[var(--c-border-soft)]'
                  }`}
                >
                  {t('invAllCatalog') || 'All Catalog'} ({scopedMenuItems.length})
                </button>
                <button
                  type="button"
                  onClick={() => setRecipeClassificationFilter('TRACKED')}
                  className={`rounded-xl px-3 py-1 font-bold transition-all ${
                    recipeClassificationFilter === 'TRACKED'
                      ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white shadow-sm'
                      : 'text-[var(--c-muted)] hover:text-[var(--c-text)] bg-white dark:bg-[#12131A] border border-[var(--c-border-soft)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-emerald-500" />
                    {t('invTracked') || 'Tracked'} ({trackedCount})
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setRecipeClassificationFilter('UNTRACKED')}
                  className={`rounded-xl px-3 py-1 font-bold transition-all ${
                    recipeClassificationFilter === 'UNTRACKED'
                      ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white shadow-sm'
                      : 'text-[var(--c-muted)] hover:text-[var(--c-text)] bg-white dark:bg-[#12131A] border border-[var(--c-border-soft)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-amber-500" />
                    {t('invUntracked') || 'Untracked'} ({untrackedCount})
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setRecipeClassificationFilter('UNKNOWN')}
                  className={`rounded-xl px-3 py-1 font-bold transition-all ${
                    recipeClassificationFilter === 'UNKNOWN'
                      ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white shadow-sm'
                      : 'text-[var(--c-muted)] hover:text-[var(--c-text)] bg-white dark:bg-[#12131A] border border-[var(--c-border-soft)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-slate-400" />
                    {t('invUnknown') || 'Needs review'} ({unknownCount})
                  </span>
                </button>
              </div>
            </div>

            {recipesError && (
              <div className="mx-4 sm:mx-5 mt-4 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3">
                <span>{recipesError}</span>
                <button type="button" onClick={() => { fetchRecipes(); fetchMenu(); }} className="shrink-0 rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626]">{t('uiRetry')}</button>
              </div>
            )}

            {showRecipeAdd && (
              <div className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/30 px-4 sm:px-5 py-4">
                <form onSubmit={handleAddRecipe} className="space-y-3">
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invMenuItem')} *</span>
                    {loadingMenu ? (
                      <div className="h-9 animate-pulse rounded-xl bg-[var(--c-bg)] border border-[var(--c-border-soft)]" />
                    ) : (
                      <select value={recipeForm.menuItemId} onChange={(e) => setRecipeForm({ ...recipeForm, menuItemId: e.target.value })} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]">
                        <option value="">{t('invSelectMenuItem')}</option>
                        {scopedMenuItems.map((m) => (
                          <option key={m._id || m.id} value={m._id || m.id}>{getMenuDisplayName(m)} {m.price != null ? fmtCost(m.price) : ''}</option>
                        ))}
                      </select>
                    )}
                  </label>
                  <div className="space-y-1.5">
                    <span className="block text-xs font-bold text-[var(--c-muted)]">Recipe Type</span>
                    <div className="flex flex-wrap gap-2">
                      {[
                        { key: 'RECIPE', label: 'Recipe (Multi-Ingredient)' },
                        { key: 'DIRECT_ITEM', label: 'Direct Item (1:1 Packaged Stock)' },
                      ].map((opt) => (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => {
                            setRecipeError('');
                            setRecipeForm((prev) => ({
                              ...prev,
                              type: opt.key,
                            }));
                          }}
                          aria-pressed={recipeForm.type === opt.key}
                          className={`rounded-xl px-3 py-1.5 text-xs font-bold border transition-all ${
                            recipeForm.type === opt.key
                              ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white border-transparent shadow-sm'
                              : 'bg-white dark:bg-[#12131A] text-[var(--c-muted)] border-[var(--c-border-soft)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    {recipeForm.type === 'RECIPE' && (
                      <p className="text-[11px] font-medium text-[var(--c-muted)]">
                        Track this MenuItem through ingredients used to prepare it.
                      </p>
                    )}
                  </div>
                  {recipeForm.type === 'DIRECT_ITEM' ? (
                    <DirectStockPanel
                      menuItem={recipeMenuOf(recipeForm.menuItemId)}
                      existingRecipe={
                        recipes.find(
                          (r) =>
                            String(r.menuItemId || r.menuItem?._id || '') === String(recipeForm.menuItemId) &&
                            r.type === 'DIRECT_ITEM'
                        ) || null
                      }
                      items={items}
                      form={recipeForm.directStock}
                      onChange={(nextDirectStock) =>
                        setRecipeForm((prev) => ({ ...prev, directStock: nextDirectStock }))
                      }
                      getMenuDisplayName={getMenuDisplayName}
                      fmtCost={fmtCost}
                      t={t}
                    />
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-black uppercase tracking-wide text-[var(--c-muted)]">{t('invIngredients')}</span>
                        <button type="button" onClick={() => addRecipeRow(false)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">+ {t('invAddRow')}</button>
                      </div>
                      {recipeForm.ingredients.map((row, idx) => (
                        <div key={idx} className="grid gap-2 sm:grid-cols-[1fr_110px_90px_40px] items-end">
                          <label className="block">
                            <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">{t('invInventoryItem')}</span>
                            <RecipeIngredientItemSelect
                              items={items}
                              menuItem={recipeMenuOf(recipeForm.menuItemId)}
                              value={row.inventoryItemId}
                              onChange={(v) => updateRecipeIngredient(idx, 'inventoryItemId', v, false)}
                              fallbackLabel={row.inventoryItemName || ''}
                              t={t}
                            />
                          </label>
                          <label className="block">
                            <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">{t('invQuantity')}</span>
                            <input type="number" min="0" step="0.001" value={row.quantity} onChange={(e) => updateRecipeIngredient(idx, 'quantity', e.target.value, false)} placeholder="0.5" className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]" />
                          </label>
                          <label className="block">
                            <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">{t('invUnit')}</span>
                            <UnitSelect value={row.unit} onChange={(v) => updateRecipeIngredient(idx, 'unit', v, false)} />
                          </label>
                          <button type="button" onClick={() => removeRecipeRow(idx, false)} className="h-9 w-full sm:w-10 inline-flex items-center justify-center rounded-xl border border-[#FECACA] bg-white text-[#DC2626] text-xs font-bold">✕</button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex items-center gap-2">
                    <button type="submit" disabled={recipeBusy} className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50">{recipeBusy ? t('invSaving') : t('invCreateRecipe')}</button>
                    {returnToUrl && (
                      <a
                        href={returnToUrl}
                        className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-4 text-xs font-bold text-[var(--c-muted)] hover:text-[var(--c-text)]"
                      >
                        ← Return to Menu
                      </a>
                    )}
                    {recipeError && <span role="alert" className="text-xs font-semibold text-[#DC2626]">{recipeError}</span>}
                  </div>
                </form>
              </div>
            )}

            <RecipesMenuInventoryList
              recipeClassificationFilter={recipeClassificationFilter}
              unknownItems={unknownItems}
              unknownCount={unknownCount}
              untrackedItems={untrackedItems}
              loadingRecipes={loadingRecipes}
              scopedRecipes={scopedRecipes}
              policyOfMenuId={policyOfMenuId}
              hasRecipeIssue={hasRecipeIssue}
              getMenuDisplayName={getMenuDisplayName}
              fmtCost={fmtCost}
              lang={lang}
              t={t}
              onCreateRecipeFor={(item) => {
                setRecipeForm({
                  menuItemId: String(item._id || item.id),
                  ingredients: [{ inventoryItemId: '', quantity: '', unit: '' }],
                });
                setShowRecipeAdd(true);
              }}
              onEditRecipe={openEditRecipe}
              onDeactivateRecipe={handleDeactivateRecipe}
            />

            {/* Edit Recipe Modal */}
            {editRecipe && (
              <div role="dialog" aria-modal="true" aria-label={t('invEditRecipe')} className="fixed inset-0 z-[100] flex items-center justify-center bg-[#1E293B]/30 dark:bg-[#12131A]/70 px-4 py-6 backdrop-blur-md overflow-y-auto">
                <div className="w-full max-w-xl rounded-2xl border border-[var(--c-border-soft)] bg-white dark:bg-[#1C1D24] p-6 shadow-[0_10px_25px_-5px_rgba(0,0,0,0.1)] my-auto">
                  <div className="flex items-center justify-between gap-3 mb-4">
                    <h3 className="text-sm font-black text-[var(--c-text)]">{t('invEditRecipe')} {safeManagerText(editRecipe.menuItem ? getMenuDisplayName(editRecipe.menuItem, lang, t('invUnavailable') || 'Unavailable') : null, t('invUnavailable') || 'Unavailable', [editRecipe.menuItemId, editRecipe.menuItem?._id, editRecipe.menuItem?.id])}</h3>
                    <button type="button" onClick={() => setEditRecipe(null)} className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--c-muted)] hover:text-[var(--c-text)] hover:bg-[var(--c-bg)] dark:hover:bg-[#252631]">✕</button>
                  </div>
                  <form onSubmit={handleEditRecipe} className="space-y-3">
                    <label className="block">
                      <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('invMenuItem')}</span>
                      <select
                        value={editRecipeForm.menuItemId}
                        disabled={editRecipe?.type === 'DIRECT_ITEM'}
                        onChange={(e) => {
                          if (editRecipe?.type === 'DIRECT_ITEM') return;
                          setEditRecipeForm({ ...editRecipeForm, menuItemId: e.target.value });
                        }}
                        className={`h-9 w-full rounded-xl border border-[var(--c-border-soft)] px-3 text-sm font-medium ${
                          editRecipe?.type === 'DIRECT_ITEM'
                            ? 'bg-[var(--c-bg)]/60 text-[var(--c-muted)] cursor-not-allowed'
                            : 'bg-white dark:bg-[#12131A] text-[var(--c-text)]'
                        }`}
                      >
                        <option value="">{t('invSelectMenuItem')}</option>
                        {menuItems.map((m) => (
                          <option key={m._id || m.id} value={m._id || m.id}>{getMenuDisplayName(m, lang, t('invUnavailable') || 'Unavailable')}</option>
                        ))}
                      </select>
                      {editRecipe?.type === 'DIRECT_ITEM' && (
                        <span className="mt-1 block text-[11px] font-medium text-[var(--c-muted)]">
                          MenuItem identity is locked for an existing Direct Item.
                        </span>
                      )}
                    </label>
                    <div className="space-y-1.5">
                      <span className="block text-xs font-bold text-[var(--c-muted)]">Recipe Type</span>
                      <div className="flex flex-wrap gap-2">
                        {[
                          { key: 'RECIPE', label: 'Recipe (Multi-Ingredient)' },
                          { key: 'DIRECT_ITEM', label: 'Direct Item (1:1 Packaged Stock)' },
                        ].map((opt) => (
                          <button
                            key={opt.key}
                            type="button"
                            onClick={() => {
                              setEditRecipeError('');
                              setEditRecipeForm((prev) => ({ ...prev, type: opt.key }));
                            }}
                            aria-pressed={editRecipeForm.type === opt.key}
                            className={`rounded-xl px-3 py-1.5 text-xs font-bold border transition-all ${
                              editRecipeForm.type === opt.key
                                ? 'bg-[var(--c-accent)] text-[#1E293B] dark:text-white border-transparent shadow-sm'
                                : 'bg-white dark:bg-[#12131A] text-[var(--c-muted)] border-[var(--c-border-soft)]'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      {editRecipeForm.type === 'RECIPE' && (
                        <p className="text-[11px] font-medium text-[var(--c-muted)]">
                          Track this menu item through ingredients used to prepare it.
                        </p>
                      )}
                    </div>
                    {editRecipeForm.type === 'DIRECT_ITEM' ? (
                      <DirectStockPanel
                        menuItem={recipeMenuOf(editRecipeForm.menuItemId) || editRecipe?.menuItem || null}
                        existingRecipe={editRecipe?.type === 'DIRECT_ITEM' ? editRecipe : null}
                        items={items}
                        form={editRecipeForm.directStock}
                        onChange={(nextDirectStock) =>
                          setEditRecipeForm((prev) => ({ ...prev, directStock: nextDirectStock }))
                        }
                        getMenuDisplayName={getMenuDisplayName}
                        fmtCost={fmtCost}
                        t={t}
                      />
                    ) : (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black uppercase tracking-wide text-[var(--c-muted)]">{t('invIngredients')}</span>
                          <button type="button" onClick={() => addRecipeRow(true)} className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2.5 text-xs font-bold text-[var(--c-muted)]">+ {t('invAddRow')}</button>
                        </div>
                        {editRecipeForm.ingredients.map((row, idx) => (
                          <div key={idx} className="grid gap-2 sm:grid-cols-[1fr_110px_90px_40px] items-end">
                            <label className="block">
                            <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">{t('invInventoryItem')}</span>
                              <RecipeIngredientItemSelect
                                items={items}
                                menuItem={recipeMenuOf(editRecipeForm.menuItemId)}
                                value={row.inventoryItemId}
                                onChange={(v) => updateRecipeIngredient(idx, 'inventoryItemId', v, true)}
                                fallbackLabel={row.inventoryItemName || ''}
                                t={t}
                              />
                            </label>
                            <label className="block">
                            <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">{t('invQuantity')}</span>
                              <input type="number" min="0" step="0.01" value={row.quantity} onChange={(e) => updateRecipeIngredient(idx, 'quantity', e.target.value, true)} className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]" />
                            </label>
                            <label className="block">
                            <span className="mb-1 block text-[11px] font-bold text-[var(--c-muted)]">{t('invUnit')}</span>
                              <UnitSelect value={row.unit} onChange={(v) => updateRecipeIngredient(idx, 'unit', v, true)} />
                            </label>
                            <button type="button" onClick={() => removeRecipeRow(idx, true)} className="h-9 w-full sm:w-10 inline-flex items-center justify-center rounded-xl border border-[#FECACA] bg-white text-[#DC2626] text-xs font-bold">✕</button>
                          </div>
                        ))}
                      </div>
                    )}
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={editRecipeForm.isActive} onChange={(e) => setEditRecipeForm({ ...editRecipeForm, isActive: e.target.checked })} className="h-4 w-4 rounded border-[var(--c-border-soft)]" />
                      <span className="text-xs font-bold text-[var(--c-muted)]">{t('uiActive')}</span>
                    </label>
                    <div className="flex items-center gap-2">
                      <button type="submit" disabled={editRecipeBusy} className="inline-flex h-9 items-center justify-center rounded-xl bg-[var(--c-accent)] px-4 text-xs font-black uppercase tracking-wide text-[#1E293B] dark:text-white shadow-sm disabled:opacity-50">{editRecipeBusy ? t('invSaving') : t('invSave')}</button>
                      <button type="button" onClick={() => setEditRecipe(null)} className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-4 text-xs font-bold text-[var(--c-muted)]">{t('invCancel')}</button>
                      {editRecipeError && <span role="alert" className="text-xs font-semibold text-[#DC2626]">{editRecipeError}</span>}
                    </div>
                  </form>
                </div>
              </div>
            )}
              </>
            )}

          </section>
        ) : activeTab === 'reports' ? (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-black text-[var(--c-text)]">{t('invIntelligence')}</h2>
              <button type="button" onClick={fetchDashboard} className="inline-flex h-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-muted)] shadow-sm">{t('invRefresh')}</button>
            </div>
            {loadingDashboard ? (
              <div className="grid gap-4">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-24 animate-pulse rounded-2xl bg-[var(--c-card)] border border-[var(--c-border-soft)]" />
                  ))}
                </div>
                <div className="h-48 animate-pulse rounded-2xl bg-[var(--c-card)] border border-[var(--c-border-soft)]" />
              </div>
            ) : dashboardError ? (
              <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3">
                <span>{dashboardError}</span>
                <button type="button" onClick={fetchDashboard} className="shrink-0 rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626]">{t('uiRetry')}</button>
              </div>
            ) : !dashboard ? (
              <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] p-8 text-center">
                <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoDashboard')}</p>
              </div>
            ) : (
              <>
                <section aria-label="Inventory overview" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-2">
                    <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invTotalItems')}</p>
                    <p className="text-2xl font-black text-[var(--c-text)]">{dashboard.overview?.totalItems ?? 0}</p>
                    <p className="text-xs font-medium text-[var(--c-muted)]">{t('invDistinctSkus')}</p>
                  </div>
                  <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-2">
                    <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invInventoryValue')}</p>
                    <p className="text-2xl font-black text-[var(--c-text)]">{fmtCost(dashboard.overview?.inventoryValue)}</p>
                    <p className="text-xs font-medium text-[var(--c-muted)]">{t('invValueFormula')}</p>
                  </div>
                  <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-2">
                    <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invLowStock')}</p>
                    <p className="text-2xl font-black text-[#D97706] dark:text-[#FBBF24]">{dashboard.overview?.lowStockCount ?? 0}</p>
                    <p className="text-xs font-medium text-[var(--c-muted)]">{t('invLowFormula')}</p>
                  </div>
                  <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl p-4 bg-[var(--c-card)] flex flex-col gap-2">
                    <p className="text-[11px] font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invOutOfStock')}</p>
                    <p className="text-2xl font-black text-[#DC2626]">{dashboard.overview?.outOfStockCount ?? 0}</p>
                    <p className="text-xs font-medium text-[var(--c-muted)]">{t('invOutFormula')}</p>
                  </div>
                </section>
                <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] p-4">
                    <h3 className="text-xs font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invFoodCostHist')}</h3>
                  <p className="mt-2 text-2xl font-black text-[var(--c-text)]">{fmtCost(dashboard.foodCost?.foodCost)}</p>
                </section>
                <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
                  <div className="px-4 sm:px-5 py-4 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50">
                      <h3 className="text-sm font-black text-[var(--c-text)]">{t('invConsumption')}</h3>
                  </div>
                  {(!dashboard.consumption || dashboard.consumption.length === 0) ? (
                    <div className="px-4 sm:px-5 py-8 text-center">
                        <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoConsumption')}</p>
                        <p className="text-xs font-medium text-[var(--c-muted)]">{t('invSaleDeductionNote')}</p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-[var(--c-bg)] text-left text-xs uppercase tracking-wide text-[var(--c-muted)]">
                            <tr><th className="px-4 py-3 font-black">{t('invIngredient')}</th><th className="px-4 py-3 text-right font-black">{t('invQuantityUsed')}</th><th className="px-4 py-3 font-black">{t('invUnit')}</th></tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--c-border-soft)]">
                          {dashboard.consumption.map((row) => (
                            <tr key={row.itemId}><td className="px-4 py-2.5 font-bold text-[var(--c-text)]">{row.name}</td><td className="px-4 py-2.5 text-right font-black text-[var(--c-text)]">{row.quantityUsed}</td><td className="px-4 py-2.5 font-medium text-[var(--c-muted)]">{row.unit}</td></tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
                <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
                  <div className="px-4 sm:px-5 py-4 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50">
                      <h3 className="text-sm font-black text-[var(--c-text)]">{t('invWaste')}</h3>
                  </div>
                  <div className="px-4 sm:px-5 py-3 flex flex-wrap gap-4 text-xs font-bold text-[var(--c-muted)]">
                      <span>{t('invTotalQty')}: <strong className="text-[var(--c-text)]">{dashboard.waste?.totalWasteQuantity ?? 0}</strong></span>
                      <span>{t('invTotalCost')}: <strong className="text-[var(--c-text)]">{fmtCost(dashboard.waste?.totalWasteCost)}</strong></span>
                  </div>
                  {(!dashboard.waste?.items || dashboard.waste.items.length === 0) ? (
                    <div className="px-4 sm:px-5 py-6 text-center">
                        <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoWaste')}</p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-[var(--c-bg)] text-left text-xs uppercase tracking-wide text-[var(--c-muted)]">
                            <tr><th className="px-4 py-3 font-black">{t('invIngredient')}</th><th className="px-4 py-3 text-right font-black">{t('qty')}</th><th className="px-4 py-3 text-right font-black">{t('invCost')}</th></tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--c-border-soft)]">
                          {dashboard.waste.items.map((row) => (
                            <tr key={row.itemId}><td className="px-4 py-2.5 font-bold text-[var(--c-text)]">{row.name}</td><td className="px-4 py-2.5 text-right font-black text-[var(--c-text)]">{row.quantity}</td><td className="px-4 py-2.5 text-right font-medium text-[var(--c-text)]">{fmtCost(row.cost)}</td></tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
                <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
                  <div className="px-4 sm:px-5 py-4 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50">
                      <h3 className="text-sm font-black text-[var(--c-text)]">{t('invTopIngredients')}</h3>
                  </div>
                  {(!dashboard.topIngredients || dashboard.topIngredients.length === 0) ? (
                    <div className="px-4 sm:px-5 py-8 text-center">
                        <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoConsumptionYet')}</p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-[var(--c-bg)] text-left text-xs uppercase tracking-wide text-[var(--c-muted)]">
                            <tr><th className="px-4 py-3 font-black">#</th><th className="px-4 py-3 font-black">{t('invIngredient')}</th><th className="px-4 py-3 text-right font-black">{t('invQuantityUsed')}</th></tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--c-border-soft)]">
                          {dashboard.topIngredients.map((row, idx) => (
                            <tr key={row.itemId}><td className="px-4 py-2.5 font-bold text-[var(--c-muted)]">{idx + 1}</td><td className="px-4 py-2.5 font-bold text-[var(--c-text)]">{row.name} <span className="text-xs font-medium text-[var(--c-muted)]">({row.unit})</span></td><td className="px-4 py-2.5 text-right font-black text-[var(--c-text)]">{row.quantityUsed}</td></tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                {/* Food Cost Analytics (H6.1) */}
                <div className="pt-2">
                  <h3 className="text-xs font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invFoodCostIntel')}</h3>
                </div>
                {loadingFoodCost ? (
                  <div className="grid gap-4">
                    <div className="h-24 animate-pulse rounded-2xl bg-[var(--c-card)] border border-[var(--c-border-soft)]" />
                    <div className="h-48 animate-pulse rounded-2xl bg-[var(--c-card)] border border-[var(--c-border-soft)]" />
                  </div>
                ) : foodCostError ? (
                  <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3">
                    <span>{foodCostError}</span>
                    <button type="button" onClick={fetchFoodCost} className="shrink-0 rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626]">{t('uiRetry')}</button>
                  </div>
                ) : !foodCostData ? (
                  <div className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] p-8 text-center">
                    <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoFoodCostData')}</p>
                  </div>
                ) : (
                  <>
                    <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] p-4">
                      <h3 className="text-xs font-black uppercase tracking-widest text-[var(--c-muted)]">{t('invFoodCostSummary')}</h3>
                      <p className="mt-2 text-2xl font-black text-[var(--c-text)]">{fmtCost(foodCostData.summary?.foodCost)}</p>
                    </section>
                    <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
                      <div className="px-4 sm:px-5 py-4 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50">
                        <h3 className="text-sm font-black text-[var(--c-text)]">{t('invDailyTrend')}</h3>
                      </div>
                      {(!foodCostData.trend || foodCostData.trend.length === 0) ? (
                        <div className="px-4 sm:px-5 py-8 text-center">
                          <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoTrendData')}</p>
                          <p className="text-xs font-medium text-[var(--c-muted)]">{t('invSaleDeductionHere')}</p>
                        </div>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead className="bg-[var(--c-bg)] text-left text-xs uppercase tracking-wide text-[var(--c-muted)]">
                              <tr><th className="px-4 py-3 font-black">{t('invDate')}</th><th className="px-4 py-3 text-right font-black">{t('invFoodCost')}</th></tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--c-border-soft)]">
                              {foodCostData.trend.map((row) => (
                                <tr key={row.date}><td className="px-4 py-2.5 font-bold text-[var(--c-text)]">{fmtTrendDate(row.date, lang)}</td><td className="px-4 py-2.5 text-right font-black text-[var(--c-text)]">{fmtCost(row.foodCost)}</td></tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </section>
                    <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
                      <div className="px-4 sm:px-5 py-4 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50">
                        <h3 className="text-sm font-black text-[var(--c-text)]">{t('invTopCostIngredients')}</h3>
                      </div>
                      {(!foodCostData.topIngredients || foodCostData.topIngredients.length === 0) ? (
                        <div className="px-4 sm:px-5 py-8 text-center">
                          <p className="text-sm font-bold text-[var(--c-muted)]">{t('invNoCostData')}</p>
                        </div>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead className="bg-[var(--c-bg)] text-left text-xs uppercase tracking-wide text-[var(--c-muted)]">
                              <tr><th className="px-4 py-3 font-black">#</th><th className="px-4 py-3 font-black">{t('invIngredient')}</th><th className="px-4 py-3 text-right font-black">{t('invQuantity')}</th><th className="px-4 py-3 text-right font-black">{t('invCost')}</th></tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--c-border-soft)]">
                              {foodCostData.topIngredients.map((row, idx) => (
                                <tr key={row.itemId}><td className="px-4 py-2.5 font-bold text-[var(--c-muted)]">{idx + 1}</td><td className="px-4 py-2.5 font-bold text-[var(--c-text)]">{row.name} <span className="text-xs font-medium text-[var(--c-muted)]">({row.unit})</span></td><td className="px-4 py-2.5 text-right font-medium text-[var(--c-text)]">{row.quantity}</td><td className="px-4 py-2.5 text-right font-black text-[var(--c-text)]">{fmtCost(row.cost)}</td></tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </section>
                  </>
                )}
              </>
            )}
          </div>
        ) : null}
      </main>

    </div>
  );
}
