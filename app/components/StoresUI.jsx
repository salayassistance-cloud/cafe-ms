'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { safeFetchJson } from '@/lib/clientFetch';
import { useLanguage } from '@/app/components/LanguageProvider';
import ManagerTopControls from '@/app/components/ManagerTopControls';
import {
  IconAlertTriangleFilled,
  IconArrowsLeftRight,
  IconTrash,
  IconAdjustments,
  IconSearch,
  IconRefresh,
  IconPlus,
  IconHistory,
  IconBoxSeam,
} from '@tabler/icons-react';
import {
  formatEthiopianDateTime,
} from '@/lib/ethiopianCalendar';
import {
  STOCK_GROUP_LABELS,
  stockGroupLabel,
} from '@/lib/inventoryCategories';
import {
  INVENTORY_STORE,
  INVENTORY_STORE_VALUES,
  INVENTORY_STORE_LABELS,
  inventoryStoreLabel,
} from '@/lib/inventoryStores';
import {
  isStoreEnabledItem,
  getStoreBalanceForItem,
  computeStoreSummaries,
  filterStoreCatalogItems,
  formatStoreOperationOptionLabel,
  validateTransferSelection,
  getDefaultReceiveStoreId,
  buildStoreItemsQuery,
  buildStoreMovementsQuery,
  isSharedAccessItem,
  unwrapApiEnvelope,
} from '@/lib/inventoryStoresUi';
import {
  safeManagerText,
  formatManagerCategory,
  formatManagerStationLabel,
  formatManagerAuditAction,
  formatMovementItemDisplay,
  formatAuditActorDisplay,
} from '@/lib/managerUiSanitize';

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

function numOrZero(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function fmtCost(n) {
  if (n == null || !Number.isFinite(Number(n))) return 'ETB 0.00';
  return `ETB ${Number(n).toFixed(2)}`;
}

export default function StoresUI() {
  const { t, lang } = useLanguage();

  // Active Store Selection: MAIN | KITCHEN | BARISTA | JEBENA
  const [selectedStore, setSelectedStore] = useState(INVENTORY_STORE.MAIN);
  const [subView, setSubView] = useState('balances'); // 'balances' | 'movements'

  // Data
  const [items, setItems] = useState([]);
  const [loadingItems, setLoadingItems] = useState(true);
  const [itemsError, setItemsError] = useState('');

  const [movements, setMovements] = useState([]);
  const [loadingMovements, setLoadingMovements] = useState(false);
  const [movementsError, setMovementsError] = useState('');

  const [suppliers, setSuppliers] = useState([]);
  const [suppliersError, setSuppliersError] = useState('');

  const storeLabel = useCallback((key) => {
    if (!key) return '—';
    return t(`storeName_${key}`) || inventoryStoreLabel(key) || key;
  }, [t]);

  const groupLabel = useCallback((g) => {
    if (!g) return t('storeUnassigned') || 'Unassigned';
    return t(`storeGroup_${g}`) || stockGroupLabel(g) || g;
  }, [t]);

  // Search, Pagination & Filter within store
  const [searchQuery, setSearchQuery] = useState('');
  const [storeViewMode, setStoreViewMode] = useState('ALL'); // 'ALL' | 'ENABLED' | 'LEGACY'
  const [statusFilter, setStatusFilter] = useState('ALL'); // 'ALL' | 'IN_STOCK' | 'HELD' | 'LOW'
  const [page, setPage] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [hasMore, setHasMore] = useState(false);

  // Explicit Store Enablement state
  const [enablingItemId, setEnablingItemId] = useState(null);
  const [enableError, setEnableError] = useState('');

  // Item History (Movements + Audits) modal state
  const [historyItem, setHistoryItem] = useState(null);
  const [historyMovements, setHistoryMovements] = useState([]);
  const [historyAudits, setHistoryAudits] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [movementItemFilter, setMovementItemFilter] = useState('');

  // Global feedback banner
  const [successMsg, setSuccessMsg] = useState('');

  // Store Operations Modal
  const [showOpModal, setShowOpModal] = useState(false);
  const [opTab, setOpTab] = useState('receive'); // 'receive' | 'transfer' | 'waste' | 'adjust'
  const [opItem, setOpItem] = useState('');
  const [opBusy, setOpBusy] = useState(false);
  const [opError, setOpError] = useState('');
  const [opIdempotencyKey, setOpIdempotencyKey] = useState('');

  // Forms for Store Operations
  const [receiveForm, setReceiveForm] = useState({
    storeId: INVENTORY_STORE.MAIN,
    quantity: '',
    unitCost: '',
    unit: '',
    supplier: '',
    notes: '',
  });

  const [transferForm, setTransferForm] = useState({
    fromStore: INVENTORY_STORE.MAIN,
    toStore: INVENTORY_STORE.BARISTA,
    quantity: '',
    unit: '',
    notes: '',
  });

  const [wasteForm, setWasteForm] = useState({
    storeId: INVENTORY_STORE.MAIN,
    quantity: '',
    unit: '',
    notes: '',
  });

  const [adjustForm, setAdjustForm] = useState({
    storeId: INVENTORY_STORE.MAIN,
    adjustType: 'decrease', // 'increase' | 'decrease'
    deltaQty: '',
    unit: '',
    reason: '',
  });

  // Fetch Items & Suppliers (paginated + server-side search/storeMode)
  const fetchItems = useCallback(async (targetPage = page, targetSearch = searchQuery, targetMode = storeViewMode) => {
    setLoadingItems(true);
    setItemsError('');
    try {
      const url = buildStoreItemsQuery({
        page: targetPage,
        limit: 100,
        searchQuery: targetSearch,
        storeMode: targetMode,
      });
      const raw = await safeFetchJson(url, { cache: 'no-store' });
      const payload = unwrapApiEnvelope(raw);
      const list = Array.isArray(payload?.items) ? payload.items : [];
      setItems(list);
      setTotalCount(Number(payload?.totalCount ?? list.length));
      setTotalPages(Math.max(1, Number(payload?.totalPages || 1)));
      setHasMore(Boolean(payload?.hasMore));
    } catch (err) {
      setItemsError(err?.message || t('storeErrLoadItems'));
    } finally {
      setLoadingItems(false);
    }
  }, [page, searchQuery, storeViewMode, t]);

  const fetchSuppliers = useCallback(async () => {
    setSuppliersError('');
    try {
      const raw = await safeFetchJson('/api/inventory/suppliers', { cache: 'no-store' });
      const payload = unwrapApiEnvelope(raw);
      setSuppliers(Array.isArray(payload?.suppliers) ? payload.suppliers : []);
    } catch (err) {
      setSuppliersError(err?.message || t('storeErrLoadSuppliers'));
    }
  }, [t]);

  // Fetch Movements for Selected Store (server-side storeId + optional itemId filter)
  const fetchMovements = useCallback(async (storeKey, itemIdFilter = movementItemFilter) => {
    setLoadingMovements(true);
    setMovementsError('');
    try {
      const targetStore = storeKey || selectedStore;
      const url = buildStoreMovementsQuery({
        storeId: targetStore,
        itemId: itemIdFilter || null,
        limit: 100,
      });
      const raw = await safeFetchJson(url, { cache: 'no-store' });
      const payload = unwrapApiEnvelope(raw);
      setMovements(Array.isArray(payload?.movements) ? payload.movements : []);
    } catch (err) {
      setMovementsError(err?.message || t('storeErrLoadMovements'));
    } finally {
      setLoadingMovements(false);
    }
  }, [selectedStore, movementItemFilter, t]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fetchItems(page, searchQuery, storeViewMode);
    });
    return () => {
      cancelled = true;
    };
  }, [fetchItems, page, searchQuery, storeViewMode]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fetchSuppliers();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchSuppliers]);

  useEffect(() => {
    if (subView !== 'movements') return undefined;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fetchMovements(selectedStore, movementItemFilter);
    });
    return () => {
      cancelled = true;
    };
  }, [subView, selectedStore, movementItemFilter, fetchMovements]);

  // Explicit Manager action to enable stores on a legacy (stores: null) item
  const handleEnableStores = async (item) => {
    const itemId = String(item?._id || item?.id || '');
    if (!itemId || enablingItemId) return;
    setEnablingItemId(itemId);
    setEnableError('');
    try {
      const raw = await safeFetchJson(`/api/inventory/items/${itemId}/enable-stores`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': generateIdempotencyKey(),
        },
        body: JSON.stringify({}),
      });
      const payload = unwrapApiEnvelope(raw);
      if (!payload?.item) {
        throw new Error(raw?.error || t('storeErrEnableStores'));
      }
      setSuccessMsg(`${t('storeEnableSuccess')}: ${item.name}`);
      setTimeout(() => setSuccessMsg(''), 4000);
      await fetchItems(page, searchQuery, storeViewMode);
    } catch (err) {
      setEnableError(err?.message || t('storeErrEnableStores'));
    } finally {
      setEnablingItemId(null);
    }
  };

  // Open Item History (Movements + Audits) modal
  const openItemHistory = async (item) => {
    const itemId = String(item?._id || item?.id || '');
    if (!itemId) return;
    setHistoryItem(item);
    setHistoryError('');
    setLoadingHistory(true);
    try {
      const movUrl = buildStoreMovementsQuery({ storeId: selectedStore, itemId, limit: 50 });
      const audUrl = `/api/inventory/audits?itemId=${encodeURIComponent(itemId)}&limit=50`;
      const [movRaw, audRaw] = await Promise.all([
        safeFetchJson(movUrl, { cache: 'no-store' }),
        safeFetchJson(audUrl, { cache: 'no-store' }),
      ]);
      const movPayload = unwrapApiEnvelope(movRaw);
      const audPayload = unwrapApiEnvelope(audRaw);
      setHistoryMovements(Array.isArray(movPayload?.movements) ? movPayload.movements : []);
      setHistoryAudits(Array.isArray(audPayload?.audits) ? audPayload.audits : []);
    } catch (err) {
      setHistoryError(err?.message || t('storeErrLoadHistory'));
    } finally {
      setLoadingHistory(false);
    }
  };

  // Summaries per store + legacy count (derived from canonical items)
  const { byStore: storeSummaries, legacyCount } = useMemo(() => {
    return computeStoreSummaries(items);
  }, [items]);

  // Filter canonical catalog items for the active store view
  const storeItems = useMemo(() => {
    return filterStoreCatalogItems(items, {
      selectedStore,
      storeViewMode,
      searchQuery,
      statusFilter,
    });
  }, [items, selectedStore, storeViewMode, searchQuery, statusFilter]);

  // Open Operations Modal
  const openOpModal = (tab = 'receive', item = null) => {
    setOpTab(tab);
    setOpError('');
    setOpIdempotencyKey(generateIdempotencyKey());

    const initialItemId = item ? String(item._id || item.id) : (items[0] ? String(items[0]._id || items[0].id) : '');
    setOpItem(initialItemId);

    const it = items.find((x) => String(x._id || x.id) === initialItemId);
    const unit = it?.unit || '';

    // Receive always defaults to MAIN (receiving hub) regardless of selectedStore
    setReceiveForm({
      storeId: getDefaultReceiveStoreId(),
      quantity: '',
      unitCost: it?.cost != null ? String(it.cost) : '',
      unit,
      supplier: it?.supplier ? String(it.supplier) : '',
      notes: '',
    });

    const otherStore = selectedStore === INVENTORY_STORE.MAIN ? INVENTORY_STORE.BARISTA : INVENTORY_STORE.MAIN;
    setTransferForm({
      fromStore: selectedStore,
      toStore: otherStore,
      quantity: '',
      unit,
      notes: '',
    });

    setWasteForm({
      storeId: selectedStore,
      quantity: '',
      unit,
      notes: '',
    });

    setAdjustForm({
      storeId: selectedStore,
      adjustType: 'decrease',
      deltaQty: '',
      unit,
      reason: '',
    });

    setShowOpModal(true);
  };

  const closeOpModal = () => {
    setShowOpModal(false);
    setOpError('');
    setOpBusy(false);
  };

  // Operation Submissions
  const handleReceiveSubmit = async (e) => {
    e.preventDefault();
    setOpError('');
    if (!opItem) return setOpError(t('storeErrSelectItem'));
    const qty = Number(receiveForm.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return setOpError(t('storeErrQtyGtZero'));
    const uc = Number(receiveForm.unitCost);
    if (!Number.isFinite(uc) || uc < 0) return setOpError(t('storeErrUnitCostMinZero'));

    setOpBusy(true);
    try {
      const payload = {
        itemId: opItem,
        storeId: receiveForm.storeId || selectedStore,
        quantity: qty,
        unitCost: Math.round(uc * 100) / 100,
        unit: receiveForm.unit || undefined,
        supplier: receiveForm.supplier || undefined,
        notes: receiveForm.notes ? receiveForm.notes.trim() : undefined,
      };

      const res = await safeFetchJson('/api/inventory/receive', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': opIdempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      unwrapApiEnvelope(res);

      setSuccessMsg(`${t('storeMsgReceived')}: ${qty} ${receiveForm.unit || ''} → ${storeLabel(receiveForm.storeId)}`);
      setTimeout(() => setSuccessMsg(''), 4000);
      closeOpModal();
      await fetchItems(page, searchQuery, storeViewMode);
      if (subView === 'movements') await fetchMovements(selectedStore, movementItemFilter);
    } catch (err) {
      setOpError(err?.message || t('storeErrReceiveFailed'));
    } finally {
      setOpBusy(false);
    }
  };

  const handleTransferSubmit = async (e) => {
    e.preventDefault();
    setOpError('');
    const targetItem = items.find((x) => String(x._id || x.id) === String(opItem)) || null;
    const transferCheck = validateTransferSelection(targetItem, {
      legacyErrorMessage: t('storeTransferLegacyBlocked'),
      missingItemMessage: t('storeErrSelectItem'),
    });
    if (!transferCheck.ok) return setOpError(transferCheck.error);
    const qty = Number(transferForm.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return setOpError(t('storeErrQtyGtZero'));
    if (transferForm.fromStore === transferForm.toStore) return setOpError(t('storeErrSameStore'));

    setOpBusy(true);
    try {
      const payload = {
        itemId: opItem,
        fromStore: transferForm.fromStore,
        toStore: transferForm.toStore,
        quantity: qty,
        unit: transferForm.unit || undefined,
        notes: transferForm.notes ? transferForm.notes.trim() : undefined,
      };

      const res = await safeFetchJson('/api/inventory/transfer', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': opIdempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      unwrapApiEnvelope(res);

      setSuccessMsg(`${t('storeMsgTransferred')}: ${qty} ${transferForm.unit || ''} (${storeLabel(transferForm.fromStore)} → ${storeLabel(transferForm.toStore)})`);
      setTimeout(() => setSuccessMsg(''), 4000);
      closeOpModal();
      await fetchItems(page, searchQuery, storeViewMode);
      if (subView === 'movements') await fetchMovements(selectedStore, movementItemFilter);
    } catch (err) {
      setOpError(err?.message || t('storeErrTransferFailed'));
    } finally {
      setOpBusy(false);
    }
  };

  const handleWasteSubmit = async (e) => {
    e.preventDefault();
    setOpError('');
    if (!opItem) return setOpError(t('storeErrSelectItem'));
    const qty = Number(wasteForm.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return setOpError(t('storeErrQtyGtZero'));

    setOpBusy(true);
    try {
      const payload = {
        itemId: opItem,
        storeId: wasteForm.storeId || selectedStore,
        quantity: qty,
        unit: wasteForm.unit || undefined,
        notes: wasteForm.notes ? wasteForm.notes.trim() : undefined,
      };

      const res = await safeFetchJson('/api/inventory/waste', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': opIdempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      unwrapApiEnvelope(res);

      setSuccessMsg(`${t('storeMsgWasted')}: ${qty} ${wasteForm.unit || ''} (${storeLabel(wasteForm.storeId)})`);
      setTimeout(() => setSuccessMsg(''), 4000);
      closeOpModal();
      await fetchItems(page, searchQuery, storeViewMode);
      if (subView === 'movements') await fetchMovements(selectedStore, movementItemFilter);
    } catch (err) {
      setOpError(err?.message || t('storeErrWasteFailed'));
    } finally {
      setOpBusy(false);
    }
  };

  const handleAdjustSubmit = async (e) => {
    e.preventDefault();
    setOpError('');
    if (!opItem) return setOpError(t('storeErrSelectItem'));
    const rawDelta = Number(adjustForm.deltaQty);
    if (!Number.isFinite(rawDelta) || rawDelta <= 0) return setOpError(t('storeErrQtyGtZero'));
    if (!adjustForm.reason || adjustForm.reason.trim().length < 5) {
      return setOpError(t('storeErrAdjustReason'));
    }

    const delta = adjustForm.adjustType === 'decrease' ? -Math.abs(rawDelta) : Math.abs(rawDelta);

    setOpBusy(true);
    try {
      const payload = {
        itemId: opItem,
        storeId: adjustForm.storeId || selectedStore,
        delta,
        unit: adjustForm.unit || undefined,
        reason: adjustForm.reason.trim(),
      };

      const res = await safeFetchJson('/api/inventory/adjustment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': opIdempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      unwrapApiEnvelope(res);

      setSuccessMsg(`${t('storeMsgAdjusted')}: ${storeLabel(adjustForm.storeId)} (${delta > 0 ? `+${delta}` : delta} ${adjustForm.unit || ''})`);
      setTimeout(() => setSuccessMsg(''), 4000);
      closeOpModal();
      await fetchItems(page, searchQuery, storeViewMode);
      if (subView === 'movements') await fetchMovements(selectedStore, movementItemFilter);
    } catch (err) {
      setOpError(err?.message || t('storeErrAdjustFailed'));
    } finally {
      setOpBusy(false);
    }
  };

  const selectedItemForOp = items.find((x) => String(x._id || x.id) === String(opItem)) || null;

  return (
    <div className="min-h-screen bg-[var(--c-bg)] text-[var(--c-text)]">
      {/* Top Header */}
      <div className="mx-auto max-w-[1600px] px-4 pt-4 sm:px-6 sm:pt-6">
        <header className="relative rounded-2xl bg-white dark:bg-[#1C1D24] px-4 py-3 border border-[#E5E9EF]/60 dark:border-[#2A2B36] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.05),0_8px_10px_-6px_rgba(0,0,0,0.01)] dark:shadow-[0_12px_30px_rgba(0,0,0,0.45)] transition-all duration-150 ease-out active:shadow-inner sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-lg font-black tracking-tight text-[var(--c-text)]">
              {t('storePageTitle')}
            </h1>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => openOpModal('receive')}
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[var(--c-accent)] px-3.5 text-xs font-black uppercase tracking-wide text-white dark:text-white shadow-sm hover:opacity-90 transition-opacity"
              >
                <IconArrowsLeftRight size={15} />
                {t('storeOperationsBtn')}
              </button>
              <ManagerTopControls />
            </div>
          </div>
        </header>
      </div>

      <main className="mx-auto max-w-[1600px] px-4 sm:px-6 py-6 space-y-6">
        {/* Success Banner */}
        {successMsg && (
          <div role="status" className="rounded-xl border border-[#BBF7D0] bg-[#F0FDF4] px-4 py-3 text-xs font-bold text-[#15803D] shadow-sm">
            {successMsg}
          </div>
        )}

        {/* Items Error Banner */}
        {itemsError && (
          <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3 shadow-sm">
            <span>{itemsError}</span>
            <button type="button" onClick={() => fetchItems(page, searchQuery, storeViewMode)} className="rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626] hover:bg-[#FFF7ED]">
              {t('storeRetry')}
            </button>
          </div>
        )}

        {/* Enable Stores Error Banner */}
        {enableError && (
          <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-xs font-semibold text-[#DC2626] flex items-center justify-between gap-3 shadow-sm">
            <span>{enableError}</span>
            <button type="button" onClick={() => setEnableError('')} className="rounded-lg bg-white border border-[#FECACA] px-2.5 py-1 text-xs font-bold text-[#DC2626]">
              {t('storeDismiss')}
            </button>
          </div>
        )}

        {/* Physical Store Navigation Cards */}
        <section aria-label={t('storePageTitle')} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {INVENTORY_STORE_VALUES.map((sKey) => {
            const summary = storeSummaries[sKey];
            const isSelected = selectedStore === sKey;
            return (
              <button
                key={sKey}
                type="button"
                onClick={() => setSelectedStore(sKey)}
                className={`text-left rounded-2xl border p-4 transition-all shadow-[var(--shadow-card)] relative focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]/30 ${
                  isSelected
                    ? 'border-[var(--c-accent)] bg-[var(--c-card)]'
                    : 'border-[var(--c-border-soft)] bg-[var(--c-card)] hover:bg-[var(--c-bg)]/30'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className={`text-xs font-black uppercase tracking-wider ${isSelected ? 'text-[var(--c-accent-dark)] dark:text-[var(--c-accent)]' : 'text-[var(--c-text)]'}`}>
                    {storeLabel(sKey)}
                  </span>
                  {summary?.hasIntegrityWarning && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-600 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded px-1.5 py-0.5">
                      <IconAlertTriangleFilled size={12} /> {t('storeHoldsWarning')}
                    </span>
                  )}
                </div>
                <div className="flex items-baseline justify-between text-xs text-[var(--c-muted)]">
                  <span>{t('storeStockedCount')} / {t('storeEnabledCatalogCount')}:</span>
                  <strong className="text-sm font-black text-[var(--c-text)]">
                    {summary?.stockedCount || 0} <span className="text-xs font-semibold text-[var(--c-muted)]">/ {summary?.catalogCount || 0}</span>
                  </strong>
                </div>
                {/* Unit breakdown summary */}
                <div className="mt-2.5 pt-2 border-t border-[var(--c-border-soft)] text-[11px] space-y-1">
                  {!summary || Object.keys(summary.byUnit).length === 0 ? (
                    <span className="text-[var(--c-muted)] italic">{t('storeNoPhysicalStock')}</span>
                  ) : (
                    Object.entries(summary.byUnit).slice(0, 2).map(([unit, uBal]) => (
                      <div key={unit} className="flex justify-between text-[11px] text-[var(--c-muted)]">
                        <span>{unit}:</span>
                        <span>
                          <strong className="text-[var(--c-text)]">{uBal.onHand}</strong> {t('storeOnHandShort')}
                          {uBal.reserved > 0 && <span className="ml-1 text-amber-600 font-bold">({uBal.reserved} {t('storeHeldShort')})</span>}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </button>
            );
          })}
        </section>

        {/* Selected Store Workspace Card */}
        <section className="border border-[var(--c-border-soft)] shadow-[var(--shadow-card)] rounded-2xl bg-[var(--c-card)] overflow-hidden">
          {/* Workspace Header & Sub-Navigation */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/50 px-4 sm:px-6 py-3.5">
            <div className="flex items-center gap-3">
              <h2 className="text-sm font-black text-[var(--c-text)] flex items-center gap-2">
                <span className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--c-accent)]" />
                {storeLabel(selectedStore)} — {t('storeWorkspaceTitle')}
              </h2>
              {/* Sub-view switcher: Balances vs Movements */}
              <div className="inline-flex rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] p-0.5 text-xs font-bold shadow-sm">
                <button
                  type="button"
                  onClick={() => setSubView('balances')}
                  className={`rounded-lg px-3 py-1 transition-all ${
                    subView === 'balances'
                      ? 'bg-[var(--c-accent)] text-white dark:text-white shadow-sm'
                      : 'text-[var(--c-muted)] hover:text-[var(--c-text)]'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <IconBoxSeam size={14} />
                    {t('storeTabBalances')}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setSubView('movements')}
                  className={`rounded-lg px-3 py-1 transition-all ${
                    subView === 'movements'
                      ? 'bg-[var(--c-accent)] text-white dark:text-white shadow-sm'
                      : 'text-[var(--c-muted)] hover:text-[var(--c-text)]'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <IconHistory size={14} />
                    {t('storeTabMovements')}
                  </span>
                </button>
              </div>
            </div>

            {/* Scoped Actions */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => openOpModal('receive')}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-text)] shadow-sm hover:border-[var(--c-border-strong)]"
              >
                <IconPlus size={13} /> {t('storeActionReceive')}
              </button>
              <button
                type="button"
                onClick={() => openOpModal('transfer')}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-text)] shadow-sm hover:border-[var(--c-border-strong)]"
              >
                <IconArrowsLeftRight size={13} /> {t('storeActionTransfer')}
              </button>
              <button
                type="button"
                onClick={() => openOpModal('waste')}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-text)] shadow-sm hover:border-[var(--c-border-strong)]"
              >
                <IconTrash size={13} /> {t('storeActionWaste')}
              </button>
              <button
                type="button"
                onClick={() => openOpModal('adjust')}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[var(--c-text)] shadow-sm hover:border-[var(--c-border-strong)]"
              >
                <IconAdjustments size={13} /> {t('storeActionAdjust')}
              </button>
              <button
                type="button"
                onClick={() => {
                  fetchItems(page, searchQuery, storeViewMode);
                  if (subView === 'movements') fetchMovements(selectedStore, movementItemFilter);
                }}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] text-[var(--c-muted)] shadow-sm hover:text-[var(--c-text)]"
                title={t('storeRefresh')}
              >
                <IconRefresh size={14} />
              </button>
            </div>
          </div>

          {/* SUB-VIEW 1: STOCK BALANCES IN SELECTED STORE */}
          {subView === 'balances' && (
            <div>
              {/* Search & Filter Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-[var(--c-border-soft)] bg-[var(--c-card)]">
                <div className="relative flex-1 min-w-[200px] max-w-md">
                  <IconSearch size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--c-muted)]" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setPage(1);
                    }}
                    placeholder={t('storeSearchPlaceholder')}
                    className="h-8.5 w-full rounded-xl border border-[var(--c-border-soft)] bg-[var(--c-bg)] pl-9 pr-3 text-xs font-medium text-[var(--c-text)] placeholder:text-[var(--c-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { key: 'ALL', label: t('storeAllCatalog') },
                    { key: 'ENABLED', label: t('storeEnabledOnly') },
                    { key: 'LEGACY', label: `${t('storeNotEnabledOnly')}${legacyCount > 0 ? ` (${legacyCount})` : ''}` },
                  ].map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => {
                        setStoreViewMode(m.key);
                        setPage(1);
                        if (m.key === 'LEGACY') setStatusFilter('ALL');
                      }}
                      className={`rounded-full px-2.5 py-1 text-[11px] font-bold border transition-colors ${
                        storeViewMode === m.key
                          ? 'bg-[#17212B] text-white dark:bg-white dark:text-[#1E293B] border-transparent'
                          : 'bg-[var(--c-bg)] text-[var(--c-muted)] border-[var(--c-border-soft)]'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                  <span className="mx-1 h-4 w-px bg-[var(--c-border-soft)]" />
                  {[
                    { key: 'ALL', label: t('storeFilterAll') },
                    { key: 'IN_STOCK', label: t('storeFilterInStock') },
                    { key: 'HELD', label: t('storeFilterHeld') },
                    { key: 'LOW', label: t('storeFilterLow') },
                  ].map((f) => (
                    <button
                      key={f.key}
                      type="button"
                      onClick={() => setStatusFilter(f.key)}
                      className={`rounded-full px-2.5 py-1 text-[11px] font-bold border transition-colors ${
                        statusFilter === f.key
                          ? 'bg-[var(--c-accent)] text-white dark:text-white border-transparent'
                          : 'bg-[var(--c-bg)] text-[var(--c-muted)] border-[var(--c-border-soft)]'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Balances Table */}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/40 text-[11px] font-black uppercase tracking-wider text-[var(--c-muted)]">
                      <th className="px-4 sm:px-6 py-3">{t('storeColItemName')}</th>
                      <th className="px-4 py-3">{t('storeColArea')}</th>
                      <th className="px-4 py-3">{t('storeColUnit')}</th>
                      <th className="px-4 py-3 text-right">{t('storeColOnHand')}</th>
                      <th className="px-4 py-3 text-right">{t('storeColReserved')}</th>
                      <th className="px-4 py-3 text-right">{t('storeColAvailable')}</th>
                      <th className="px-4 sm:px-6 py-3 text-right">{t('storeColActions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--c-border-soft)]">
                    {loadingItems ? (
                      <tr>
                        <td colSpan={7} className="px-6 py-12 text-center text-xs text-[var(--c-muted)]">
                          {t('storeLoadingItems')}
                        </td>
                      </tr>
                    ) : storeItems.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-6 py-12 text-center text-xs text-[var(--c-muted)]">
                          {t('storeEmptyItems')}
                        </td>
                      </tr>
                    ) : (
                      storeItems.map((it) => {
                        const enabled = isStoreEnabledItem(it);
                        const bal = enabled ? getStoreBalanceForItem(it, selectedStore) : null;
                        const onHand = bal ? bal.onHand : 0;
                        const reserved = bal ? bal.reserved : 0;
                        const available = bal ? bal.available : 0;
                        const isHoldWarning = enabled && reserved > onHand;
                        const itemIdStr = String(it._id || it.id);
                        const isEnabling = enablingItemId === itemIdStr;

                        return (
                          <tr key={itemIdStr} className="hover:bg-[var(--c-bg)]/30 transition-colors">
                            <td className="px-4 sm:px-6 py-3.5 font-bold text-[var(--c-text)]">
                              <div>{safeManagerText(it.name, t('invUnavailable') || 'Unavailable', [itemIdStr])}</div>
                              <span className="text-[10px] text-[var(--c-muted)]">{formatManagerCategory(it.category, '—', [itemIdStr])}</span>
                            </td>
                            <td className="px-4 py-3.5">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="inline-flex rounded-full bg-[var(--c-bg)] border border-[var(--c-border-soft)] px-2 py-0.5 text-[10px] font-bold text-[var(--c-muted)]">
                                  {groupLabel(it.stockGroup)}
                                </span>
                                {isSharedAccessItem(it) && (
                                  <span className="inline-flex rounded-full bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 px-2 py-0.5 text-[10px] font-black uppercase text-indigo-700 dark:text-indigo-300">
                                    {t('invStockAccessSharedBadge')}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3.5 font-semibold text-[var(--c-muted)]">
                              {it.unit}
                            </td>
                            {enabled ? (
                              <>
                                <td className="px-4 py-3.5 text-right font-black text-[var(--c-text)]">
                                  {onHand}
                                </td>
                                <td className="px-4 py-3.5 text-right font-semibold">
                                  {reserved > 0 ? (
                                    <span className={`inline-flex items-center gap-1 font-bold ${isHoldWarning ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400'}`}>
                                      {isHoldWarning && <IconAlertTriangleFilled size={12} />}
                                      {reserved}
                                    </span>
                                  ) : (
                                    <span className="text-[var(--c-muted)]">0</span>
                                  )}
                                </td>
                                <td className="px-4 py-3.5 text-right font-black text-[var(--c-text)]">
                                  <span className={available <= 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}>
                                    {available}
                                  </span>
                                </td>
                              </>
                            ) : (
                              <td colSpan={3} className="px-4 py-3.5 text-center">
                                <span className="inline-flex items-center rounded-full bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 px-2.5 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                                  {t('storeNotEnabledBadge')}
                                </span>
                              </td>
                            )}
                            <td className="px-4 sm:px-6 py-3.5 text-right whitespace-nowrap">
                              <div className="flex items-center justify-end gap-1.5">
                                {enabled ? (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => openOpModal('transfer', it)}
                                      className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2 py-1 text-[11px] font-bold text-[var(--c-text)] hover:border-[var(--c-border-strong)]"
                                    >
                                      {t('storeActionTransfer')}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => openOpModal('waste', it)}
                                      className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2 py-1 text-[11px] font-bold text-[var(--c-muted)] hover:text-rose-600"
                                    >
                                      {t('storeActionWaste')}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => openOpModal('adjust', it)}
                                      className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2 py-1 text-[11px] font-bold text-[var(--c-muted)] hover:text-[var(--c-text)]"
                                    >
                                      {t('storeActionAdjust')}
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isEnabling || Boolean(enablingItemId)}
                                    onClick={() => handleEnableStores(it)}
                                    className="rounded-lg bg-[var(--c-accent)] px-2.5 py-1 text-[11px] font-black text-white dark:text-white disabled:opacity-50"
                                  >
                                    {isEnabling ? t('storeEnabling') : t('storeEnableAction')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openItemHistory(it)}
                                  className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-2 py-1 text-[11px] font-bold text-[var(--c-muted)] hover:text-[var(--c-text)]"
                                >
                                  {t('storeItemHistory')}
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
              {/* Pagination Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--c-border-soft)] px-4 sm:px-6 py-3 text-xs text-[var(--c-muted)]">
                <span>
                  {t('storePageLabel')} <strong className="text-[var(--c-text)]">{page}</strong> {t('storeOfLabel')} <strong className="text-[var(--c-text)]">{totalPages}</strong> ({totalCount} {t('storeItemsCountLabel')})
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={page <= 1 || loadingItems}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 py-1 font-bold text-[var(--c-text)] disabled:opacity-40"
                  >
                    {t('storePrevPage')}
                  </button>
                  <button
                    type="button"
                    disabled={!hasMore || loadingItems}
                    onClick={() => setPage((p) => p + 1)}
                    className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 py-1 font-bold text-[var(--c-text)] disabled:opacity-40"
                  >
                    {t('storeNextPage')}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* SUB-VIEW 2: MOVEMENT LEDGER FOR SELECTED STORE */}
          {subView === 'movements' && (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-[var(--c-border-soft)] bg-[var(--c-card)]">
                <label className="flex items-center gap-2 text-xs">
                  <span className="font-bold text-[var(--c-muted)]">{t('storeFilterByItem')}</span>
                  <select
                    value={movementItemFilter}
                    onChange={(e) => setMovementItemFilter(e.target.value)}
                    className="h-8 rounded-xl border border-[var(--c-border-soft)] bg-[var(--c-bg)] px-2.5 text-xs font-semibold text-[var(--c-text)]"
                  >
                    <option value="">{t('storeFilterAll')}</option>
                    {items.map((it) => (
                      <option key={it._id || it.id} value={it._id || it.id}>
                        {it.name} ({it.unit})
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {movementsError && (
                <div role="alert" className="m-4 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626]">
                  {movementsError}
                </div>
              )}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--c-border-soft)] bg-[var(--c-bg)]/40 text-[11px] font-black uppercase tracking-wider text-[var(--c-muted)]">
                      <th className="px-4 sm:px-6 py-3">{t('storeColDateTime')}</th>
                      <th className="px-4 py-3">{t('storeColItem')}</th>
                      <th className="px-4 py-3">{t('storeColType')}</th>
                      <th className="px-4 py-3">{t('storeColQty')}</th>
                      <th className="px-4 py-3">{t('storeColFromTo')}</th>
                      <th className="px-4 py-3">{t('storeColReason')}</th>
                      <th className="px-4 sm:px-6 py-3">{t('storeColNotes')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--c-border-soft)]">
                    {loadingMovements ? (
                      <tr>
                        <td colSpan={7} className="px-6 py-12 text-center text-xs text-[var(--c-muted)]">
                          {t('storeLoadingMovements')}
                        </td>
                      </tr>
                    ) : movements.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-6 py-12 text-center text-xs text-[var(--c-muted)]">
                          {t('storeEmptyMovements')}
                        </td>
                      </tr>
                    ) : (
                      movements.map((m) => {
                        const it = items.find((x) => String(x._id || x.id) === String(m.item)) || null;
                        const isTransfer = m.reason === 'Transfer' || m.fromStore || m.toStore;

                        return (
                          <tr key={m._id || m.id} className="hover:bg-[var(--c-bg)]/30 transition-colors">
                            <td className="px-4 sm:px-6 py-3 font-medium text-[var(--c-muted)] whitespace-nowrap">
                              {m.createdAt ? formatEthiopianDateTime(m.createdAt, lang) : '—'}
                            </td>
                            <td className="px-4 py-3 font-bold text-[var(--c-text)]">
                              {formatMovementItemDisplay(m, items, t('invUnavailable') || 'Unavailable')}
                            </td>
                            <td className="px-4 py-3">
                              <span
                                className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-black uppercase ${
                                  m.type === 'IN'
                                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                    : m.type === 'OUT'
                                    ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
                                    : 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
                                }`}
                              >
                                {m.type}
                              </span>
                            </td>
                            <td className="px-4 py-3 font-black text-[var(--c-text)] whitespace-nowrap">
                              {m.quantity} {m.unit || it?.unit || ''}
                            </td>
                            <td className="px-4 py-3 text-xs font-semibold">
                              {isTransfer ? (
                                <span className="inline-flex items-center gap-1 text-[var(--c-text)]">
                                  <span>{storeLabel(m.fromStore)}</span>
                                  <span className="text-[var(--c-muted)]">→</span>
                                  <span>{storeLabel(m.toStore)}</span>
                                </span>
                              ) : (
                                <span>{storeLabel(m.storeId)}</span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-xs text-[var(--c-muted)] font-medium">
                              <div>{m.reason || '—'}</div>
                              {m.consumingStation && (
                                <span className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400">
                                  {t('storeStationPrefix')} {formatManagerStationLabel(m.consumingStation, t)}
                                </span>
                              )}
                            </td>
                            <td className="px-4 sm:px-6 py-3 text-xs text-[var(--c-muted)] max-w-xs truncate">
                              {m.notes || '—'}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
              {/* Pagination Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--c-border-soft)] px-4 sm:px-6 py-3 text-xs text-[var(--c-muted)]">
                <span>
                  {t('storePageLabel')} <strong className="text-[var(--c-text)]">{page}</strong> {t('storeOfLabel')} <strong className="text-[var(--c-text)]">{totalPages}</strong> ({totalCount} {t('storeItemsCountLabel')})
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={page <= 1 || loadingItems}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 py-1 font-bold text-[var(--c-text)] disabled:opacity-40"
                  >
                    {t('storePrevPage')}
                  </button>
                  <button
                    type="button"
                    disabled={!hasMore || loadingItems}
                    onClick={() => setPage((p) => p + 1)}
                    className="rounded-lg border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 py-1 font-bold text-[var(--c-text)] disabled:opacity-40"
                  >
                    {t('storeNextPage')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      </main>

      {/* STORE OPERATIONS MODAL */}
      {showOpModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#17212B]/40 dark:bg-[#12131A]/70 px-4 py-6 backdrop-blur-md">
          <div className="w-full max-w-xl max-h-[92vh] overflow-y-auto rounded-2xl border border-[var(--c-border-soft)] bg-white dark:bg-[#1C1D24] p-6 shadow-2xl">
            {/* Header */}
            <div className="flex items-center justify-between gap-3 mb-4">
              <div className="flex items-center gap-2">
                <IconArrowsLeftRight size={20} className="text-[var(--c-accent)]" />
                <h3 className="text-sm font-black text-[var(--c-text)]">
                  {t('storeModalTitle')} — {storeLabel(selectedStore)}
                </h3>
              </div>
              <button
                type="button"
                onClick={closeOpModal}
                aria-label={t('storeDismiss')}
                className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--c-muted)] hover:text-[var(--c-text)] hover:bg-[var(--c-bg)]"
              >
                ✕
              </button>
            </div>

            {/* Operation Type Switcher */}
            <div className="flex border-b border-[var(--c-border-soft)] mb-4">
              {[
                { key: 'receive', label: t('storeActionReceive') },
                { key: 'transfer', label: t('storeActionTransfer') },
                { key: 'waste', label: t('storeActionWaste') },
                { key: 'adjust', label: t('storeActionAdjust') },
              ].map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => {
                    setOpTab(tab.key);
                    setOpError('');
                  }}
                  className={`flex-1 py-2 text-xs font-black uppercase tracking-wider border-b-2 transition-colors ${
                    opTab === tab.key
                      ? 'border-[var(--c-accent)] text-[var(--c-accent-dark)] dark:text-[var(--c-accent)]'
                      : 'border-transparent text-[var(--c-muted)] hover:text-[var(--c-text)]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Item Selector & Target Store Context */}
            <div className="space-y-3 mb-4">
              <label className="block">
                <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeSelectItemLabel')}</span>
                <select
                  value={opItem}
                  onChange={(e) => {
                    const id = e.target.value;
                    setOpItem(id);
                    const it = items.find((x) => String(x._id || x.id) === String(id));
                    if (it) {
                      setReceiveForm((prev) => ({ ...prev, unit: it.unit || '', unitCost: it.cost != null ? String(it.cost) : prev.unitCost }));
                      setTransferForm((prev) => ({ ...prev, unit: it.unit || '' }));
                      setWasteForm((prev) => ({ ...prev, unit: it.unit || '' }));
                      setAdjustForm((prev) => ({ ...prev, unit: it.unit || '' }));
                    }
                  }}
                  className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)] focus:outline-none focus:ring-2 focus:ring-[var(--c-accent)]/30"
                >
                  <option value="">{t('storeSelectItemPlaceholder')}</option>
                  {items.map((it) => (
                    <option key={it._id || it.id} value={it._id || it.id}>
                      {formatStoreOperationOptionLabel(it, selectedStore, {
                        sharedWord: t('invStockAccessSharedBadge'),
                        legacyWord: t('storeNotEnabledBadge'),
                        availableWord: t('storeAvailShort'),
                        unassignedWord: t('storeUnassigned'),
                        getGroupLabel: groupLabel,
                      })}
                    </option>
                  ))}
                </select>
              </label>

              {/* Current Balances Context Box */}
              {selectedItemForOp && (
                <div className="rounded-xl border border-[var(--c-border-soft)] bg-[var(--c-bg)] p-3 text-xs">
                  <span className="text-[10px] font-black uppercase tracking-wider text-[var(--c-muted)] block mb-1.5">
                    {t('storeCurrentBalancesFor')} {selectedItemForOp.name}:
                  </span>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {INVENTORY_STORE_VALUES.map((sKey) => {
                      const bal = selectedItemForOp.stores?.[sKey];
                      const onHand = bal ? numOrZero(bal.onHand) : 0;
                      const res = bal ? numOrZero(bal.reserved) : 0;
                      const isCurrent = sKey === selectedStore;
                      return (
                        <div
                          key={sKey}
                          className={`p-2 rounded-lg border ${
                            isCurrent
                              ? 'border-[var(--c-accent)] bg-[var(--c-card)] font-bold ring-1 ring-[var(--c-accent)]/30'
                              : 'border-[var(--c-border-soft)] bg-[var(--c-card)]'
                          }`}
                        >
                          <div className="text-[10px] text-[var(--c-muted)] uppercase">{storeLabel(sKey)}</div>
                          <div className="text-sm font-black text-[var(--c-text)]">{onHand}</div>
                          {res > 0 && <div className="text-[10px] text-amber-600 font-semibold">{res} {t('storeHeldShort')}</div>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Error in modal */}
            {opError && (
              <div role="alert" className="mb-4 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626]">
                {opError}
              </div>
            )}

            {/* TAB 1: RECEIVE FORM */}
            {opTab === 'receive' && (
              <form onSubmit={handleReceiveSubmit} className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">
                      {t('storeDestStoreLabel')} <span className="text-[10px] font-semibold text-emerald-600">({t('storeReceivingHubHint')})</span>
                    </span>
                    <select
                      value={receiveForm.storeId}
                      onChange={(e) => setReceiveForm({ ...receiveForm, storeId: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    >
                      {INVENTORY_STORE_VALUES.map((sKey) => (
                        <option key={sKey} value={sKey}>
                          {storeLabel(sKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeQtyLabel')}</span>
                    <input
                      type="number"
                      step="any"
                      min="0.001"
                      required
                      value={receiveForm.quantity}
                      onChange={(e) => setReceiveForm({ ...receiveForm, quantity: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                      placeholder="0.00"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeUnitCostLabel')}</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      required
                      value={receiveForm.unitCost}
                      onChange={(e) => setReceiveForm({ ...receiveForm, unitCost: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                      placeholder="0.00"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeSupplierLabel')}</span>
                    <select
                      value={receiveForm.supplier}
                      onChange={(e) => setReceiveForm({ ...receiveForm, supplier: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    >
                      <option value="">{t('storeOptional')}</option>
                      {suppliers.map((s) => (
                        <option key={s._id || s.id} value={s._id || s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                    {suppliersError && (
                      <span className="mt-1 block text-[10px] font-semibold text-[#DC2626]">{suppliersError}</span>
                    )}
                  </label>
                </div>
                <label className="block">
                  <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeNotesLabel')}</span>
                  <input
                    type="text"
                    value={receiveForm.notes}
                    onChange={(e) => setReceiveForm({ ...receiveForm, notes: e.target.value })}
                    className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    placeholder={t('storeNotesPlaceholder')}
                  />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={closeOpModal}
                    className="rounded-xl border border-[var(--c-border-soft)] px-4 py-2 text-xs font-bold text-[var(--c-muted)]"
                  >
                    {t('storeCancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={opBusy}
                    className="rounded-xl bg-[var(--c-accent)] px-4 py-2 text-xs font-black uppercase text-white dark:text-white disabled:opacity-50"
                  >
                    {opBusy ? t('storeProcessing') : t('storeConfirmReceive')}
                  </button>
                </div>
              </form>
            )}

            {/* TAB 2: TRANSFER FORM */}
            {opTab === 'transfer' && (
              <form onSubmit={handleTransferSubmit} className="space-y-3">
                {selectedItemForOp && !isStoreEnabledItem(selectedItemForOp) && (
                  <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs font-semibold text-amber-800 dark:text-amber-200">
                    {t('storeTransferLegacyBlocked')}
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeFromStoreLabel')}</span>
                    <select
                      value={transferForm.fromStore}
                      onChange={(e) => setTransferForm({ ...transferForm, fromStore: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    >
                      {INVENTORY_STORE_VALUES.map((sKey) => (
                        <option key={sKey} value={sKey}>
                          {storeLabel(sKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeToStoreLabel')}</span>
                    <select
                      value={transferForm.toStore}
                      onChange={(e) => setTransferForm({ ...transferForm, toStore: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    >
                      {INVENTORY_STORE_VALUES.map((sKey) => (
                        <option key={sKey} value={sKey}>
                          {storeLabel(sKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block sm:col-span-2">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeTransferQtyLabel')}</span>
                    <input
                      type="number"
                      step="any"
                      min="0.001"
                      required
                      value={transferForm.quantity}
                      onChange={(e) => setTransferForm({ ...transferForm, quantity: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                      placeholder="0.00"
                    />
                  </label>
                </div>
                <label className="block">
                  <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeTransferNotesLabel')}</span>
                  <input
                    type="text"
                    value={transferForm.notes}
                    onChange={(e) => setTransferForm({ ...transferForm, notes: e.target.value })}
                    className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    placeholder={t('storeTransferNotesPlaceholder')}
                  />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={closeOpModal}
                    className="rounded-xl border border-[var(--c-border-soft)] px-4 py-2 text-xs font-bold text-[var(--c-muted)]"
                  >
                    {t('storeCancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={opBusy || (selectedItemForOp ? !isStoreEnabledItem(selectedItemForOp) : false)}
                    className="rounded-xl bg-[var(--c-accent)] px-4 py-2 text-xs font-black uppercase text-white dark:text-white disabled:opacity-50"
                  >
                    {opBusy ? t('storeProcessing') : t('storeConfirmTransfer')}
                  </button>
                </div>
              </form>
            )}

            {/* TAB 3: WASTE FORM */}
            {opTab === 'waste' && (
              <form onSubmit={handleWasteSubmit} className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeLocationLabel')}</span>
                    <select
                      value={wasteForm.storeId}
                      onChange={(e) => setWasteForm({ ...wasteForm, storeId: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    >
                      {INVENTORY_STORE_VALUES.map((sKey) => (
                        <option key={sKey} value={sKey}>
                          {storeLabel(sKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeWasteQtyLabel')}</span>
                    <input
                      type="number"
                      step="any"
                      min="0.001"
                      required
                      value={wasteForm.quantity}
                      onChange={(e) => setWasteForm({ ...wasteForm, quantity: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                      placeholder="0.00"
                    />
                  </label>
                </div>
                <label className="block">
                  <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeWasteNotesLabel')}</span>
                  <input
                    type="text"
                    value={wasteForm.notes}
                    onChange={(e) => setWasteForm({ ...wasteForm, notes: e.target.value })}
                    className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    placeholder={t('storeWasteNotesPlaceholder')}
                  />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={closeOpModal}
                    className="rounded-xl border border-[var(--c-border-soft)] px-4 py-2 text-xs font-bold text-[var(--c-muted)]"
                  >
                    {t('storeCancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={opBusy}
                    className="rounded-xl bg-rose-600 hover:bg-rose-700 px-4 py-2 text-xs font-black uppercase text-white disabled:opacity-50"
                  >
                    {opBusy ? t('storeProcessing') : t('storeConfirmWaste')}
                  </button>
                </div>
              </form>
            )}

            {/* TAB 4: ADJUSTMENT FORM */}
            {opTab === 'adjust' && (
              <form onSubmit={handleAdjustSubmit} className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeLocationLabel')}</span>
                    <select
                      value={adjustForm.storeId}
                      onChange={(e) => setAdjustForm({ ...adjustForm, storeId: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    >
                      {INVENTORY_STORE_VALUES.map((sKey) => (
                        <option key={sKey} value={sKey}>
                          {storeLabel(sKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeAdjustDirLabel')}</span>
                    <select
                      value={adjustForm.adjustType}
                      onChange={(e) => setAdjustForm({ ...adjustForm, adjustType: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    >
                      <option value="decrease">{t('storeAdjustDecrease')}</option>
                      <option value="increase">{t('storeAdjustIncrease')}</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeAdjustQtyLabel')}</span>
                    <input
                      type="number"
                      step="any"
                      min="0.001"
                      required
                      value={adjustForm.deltaQty}
                      onChange={(e) => setAdjustForm({ ...adjustForm, deltaQty: e.target.value })}
                      className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                      placeholder="0.00"
                    />
                  </label>
                </div>
                <label className="block">
                  <span className="mb-1 block text-xs font-bold text-[var(--c-muted)]">{t('storeAdjustReasonLabel')}</span>
                  <input
                    type="text"
                    required
                    minLength={5}
                    value={adjustForm.reason}
                    onChange={(e) => setAdjustForm({ ...adjustForm, reason: e.target.value })}
                    className="h-9 w-full rounded-xl border border-[var(--c-border-soft)] bg-white dark:bg-[#12131A] px-3 text-sm font-medium text-[var(--c-text)]"
                    placeholder={t('storeAdjustReasonPlaceholder')}
                  />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={closeOpModal}
                    className="rounded-xl border border-[var(--c-border-soft)] px-4 py-2 text-xs font-bold text-[var(--c-muted)]"
                  >
                    {t('storeCancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={opBusy}
                    className="rounded-xl bg-[var(--c-accent)] px-4 py-2 text-xs font-black uppercase text-white dark:text-white disabled:opacity-50"
                  >
                    {opBusy ? t('storeProcessing') : t('storeConfirmAdjust')}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* ITEM HISTORY (MOVEMENTS & AUDITS) MODAL */}
      {historyItem && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#17212B]/40 dark:bg-[#12131A]/70 px-4 py-6 backdrop-blur-md">
          <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-[var(--c-border-soft)] bg-white dark:bg-[#1C1D24] p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-black text-[var(--c-text)]">
                  {safeManagerText(historyItem.name, t('invUnavailable') || 'Unavailable', [historyItem._id, historyItem.id])} — {storeLabel(selectedStore)} {t('storeItemHistory')}
                </h3>
                <p className="text-xs text-[var(--c-muted)]">
                  {groupLabel(historyItem.stockGroup)} · {historyItem.unit}
                  {isSharedAccessItem(historyItem) ? ` · ${t('invStockAccessSharedBadge')}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryItem(null)}
                aria-label={t('storeDismiss')}
                className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--c-muted)] hover:text-[var(--c-text)] hover:bg-[var(--c-bg)]"
              >
                ✕
              </button>
            </div>

            {historyError && (
              <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-semibold text-[#DC2626]">
                {historyError}
              </div>
            )}

            {loadingHistory ? (
              <div className="py-8 text-center text-xs text-[var(--c-muted)]">{t('storeLoadingHistory')}</div>
            ) : (
              <div className="space-y-4">
                <div>
                  <h4 className="text-xs font-black uppercase tracking-wider text-[var(--c-muted)] mb-2">
                    {t('storeMovementsHeading')} ({storeLabel(selectedStore)})
                  </h4>
                  {historyMovements.length === 0 ? (
                    <div className="text-xs text-[var(--c-muted)] italic">{t('storeNoMovementsInStore')}</div>
                  ) : (
                    <div className="divide-y divide-[var(--c-border-soft)] rounded-xl border border-[var(--c-border-soft)] text-xs">
                      {historyMovements.map((m) => (
                        <div key={m._id || m.id} className="flex items-center justify-between gap-3 px-3 py-2">
                          <div>
                            <span className="font-bold text-[var(--c-text)]">{m.type} · {m.reason || '—'}</span>
                            {m.consumingStation && <span className="ml-1.5 text-[10px] font-bold text-indigo-600">({formatManagerStationLabel(m.consumingStation, t)})</span>}
                            <div className="text-[10px] text-[var(--c-muted)]">{m.notes || '—'}</div>
                          </div>
                          <div className="text-right font-black text-[var(--c-text)] whitespace-nowrap">
                            {m.quantity} {m.unit || historyItem.unit}
                            <div className="text-[10px] font-normal text-[var(--c-muted)]">
                              {m.createdAt ? formatEthiopianDateTime(m.createdAt, lang) : '—'}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <h4 className="text-xs font-black uppercase tracking-wider text-[var(--c-muted)] mb-2">
                    {t('storeAuditHistory')}
                  </h4>
                  {historyAudits.length === 0 ? (
                    <div className="text-xs text-[var(--c-muted)] italic">{t('storeNoAuditsFound')}</div>
                  ) : (
                    <div className="divide-y divide-[var(--c-border-soft)] rounded-xl border border-[var(--c-border-soft)] text-xs">
                      {historyAudits.map((a) => (
                        <div key={a._id || a.id} className="flex items-center justify-between gap-3 px-3 py-2">
                          <div>
                            <span className="font-bold text-[var(--c-text)]">{formatManagerAuditAction(a.action, t)}</span>
                            {formatAuditActorDisplay(a, '') && (
                              <span className="ml-1.5 text-[10px] text-[var(--c-muted)]">
                                {t('storeByActor')} {formatAuditActorDisplay(a, '')}
                              </span>
                            )}
                            <div className="text-[10px] text-[var(--c-muted)]">{a.reason || '—'}</div>
                          </div>
                          <div className="text-right text-[10px] text-[var(--c-muted)] whitespace-nowrap">
                            {a.createdAt ? formatEthiopianDateTime(a.createdAt, lang) : '—'}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
