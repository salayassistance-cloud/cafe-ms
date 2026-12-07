// Pure presentation helpers for Manager Inventory & Stores UIs.
// Prevents raw MongoDB ObjectIds, truncated IDs, and raw backend enums from
// appearing in user-facing tables, selectors, modals, and audit/movement views
// while keeping internal IDs intact for API requests, React keys, and lookups.

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const TRUNCATED_HEX_ID_RE = /^(?=[a-f0-9]*\d)(?=[a-f0-9]*[a-f])[a-f0-9]{20,24}$/i;
const OBJECT_ID_WRAPPER_RE = /^ObjectId\(['"]?[a-f0-9]{20,24}['"]?\)$/i;

export function isRawBackendId(value, forbiddenIds = []) {
  if (value == null) return false;
  const text = String(value).trim();
  if (!text) return false;
  if (OBJECT_ID_RE.test(text) || TRUNCATED_HEX_ID_RE.test(text) || OBJECT_ID_WRAPPER_RE.test(text)) return true;
  for (const id of forbiddenIds) {
    if (id != null && String(id).trim() === text) return true;
  }
  return false;
}

export function safeManagerText(value, fallback = '', forbiddenIds = []) {
  if (value == null) return fallback;
  if (typeof value === 'object') return fallback;
  const text = String(value).trim();
  if (!text || text === 'null' || text === 'undefined') return fallback;
  if (isRawBackendId(text, forbiddenIds)) return fallback;
  return text;
}

export function formatManagerCategory(category, fallback = '—', forbiddenIds = []) {
  const raw = category && typeof category === 'object' ? category.name : category;
  return safeManagerText(raw, fallback, forbiddenIds);
}

export function formatManagerPolicyLabel(policy, t) {
  if (policy === 'TRACKED') return t?.('invTracked') || 'Tracked';
  if (policy === 'UNTRACKED') return t?.('invUntracked') || 'Not tracked';
  if (policy === 'UNKNOWN') return t?.('invUnknown') || 'Needs review';
  return safeManagerText(policy, t?.('invUnknown') || 'Needs review');
}

export function formatManagerStationLabel(station, t) {
  const key = String(station || '').toUpperCase();
  if (key === 'KITCHEN') return t?.('invStockGroupKitchen') || 'Kitchen';
  if (key === 'BARISTA') return t?.('invStockGroupBarista') || 'Barista';
  if (key === 'HOT_DRINK' || key === 'JEBENA') return t?.('invStockGroupJebena') || 'Jebena Buna';
  return safeManagerText(station, '');
}

export function formatManagerAuditAction(action, t) {
  const raw = String(action || '').trim();
  if (!raw) return '—';
  const map = {
    STOCK_RECEIVED: t?.('storeOpReceive') || 'Receive Stock',
    STORE_TRANSFERRED: t?.('storeOpTransfer') || 'Transfer',
    STOCK_WASTED: t?.('storeOpWaste') || 'Waste',
    STOCK_ADJUSTED: t?.('storeOpAdjust') || 'Adjust',
    STORES_ENABLED: t?.('storeEnableBtn') || 'Enable Stores',
  };
  if (map[raw]) return map[raw];
  return raw
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function formatMovementItemDisplay(movement, items = [], unavailableLabel = 'Unavailable') {
  const rawItemId =
    movement?.item && typeof movement.item === 'object'
      ? movement.item._id || movement.item.id
      : movement?.item;
  const matched = (Array.isArray(items) ? items : []).find(
    (x) => String(x?._id || x?.id || '') === String(rawItemId || '')
  );
  const candidateName =
    matched?.name ??
    (movement?.item && typeof movement.item === 'object' ? movement.item.name : null) ??
    movement?.itemName;
  return safeManagerText(candidateName, unavailableLabel, [rawItemId]);
}

export function formatAuditItemDisplay(audit, items = [], unavailableLabel = 'Unavailable') {
  const rawItemId =
    audit?.item && typeof audit.item === 'object'
      ? audit.item._id || audit.item.id
      : audit?.item;
  const matched = (Array.isArray(items) ? items : []).find(
    (x) => String(x?._id || x?.id || '') === String(rawItemId || '')
  );
  const candidateName =
    matched?.name ??
    (audit?.item && typeof audit.item === 'object' ? audit.item.name : null) ??
    audit?.itemName;
  return safeManagerText(candidateName, unavailableLabel, [rawItemId]);
}

export function formatAuditActorDisplay(audit, fallback = 'System') {
  const rawActorId =
    audit?.actor && typeof audit.actor === 'object'
      ? audit.actor._id || audit.actor.id
      : audit?.actor;
  const candidate =
    audit?.actorName ??
    (audit?.actor && typeof audit.actor === 'object' ? audit.actor.name : null) ??
    audit?.actor;
  return safeManagerText(candidate, fallback, [rawActorId]);
}

export function formatExtraOptionDisplay(selectedInv, inventoryItemId, { unitFallback = '—', unassignedLabel = 'Unassigned', unavailableLabel = 'Unavailable', localizedName = null } = {}) {
  if (!selectedInv) {
    return unavailableLabel;
  }
  const resolvedName = safeManagerText(
    localizedName ?? (typeof selectedInv.name === 'string' ? selectedInv.name : null),
    unavailableLabel,
    [inventoryItemId, selectedInv._id, selectedInv.id]
  );
  const unit = safeManagerText(selectedInv.unit, unitFallback);
  const group = safeManagerText(selectedInv.stockGroupLabel ?? selectedInv.stockGroup, unassignedLabel);
  return `${resolvedName} · ${unit} · ${group} (Current)`;
}

export function formatExtraRowDisplay(extra, inv, { unavailableLabel = 'Unavailable', localizedName = null } = {}) {
  const forbidden = [extra?._id, extra?.id, extra?.inventoryItemId, inv?._id, inv?.id];
  const candidateName = localizedName ?? (typeof inv?.name === 'string' ? inv.name : null) ?? (typeof extra?.name === 'string' ? extra.name : null);
  return {
    title: safeManagerText(candidateName, unavailableLabel, forbidden),
  };
}
