// inventoryReservationRules.js — pure, dependency-free helpers for the
// pre-preparation inventory reservation layer.
//
// Kept separate from inventoryReservationService.js so the allocation and
// fingerprint rules can be unit-tested without MongoDB or module-alias
// resolution. No database access, no side effects.

import crypto from "crypto";
import { INVENTORY_STORE, INVENTORY_STORE_VALUES } from "./inventoryStores.js";
import {
  STATION_STOCK_GROUP,
  canStationUseInventoryItem,
  normalizeStockAccess,
  stockGroupForStation,
} from "./inventoryCategories.js";
import { normalizeStation, isKnownStation } from "./menuStation.js";

export const QTY_EPSILON = 1e-9;

export function round3(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 1000) / 1000;
}

export function normalizeUnit(value) {
  return String(value || "").trim().toLowerCase();
}

// H-2: one Recipe activation rule for every reader.
// Only an explicit `false` is inactive; `true`, missing, and legacy `undefined`
// are active. `isRecipeActive` is the document predicate used by deduction
// selection; RECIPE_ACTIVE_FILTER is the equivalent MongoDB query used by the
// D2 unit-change guard, so the two can never drift apart.
export function isRecipeActive(recipe) {
  return recipe?.isActive !== false;
}

export const RECIPE_ACTIVE_FILTER = Object.freeze({ isActive: { $ne: false } });

export function sameUnit(a, b) {
  const ua = normalizeUnit(a);
  const ub = normalizeUnit(b);
  return !!ua && ua === ub;
}

// Sellable right now. Defensive against legacy items without reservedStock.
export function availableOf(doc) {
  const current = Number(doc?.currentStock);
  const reserved = Number(doc?.reservedStock);
  const safeCurrent = Number.isFinite(current) ? current : 0;
  const safeReserved = Number.isFinite(reserved) ? reserved : 0;
  return Math.max(0, safeCurrent - safeReserved);
}

// The single allocation rule used by initial reservation, reconciliation and
// approval. `held` is already part of reservedStock; `available` is the net
// sellable quantity. Returns how much of `required` is covered by holds plus
// still-available stock, and the remaining shortage.
export function planCoverage(requiredQuantity, heldQuantity, availableQuantity) {
  const required = Math.max(0, round3(requiredQuantity));
  const held = Math.max(0, round3(heldQuantity));
  const available = Math.max(0, round3(availableQuantity));
  const reservedQuantity = round3(Math.min(required, held + available));
  return {
    requiredQuantity: required,
    reservedQuantity,
    shortageQuantity: Math.max(0, round3(required - reservedQuantity)),
  };
}

// A reservation is "consumed" once physical stock has been decremented for it.
// This is the lifecycle decision point used by cancellation: consumed stock is
// never returned to availability, it is recorded as a void/waste instead.
export function hasConsumedStock(reservation) {
  if (!reservation) return false;
  if (String(reservation.status || "") === "CONSUMING") return true;
  if (String(reservation.status || "") === "CONSUMED") return true;
  if (reservation.consumedAt) return true;
  return (Array.isArray(reservation.items) ? reservation.items : []).some(
    (it) => round3(it?.consumedQuantity) > QTY_EPSILON
  );
}

// What a cancellation/archive must do to inventory. Before preparation the
// hold is returned. After preparation the stock is already physically gone, so
// the only correct action is an auditable void (and, for a whole-order
// cancellation, reclassifying the sale movements as waste).
export function releasePlan(reservation, { source = "ORDER", recordVoid = true } = {}) {
  const consumed = hasConsumedStock(reservation);
  if (!consumed) {
    return {
      action: "RELEASE_HOLDS",
      phase: "BEFORE_PREPARATION",
      recordVoid: false,
      reclassifyMovements: false,
    };
  }
  return {
    action: "VOID_CONSUMED",
    phase: "AFTER_PREPARATION",
    recordVoid: recordVoid !== false,
    reclassifyMovements: recordVoid !== false && String(source).toUpperCase() === "ORDER",
  };
}

// Consumption is claimed exactly once. A repeated preparation start or a
// payment retry must observe one of these states and skip the stock write.
export function consumptionPlan(status) {
  const s = String(status || "").toUpperCase();
  if (s === "CONSUMED") return "ALREADY_CONSUMED";
  if (s === "CONSUMING") return "IN_PROGRESS";
  if (s === "RELEASED") return "RELEASED";
  return "CONSUME";
}

// Canonical fallback order across the four stores: MAIN -> KITCHEN -> BARISTA -> JEBENA
export const CANONICAL_FALLBACK_STORES = Object.freeze([
  INVENTORY_STORE.MAIN,
  INVENTORY_STORE.KITCHEN,
  INVENTORY_STORE.BARISTA,
  INVENTORY_STORE.JEBENA,
]);

/**
 * Resolves preferred store from preparation station.
 *   - KITCHEN -> KITCHEN
 *   - BARISTA -> BARISTA
 *   - HOT_DRINK -> JEBENA
 *   - Otherwise -> MAIN
 */
export function preferredStoreForStation(station) {
  if (!station) return INVENTORY_STORE.MAIN;
  const s = String(station).trim().toUpperCase();
  const mapped = STATION_STOCK_GROUP[s];
  if (mapped && INVENTORY_STORE[mapped]) {
    return INVENTORY_STORE[mapped];
  }
  return INVENTORY_STORE.MAIN;
}

/**
 * WP-3.1 Deterministic Single-Store Sourcing Engine.
 *
 * Sourcing rules:
 *   1. Preferred store is derived from preparation station.
 *   2. If preferred store can fully cover required quantity, it is selected.
 *   3. If not, check single alternative stores in canonical fallback order (MAIN -> KITCHEN -> BARISTA -> JEBENA).
 *      The first alternative store that can fully cover the required quantity is selected.
 *   4. Never split a requirement across multiple stores.
 *   5. If NO single store can cover the full requirement, reserve partial stock ONLY from the preferred store,
 *      and report the remainder as shortage. Partial stock in alternative stores is completely ignored.
 *
 * @param {Object} params
 * @param {string} params.station Preparation station string (e.g. "KITCHEN", "BARISTA", "HOT_DRINK")
 * @param {number} params.requiredQuantity Quantity required
 * @param {Map<string, number>|Object} params.storeAvailability Map of store -> available quantity
 * @param {string|null} [params.currentHoldStore] If an existing hold is already placed during an edit
 * @returns {Object} { storeId, reservedQuantity, shortageQuantity, fullyCovered, isAlternative }
 */
export function resolveSingleStoreSourcing({
  station,
  requiredQuantity,
  storeAvailability,
  currentHoldStore = null,
}) {
  const reqQty = round3(requiredQuantity);
  const preferredStore = preferredStoreForStation(station);

  const getAvail = (store) => {
    if (!storeAvailability) return 0;
    if (typeof storeAvailability.get === "function") {
      return round3(storeAvailability.get(store) || 0);
    }
    return round3(storeAvailability[store] || 0);
  };

  // 1. If this is an existing allocation edit, preserve allocation stickiness if possible
  if (currentHoldStore && INVENTORY_STORE_VALUES.includes(currentHoldStore)) {
    const currentAvail = getAvail(currentHoldStore);
    if (currentAvail >= reqQty) {
      return {
        storeId: currentHoldStore,
        reservedQuantity: reqQty,
        shortageQuantity: 0,
        fullyCovered: true,
        isAlternative: currentHoldStore !== preferredStore,
        preferredStore,
      };
    }
  }

  // 2. Evaluate Preferred Store
  const prefAvail = getAvail(preferredStore);
  if (prefAvail >= reqQty) {
    return {
      storeId: preferredStore,
      reservedQuantity: reqQty,
      shortageQuantity: 0,
      fullyCovered: true,
      isAlternative: false,
      preferredStore,
    };
  }

  // 3. Evaluate Alternative Single Stores in canonical order
  for (const altStore of CANONICAL_FALLBACK_STORES) {
    if (altStore === preferredStore) continue;
    const altAvail = getAvail(altStore);
    if (altAvail >= reqQty) {
      return {
        storeId: altStore,
        reservedQuantity: reqQty,
        shortageQuantity: 0,
        fullyCovered: true,
        isAlternative: true,
        preferredStore,
      };
    }
  }

  // 4. Shortage Decision: No single store can fully cover.
  // Partial hold placed ONLY in the preferred store; partial stock in other stores is ignored.
  const partialReserved = Math.max(0, Math.min(reqQty, prefAvail));
  const shortage = round3(reqQty - partialReserved);

  return {
    storeId: preferredStore,
    reservedQuantity: partialReserved,
    shortageQuantity: shortage,
    fullyCovered: false,
    isAlternative: false,
    preferredStore,
  };
}

/**
 * Policy A candidate store preference order for one requirement:
 *   0: currentHoldStore (when valid)
 *   1: preferredStoreForStation(station)
 *   2+: CANONICAL_FALLBACK_STORES (MAIN -> KITCHEN -> BARISTA -> JEBENA)
 * Deduplicated while preserving first preference rank.
 */
export function buildPolicyACandidateStores(station, currentHoldStore = null) {
  const candidates = [];
  const seen = new Set();

  if (currentHoldStore && INVENTORY_STORE_VALUES.includes(currentHoldStore)) {
    seen.add(currentHoldStore);
    candidates.push({ storeId: currentHoldStore, rank: 0 });
  }

  const preferred = preferredStoreForStation(station);
  if (preferred && !seen.has(preferred)) {
    seen.add(preferred);
    candidates.push({ storeId: preferred, rank: 1 });
  }

  let fallbackRank = 2;
  for (const storeId of CANONICAL_FALLBACK_STORES) {
    if (!seen.has(storeId)) {
      seen.add(storeId);
      candidates.push({ storeId, rank: fallbackRank });
      fallbackRank += 1;
    }
  }

  return candidates;
}

const MAX_BOUNDED_SEARCH_REQS = 4;

/**
 * Bounded exact feasibility search for multi-station requirements of one canonical
 * InventoryItem (WP-SHARED-STOCK-5D).
 *
 * Worst-case search space: at most 4 stores ^ 3 canonical stations = 64 branches
 * (capped at MAX_BOUNDED_SEARCH_REQS = 4 -> max 256 branches).
 *
 * Scoring & tie-breaking (no station entitlement priority):
 *   1. Minimize totalPenalty = sum(candidate.rank) across all requirements.
 *   2. Minimize maxRank = max(candidate.rank) (balanced deviation from Policy A).
 *   3. Deterministic lexicographical tie-break over sorted `station:storeId` pairs.
 */
export function solveMultiStationStoreAllocation({ requirements, storeAvailability }) {
  const reqs = Array.isArray(requirements) ? requirements : [];
  if (reqs.length === 0) {
    return { feasible: true, assignedStores: [], totalPenalty: 0, maxRank: 0 };
  }
  if (reqs.length > MAX_BOUNDED_SEARCH_REQS) {
    return { feasible: false, assignedStores: [], reason: "BOUND_EXCEEDED" };
  }

  const avail = {};
  for (const s of INVENTORY_STORE_VALUES) {
    const raw =
      typeof storeAvailability?.get === "function"
        ? storeAvailability.get(s)
        : storeAvailability?.[s];
    avail[s] = Math.max(0, round3(raw || 0));
  }

  const prepared = reqs.map((r) => ({
    station: r.station || null,
    qty: Math.max(0, round3(r.requiredQuantity)),
    candidates: buildPolicyACandidateStores(r.station, r.currentHoldStore || null),
  }));

  const currentStores = new Array(prepared.length);
  const currentRanks = new Array(prepared.length);
  let best = null;

  function isBetter(totalPenalty, maxRank, tieKey) {
    if (!best) return true;
    if (totalPenalty !== best.totalPenalty) return totalPenalty < best.totalPenalty;
    if (maxRank !== best.maxRank) return maxRank < best.maxRank;
    return tieKey.localeCompare(best.tieKey) < 0;
  }

  function dfs(idx, penaltySoFar, maxRankSoFar) {
    if (best && penaltySoFar > best.totalPenalty) return;

    if (idx === prepared.length) {
      const tieKey = prepared
        .map((p, i) => `${p.station || ""}:${currentStores[i]}`)
        .sort()
        .join("|");
      if (isBetter(penaltySoFar, maxRankSoFar, tieKey)) {
        best = {
          feasible: true,
          assignedStores: [...currentStores],
          totalPenalty: penaltySoFar,
          maxRank: maxRankSoFar,
          tieKey,
        };
      }
      return;
    }

    const { qty, candidates } = prepared[idx];
    for (const { storeId, rank } of candidates) {
      if (avail[storeId] + QTY_EPSILON < qty) continue;
      avail[storeId] = Math.max(0, round3(avail[storeId] - qty));
      currentStores[idx] = storeId;
      currentRanks[idx] = rank;
      dfs(idx + 1, penaltySoFar + rank, Math.max(maxRankSoFar, rank));
      avail[storeId] = round3(avail[storeId] + qty);
    }
  }

  dfs(0, 0, 0);
  if (!best) {
    return { feasible: false, assignedStores: [] };
  }
  return {
    feasible: true,
    assignedStores: best.assignedStores,
    totalPenalty: best.totalPenalty,
    maxRank: best.maxRank,
  };
}

export function makeReservationRequirementKey(
  inventoryItemId,
  consumingStation = null,
  unit = null
) {
  const id = String(inventoryItemId || "").trim();
  const station = consumingStation ? String(consumingStation).trim().toUpperCase() : null;
  const normUnit =
    unit != null && String(unit).trim() !== "" ? normalizeUnit(unit) : null;
  if (normUnit) {
    return station ? `${id}::${normUnit}::${station}` : `${id}::${normUnit}::NONE`;
  }
  return station ? `${id}::${station}` : `${id}::NONE`;
}

/**
 * Mints an immutable allocation identifier.
 * Format:
 *   - Station-scoped: "ALC:<orderId>:<itemId>:<consumingStation>:<epoch>"
 *   - Legacy null station: "ALC:<orderId>:<itemId>:<epoch>"
 */
export function mintAllocationId(orderId, itemId, epoch = 1, consumingStation = null) {
  const station = consumingStation ? String(consumingStation).trim().toUpperCase() : null;
  if (station) {
    return `ALC:${String(orderId)}:${String(itemId)}:${station}:${Number(epoch) || 1}`;
  }
  return `ALC:${String(orderId)}:${String(itemId)}:${Number(epoch) || 1}`;
}

/**
 * Builds deterministic allocation fingerprint binding physical store custody.
 */
export function buildAllocationFingerprint(orderId, items, epoch = 1) {
  const rows = (Array.isArray(items) ? items : [])
    .map((it) => {
      const station = it.consumingStation || it.station;
      return {
        id: String(it.inventoryItemId || ""),
        store: it.storeId ? String(it.storeId).trim().toUpperCase() : "UNASSIGNED",
        unit: normalizeUnit(it.unit),
        station: station ? String(station).trim().toUpperCase() : "",
        reserved: round3(it.reservedQuantity),
      };
    })
    .filter((it) => it.id)
    .sort((a, b) =>
      `${a.id}:${a.store}:${a.unit}:${a.station}`.localeCompare(
        `${b.id}:${b.store}:${b.unit}:${b.station}`
      )
    )
    .map(
      (it) =>
        `${it.id}:${it.store}:${it.unit}${it.station ? `:${it.station}` : ""}:${it.reserved.toFixed(3)}`
    )
    .join("|");

  return crypto
    .createHash("sha256")
    .update(`${String(orderId)}|epoch:${Number(epoch) || 1}|${rows}`)
    .digest("hex");
}

/**
 * Builds deterministic operation fingerprint binding all immutable operation elements.
 */
export function buildOperationFingerprint({
  opId,
  type,
  orderId,
  allocationId,
  version = 1,
  inventoryItemId,
  storeId,
  quantity,
}) {
  const payload = [
    String(opId || "").trim(),
    String(type || "").trim().toUpperCase(),
    String(orderId || "").trim(),
    String(allocationId || "").trim(),
    Number(version) || 1,
    String(inventoryItemId || "").trim(),
    storeId ? String(storeId).trim().toUpperCase() : "NULL",
    round3(quantity).toFixed(3),
  ].join("|");

  return crypto.createHash("sha256").update(payload).digest("hex");
}

export function buildRequirementFingerprint(orderId, items) {
  const rows = (Array.isArray(items) ? items : [])
    .map((it) => {
      const station = it.consumingStation || it.station;
      return {
        id: String(it.inventoryItemId || ""),
        unit: normalizeUnit(it.unit),
        station: station ? String(station).trim().toUpperCase() : "",
        qty: round3(it.requiredQuantity ?? it.quantity),
      };
    })
    .filter((it) => it.id && it.qty > 0)
    .sort((a, b) =>
      `${a.id}:${a.unit}:${a.station}`.localeCompare(`${b.id}:${b.unit}:${b.station}`)
    )
    .map(
      (it) =>
        `${it.id}:${it.unit}${it.station ? `:${it.station}` : ""}:${it.qty.toFixed(3)}`
    )
    .join("|");
  return crypto.createHash("sha256").update(`${String(orderId)}|${rows}`).digest("hex");
}

export function buildShortageFingerprint(requirementFingerprint, items) {
  const rows = (Array.isArray(items) ? items : [])
    .map((it) => {
      const station = it.consumingStation || it.station;
      return {
        id: String(it.inventoryItemId || ""),
        unit: normalizeUnit(it.unit),
        station: station ? String(station).trim().toUpperCase() : "",
        required: round3(it.requiredQuantity),
        available: round3(it.availableAtDecision),
        shortage: round3(it.shortageQuantity),
      };
    })
    .filter((it) => it.id)
    .sort((a, b) =>
      `${a.id}:${a.unit}:${a.station}`.localeCompare(`${b.id}:${b.unit}:${b.station}`)
    )
    .map(
      (it) =>
        `${it.id}:${it.unit}${it.station ? `:${it.station}` : ""}:${it.required.toFixed(3)}:${it.available.toFixed(3)}:${it.shortage.toFixed(3)}`
    )
    .join("|");
  return crypto
    .createHash("sha256")
    .update(`${String(requirementFingerprint || "")}|${rows}`)
    .digest("hex");
}

/**
 * Validates and merges requirement entries by inventoryItemId and unit.
 * Preserves station provenance or detects cross-station conflicts (OD-3.3-02).
 *
 * @param {Array<Object>} requirements Array of { inventoryItemId, unit, requiredQuantity, station }
 * @returns {{ items: Array<Object>, unresolved: Array<string>, conflicts: Array<string> }}
 */
export function normalizeAndMergeRequirements(requirements) {
  if (!Array.isArray(requirements)) {
    return { items: [], unresolved: ["Requirements must be an array"], conflicts: [] };
  }

  const merged = new Map();
  const unitsByItem = new Map();
  const unresolved = [];
  const conflicts = [];

  for (const raw of requirements) {
    if (!raw || typeof raw !== "object") {
      unresolved.push("Malformed requirement row");
      continue;
    }

    const id = String(raw.inventoryItemId || "").trim();
    if (!id) {
      unresolved.push("Missing inventoryItemId in requirement");
      continue;
    }

    const unit = normalizeUnit(raw.unit);
    if (!unit) {
      unresolved.push(`Missing unit for item ${id}`);
      continue;
    }

    const rawVal = raw.requiredQuantity ?? raw.quantity;
    const num = Number(rawVal);
    if (!Number.isFinite(num) || num < 0) {
      unresolved.push(`Invalid quantity for item ${id}: ${rawVal}`);
      continue;
    }
    const qty = round3(num);
    if (qty <= QTY_EPSILON) {
      // 0-quantity demand lines are ignored in active demand
      continue;
    }

    const rawStation = raw.station !== undefined ? raw.station : raw.consumingStation;
    let station = null;
    if (rawStation !== undefined && rawStation !== null) {
      const candidate = String(rawStation).trim().toUpperCase();
      if (!isKnownStation(candidate)) {
        const msg = `Invalid consumingStation '${String(rawStation)}' for item ${id}`;
        unresolved.push(msg);
        conflicts.push(msg);
        continue;
      }
      station = candidate;
    }

    let unitSet = unitsByItem.get(id);
    if (!unitSet) {
      unitSet = new Set();
      unitsByItem.set(id, unitSet);
    }
    unitSet.add(unit);

    const key = `${id}:${unit}:${station || "NONE"}`;
    const existing = merged.get(key);
    if (existing) {
      existing.requiredQuantity = round3(existing.requiredQuantity + qty);
    } else {
      merged.set(key, {
        inventoryItemId: id,
        unit,
        station,
        requiredQuantity: qty,
      });
    }
  }

  // Incompatible units for the same canonical InventoryItem must fail closed
  for (const [id, unitSet] of unitsByItem) {
    if (unitSet.size > 1) {
      const msg = `Incompatible units for item ${id}: [${Array.from(unitSet).sort().join(", ")}]`;
      conflicts.push(msg);
      unresolved.push(msg);
    }
  }

  // Deterministic ordering by canonical key (inventoryItemId:unit:station)
  const items = Array.from(merged.values()).sort((a, b) =>
    `${a.inventoryItemId}:${a.unit}:${a.station || ""}`.localeCompare(
      `${b.inventoryItemId}:${b.unit}:${b.station || ""}`
    )
  );

  return { items, unresolved, conflicts };
}

/**
 * Pure Deterministic Reservation Reconciliation Planner (WP-3.5.1).
 *
 * Implements:
 * - Same-store allocation stickiness
 * - Sourcing determination via resolveSingleStoreSourcing
 * - Reallocation to alternative store with epoch bump when current store cannot cover full demand (OD-3.3-01)
 * - Prohibits cross-store splitting
 * - Partial hold / shortage in preferred store if no single store can cover
 * - Historical allocation identity preservation
 * - Deterministic mutation ordering by `${itemId}:${storeId || ""}`
 * - Pure planning without mutations or side effects
 *
 * @param {Object} params
 * @param {string} params.orderId
 * @param {number} [params.currentEpoch=1]
 * @param {number} [params.currentRevision=1]
 * @param {Array<Object>} params.currentItems Existing reservation items
 * @param {Array<Object>} params.newRequirements Normalized requirements { inventoryItemId, unit, requiredQuantity, station }
 * @param {Map<string, Object>|Object} params.inventorySnapshots Map of itemId -> item doc/snapshot
 * @param {string|null} [params.defaultStation=null] Fallback station for order
 * @returns {Object} Deterministic plan object
 */
export function planReconciliation({
  orderId,
  currentEpoch = 1,
  currentRevision = 1,
  currentItems = [],
  newRequirements = [],
  inventorySnapshots = {},
  defaultStation = null,
}) {
  if (!orderId) {
    throw new Error("orderId is required for reconciliation planning");
  }

  const normEpoch = Number(currentEpoch) || 1;
  const normRevision = Number(currentRevision) || 1;

  // 1. Normalize and deduplicate requirements
  const { items: normalizedReqs, unresolved: reqUnresolved, conflicts } =
    normalizeAndMergeRequirements(newRequirements);

  const unresolved = [...reqUnresolved];
  let epochIncrement = false;
  let hasShortage = false;

  const getInvDoc = (id) => {
    if (!inventorySnapshots) return null;
    if (typeof inventorySnapshots.get === "function") {
      return inventorySnapshots.get(id) || null;
    }
    return inventorySnapshots[id] || null;
  };

  // Map of current items keyed by (inventoryItemId, unit, consumingStation)
  // plus secondary index by (inventoryItemId, consumingStation) to detect cross-unit mismatches.
  const oldItemMap = new Map();
  const oldByItemStation = new Map();
  for (const it of currentItems || []) {
    if (!it || !it.inventoryItemId) continue;
    const id = String(it.inventoryItemId).trim();
    const st = it.consumingStation ? String(it.consumingStation).trim().toUpperCase() : null;
    const normUnit = it.unit != null && String(it.unit).trim() !== "" ? normalizeUnit(it.unit) : null;
    const normalizedOld = { ...it, inventoryItemId: id, consumingStation: st, unit: normUnit || "" };
    const fullKey = makeReservationRequirementKey(id, st, normUnit);
    oldItemMap.set(fullKey, normalizedOld);

    const stKey = makeReservationRequirementKey(id, st);
    const list = oldByItemStation.get(stKey) || [];
    list.push(normalizedOld);
    oldByItemStation.set(stKey, list);
  }

  // Pre-compute shared mutable remaining availability per canonical InventoryItem,
  // crediting each existing hold belonging to this order exactly once.
  const remainingStoreAvailByItem = new Map();
  const remainingLegacyAvailByItem = new Map();
  const itemIdsToSeed = new Set([
    ...normalizedReqs.map((r) => r.inventoryItemId),
    ...Array.from(oldItemMap.values()).map((o) => o.inventoryItemId),
  ]);
  for (const id of itemIdsToSeed) {
    const inv = getInvDoc(id);
    if (!inv) continue;
    if (inv.stores && typeof inv.stores === "object") {
      const storeMap = new Map();
      for (const s of INVENTORY_STORE_VALUES) {
        const sDoc = inv.stores[s];
        const onHand = Number(sDoc?.onHand) || 0;
        const reserved = Number(sDoc?.reserved) || 0;
        storeMap.set(s, Math.max(0, round3(onHand - reserved)));
      }
      remainingStoreAvailByItem.set(id, storeMap);
    } else {
      const currentStock = Number(inv.currentStock) || 0;
      const reservedStock = Number(inv.reservedStock) || 0;
      remainingLegacyAvailByItem.set(id, Math.max(0, round3(currentStock - reservedStock)));
    }
  }
  for (const old of oldItemMap.values()) {
    const heldQty = round3(old.reservedQuantity);
    if (heldQty <= 0) continue;
    const storeMap = remainingStoreAvailByItem.get(old.inventoryItemId);
    if (storeMap) {
      if (old.storeId && storeMap.has(old.storeId)) {
        storeMap.set(old.storeId, round3(storeMap.get(old.storeId) + heldQty));
      }
    } else if (remainingLegacyAvailByItem.has(old.inventoryItemId)) {
      remainingLegacyAvailByItem.set(
        old.inventoryItemId,
        round3(remainingLegacyAvailByItem.get(old.inventoryItemId) + heldQty)
      );
    }
  }

  const plannedItems = [];
  const plannedMutations = [];
  const processedKeys = new Set();

  // Fail-closed pre-checks:
  // 1. Station authorization against central canStationUseInventoryItem
  // 2. Unit-safe identity: never reuse or delta an old hold whose unit differs from req.unit
  const authConflicts = [...conflicts];
  for (const req of normalizedReqs) {
    const id = req.inventoryItemId;
    const inv = getInvDoc(id);
    const station = req.station || defaultStation || null;

    if (
      inv &&
      station &&
      (Object.prototype.hasOwnProperty.call(inv, "stockGroup") ||
        Object.prototype.hasOwnProperty.call(inv, "stockAccess"))
    ) {
      const targetGroup = stockGroupForStation(station);
      if (!targetGroup || !canStationUseInventoryItem(inv, targetGroup)) {
        const msg = `Cross-station access denied for item ${id}: station ${station} cannot use ${inv.stockGroup || "UNASSIGNED"} (${normalizeStockAccess(inv.stockAccess)})`;
        authConflicts.push(msg);
        unresolved.push(msg);
      }
    }

    const stKey = makeReservationRequirementKey(id, station);
    const exactOldList = oldByItemStation.get(stKey) || [];
    const fallbackOldList =
      exactOldList.length === 0 && station
        ? oldByItemStation.get(makeReservationRequirementKey(id, null)) || []
        : [];
    for (const candidateOld of [...exactOldList, ...fallbackOldList]) {
      if (candidateOld.unit && normalizeUnit(candidateOld.unit) !== normalizeUnit(req.unit)) {
        const msg = `Unit mismatch for item ${id} (${station || "NONE"}): held unit '${candidateOld.unit}' differs from required unit '${req.unit}'`;
        authConflicts.push(msg);
        unresolved.push(msg);
      }
    }
  }

  // If there are unit/station conflicts or authorization failures, fail-closed immediately
  if (authConflicts.length > 0) {
    return {
      status: "INSUFFICIENT_STOCK",
      unresolved: true,
      unresolvedReasons: unresolved,
      conflicts: authConflicts,
      epochIncrement: false,
      nextEpoch: normEpoch,
      nextRevision: normRevision + 1,
      items: (currentItems || []).map((it) => ({ ...it })),
      mutations: [],
      fullyCovered: false,
    };
  }

  // Group normalized requirements by canonical inventoryItemId so multi-station
  // shared items are evaluated all-or-nothing.
  const reqsByItem = new Map();
  for (const req of normalizedReqs) {
    const group = reqsByItem.get(req.inventoryItemId) || [];
    group.push(req);
    reqsByItem.set(req.inventoryItemId, group);
  }

  // 2. Process each canonical InventoryItem
  for (const [id, reqsForItem] of reqsByItem) {
    const inv = getInvDoc(id);
    if (!inv) {
      unresolved.push(`Inventory item ${id} not found in inventory snapshot`);
      continue;
    }

    const isStoresEnabled = inv.stores && typeof inv.stores === "object";
    const isMultiStation = reqsForItem.length > 1;

    // Work on a tentative copy of availability for this canonical item so an
    // all-or-nothing multi-station failure leaves no partial availability mutations.
    const tentativeStoreMap = isStoresEnabled
      ? new Map(remainingStoreAvailByItem.get(id) || [])
      : null;
    let tentativeLegacyAvail = !isStoresEnabled
      ? round3(remainingLegacyAvailByItem.get(id) || 0)
      : 0;

    const tentativeResults = [];
    const tentativeMutations = [];
    let tentativeEpochIncrement = false;
    let anyUnresolvedShortage = false;

    const matchedReqs = [];
    const claimedLegacyKeys = new Set();
    for (const req of reqsForItem) {
      const station = req.station || defaultStation || null;
      const fullKey = makeReservationRequirementKey(id, station, req.unit);
      let oldKey = fullKey;
      let old = oldItemMap.get(fullKey) || null;
      if (!old && station) {
        const legacyNullKey = makeReservationRequirementKey(id, null, req.unit);
        if (
          oldItemMap.has(legacyNullKey) &&
          !processedKeys.has(legacyNullKey) &&
          !claimedLegacyKeys.has(legacyNullKey)
        ) {
          oldKey = legacyNullKey;
          old = oldItemMap.get(legacyNullKey);
          claimedLegacyKeys.add(legacyNullKey);
        }
      }
      // Also support matching legacy old row with missing unit string when req.unit is valid
      if (!old) {
        const candidates = [
          ...(oldByItemStation.get(makeReservationRequirementKey(id, station)) || []),
          ...(station ? oldByItemStation.get(makeReservationRequirementKey(id, null)) || [] : []),
        ];
        const unitless = candidates.find((c) => {
          const k = makeReservationRequirementKey(id, c.consumingStation, null);
          return !c.unit && !processedKeys.has(k) && !claimedLegacyKeys.has(k);
        });
        if (unitless) {
          oldKey = makeReservationRequirementKey(id, unitless.consumingStation, null);
          old = unitless;
          claimedLegacyKeys.add(oldKey);
        }
      }
      matchedReqs.push({ req, station, old, oldKey });
    }

    let multiStationSolution = null;
    if (isStoresEnabled && isMultiStation) {
      multiStationSolution = solveMultiStationStoreAllocation({
        requirements: matchedReqs.map((m) => ({
          station: m.station,
          requiredQuantity: m.req.requiredQuantity,
          currentHoldStore: m.old ? m.old.storeId : null,
        })),
        storeAvailability: tentativeStoreMap,
      });
      if (!multiStationSolution.feasible) {
        anyUnresolvedShortage = true;
      }
    }

    for (let idx = 0; idx < matchedReqs.length; idx++) {
      const { req, station, old, oldKey } = matchedReqs[idx];
      const reqQty = req.requiredQuantity;

      if (isStoresEnabled) {
        const availSnapshotBefore = new Map(tentativeStoreMap);
        let selectedStore;
        let plannedReserved;
        let plannedShortage;

        if (isMultiStation) {
          if (!multiStationSolution?.feasible) {
            selectedStore = preferredStoreForStation(station);
            plannedReserved = 0;
            plannedShortage = reqQty;
            anyUnresolvedShortage = true;
          } else {
            selectedStore = multiStationSolution.assignedStores[idx];
            plannedReserved = reqQty;
            plannedShortage = 0;
          }
        } else {
          const sourcing = resolveSingleStoreSourcing({
            station,
            requiredQuantity: reqQty,
            storeAvailability: tentativeStoreMap,
            currentHoldStore: old ? old.storeId : null,
          });
          selectedStore = sourcing.storeId;
          plannedReserved = sourcing.reservedQuantity;
          plannedShortage = sourcing.shortageQuantity;
        }

        if (plannedShortage > QTY_EPSILON) {
          anyUnresolvedShortage = true;
        }

        if (selectedStore && plannedReserved > 0) {
          const prevStoreAvail = round3(tentativeStoreMap.get(selectedStore) || 0);
          tentativeStoreMap.set(
            selectedStore,
            Math.max(0, round3(prevStoreAvail - plannedReserved))
          );
        }

        const isReallocation =
          old && old.reservedQuantity > 0 && old.storeId && old.storeId !== selectedStore;
        let allocationId;
        let version;

        if (isReallocation) {
          tentativeEpochIncrement = true;
          allocationId = mintAllocationId(orderId, id, normEpoch + 1, station);
          version = 1;

          tentativeMutations.push({
            itemId: id,
            storeId: old.storeId,
            consumingStation: old.consumingStation ?? station ?? null,
            action: "RELEASE",
            quantity: round3(old.reservedQuantity),
            allocationId: old.allocationId,
            version: old.version || 1,
          });
          if (plannedReserved > 0) {
            tentativeMutations.push({
              itemId: id,
              storeId: selectedStore,
              consumingStation: station,
              action: "RESERVE",
              quantity: plannedReserved,
              allocationId,
              version: 1,
            });
          }
        } else {
          const oldReserved = old ? round3(old.reservedQuantity) : 0;
          const delta = round3(plannedReserved - oldReserved);

          if (!old) {
            allocationId = mintAllocationId(orderId, id, normEpoch, station);
            version = 1;
          } else {
            allocationId = old.allocationId || mintAllocationId(orderId, id, normEpoch, station);
            version = delta !== 0 ? (old.version || 1) + 1 : (old.version || 1);
          }

          if (delta > 0) {
            tentativeMutations.push({
              itemId: id,
              storeId: selectedStore,
              consumingStation: station,
              action: "RESERVE",
              quantity: delta,
              allocationId,
              version,
            });
          } else if (delta < 0) {
            tentativeMutations.push({
              itemId: id,
              storeId: selectedStore,
              consumingStation: station,
              action: "RELEASE",
              quantity: Math.abs(delta),
              allocationId,
              version,
            });
          }
        }

        tentativeResults.push({
          req,
          station,
          old,
          oldKey,
          plannedItem: {
            inventoryItemId: id,
            allocationId,
            version,
            storeId: selectedStore,
            consumingStation: station,
            unit: req.unit,
            requiredQuantity: reqQty,
            reservedQuantity: plannedReserved,
            shortageQuantity: plannedShortage,
            availableAtDecision: round3(availSnapshotBefore.get(selectedStore) || 0),
            consumedQuantity: round3(old?.consumedQuantity || 0),
          },
        });
      } else {
        const availForOrder = tentativeLegacyAvail;
        const oldReserved = old ? round3(old.reservedQuantity) : 0;
        const legacyPlan = planCoverage(reqQty, 0, availForOrder);
        const plannedReserved = legacyPlan.reservedQuantity;
        const plannedShortage = legacyPlan.shortageQuantity;
        if (plannedShortage > QTY_EPSILON) {
          anyUnresolvedShortage = true;
        }

        tentativeLegacyAvail = Math.max(0, round3(availForOrder - plannedReserved));

        const delta = round3(plannedReserved - oldReserved);
        const allocationId = old?.allocationId || mintAllocationId(orderId, id, normEpoch, station);
        const version = delta !== 0 ? (old?.version || 1) + 1 : (old?.version || 1);

        if (delta > 0) {
          tentativeMutations.push({
            itemId: id,
            storeId: null,
            consumingStation: station,
            action: "RESERVE",
            quantity: delta,
            allocationId,
            version,
          });
        } else if (delta < 0) {
          tentativeMutations.push({
            itemId: id,
            storeId: null,
            consumingStation: station,
            action: "RELEASE",
            quantity: Math.abs(delta),
            allocationId,
            version,
          });
        }

        tentativeResults.push({
          req,
          station,
          old,
          oldKey,
          plannedItem: {
            inventoryItemId: id,
            allocationId,
            version,
            storeId: null,
            consumingStation: station,
            unit: req.unit,
            requiredQuantity: reqQty,
            reservedQuantity: plannedReserved,
            shortageQuantity: plannedShortage,
            availableAtDecision: availForOrder,
            consumedQuantity: round3(old?.consumedQuantity || 0),
          },
        });
      }
    }

    if (isMultiStation && anyUnresolvedShortage) {
      // All-or-nothing failure for this canonical item:
      // Zero partial new station holds and zero balance mutations for this item.
      hasShortage = true;
      for (const { req, station, old, oldKey } of tentativeResults) {
        processedKeys.add(oldKey);
        const held = old ? round3(old.reservedQuantity) : 0;
        plannedItems.push({
          inventoryItemId: id,
          allocationId: old?.allocationId || mintAllocationId(orderId, id, normEpoch, station),
          version: old?.version || 1,
          storeId: old
            ? old.storeId || null
            : isStoresEnabled
              ? preferredStoreForStation(station)
              : null,
          consumingStation: station,
          unit: req.unit,
          requiredQuantity: req.requiredQuantity,
          reservedQuantity: held,
          shortageQuantity: Math.max(0, round3(req.requiredQuantity - held)),
          availableAtDecision: round3(old?.availableAtDecision || 0),
          consumedQuantity: round3(old?.consumedQuantity || 0),
        });
      }
    } else {
      if (anyUnresolvedShortage) hasShortage = true;
      if (tentativeEpochIncrement) epochIncrement = true;
      if (isStoresEnabled) {
        remainingStoreAvailByItem.set(id, tentativeStoreMap);
      } else {
        remainingLegacyAvailByItem.set(id, tentativeLegacyAvail);
      }
      for (const { oldKey, plannedItem } of tentativeResults) {
        processedKeys.add(oldKey);
        plannedItems.push(plannedItem);
      }
      plannedMutations.push(...tentativeMutations);
    }
  }

  // 3. Process removed items (in oldItemMap but not in new requirements)
  for (const [oldKey, old] of oldItemMap) {
    if (!processedKeys.has(oldKey)) {
      const oldId = old.inventoryItemId;
      const oldQty = round3(old.reservedQuantity);
      if (oldQty > 0) {
        plannedMutations.push({
          itemId: oldId,
          storeId: old.storeId || null,
          consumingStation: old.consumingStation || null,
          action: "RELEASE",
          quantity: oldQty,
          allocationId: old.allocationId,
          version: (old.version || 1) + 1,
        });
      }
      // Retain zeroed item for historical audit trail
      plannedItems.push({
        ...old,
        inventoryItemId: oldId,
        requiredQuantity: 0,
        reservedQuantity: 0,
        shortageQuantity: 0,
      });
    }
  }

  // 4. Deterministic sorting of balance mutations by `${itemId}:${storeId || ""}:${consumingStation || ""}`
  // If same item and store has both RELEASE and RESERVE (e.g. edge adjustments), RELEASE comes first.
  const sortedMutations = [...plannedMutations].sort((a, b) => {
    const keyA = `${String(a.itemId)}:${a.storeId || ""}:${a.consumingStation || ""}`;
    const keyB = `${String(b.itemId)}:${b.storeId || ""}:${b.consumingStation || ""}`;
    const cmp = keyA.localeCompare(keyB);
    if (cmp !== 0) return cmp;
    if (a.action !== b.action) {
      return a.action === "RELEASE" ? -1 : 1;
    }
    return 0;
  });

  const nextEpoch = epochIncrement ? normEpoch + 1 : normEpoch;
  const nextRevision = normRevision + 1;

  let nextStatus;
  if (unresolved.length > 0 || hasShortage) {
    nextStatus = "INSUFFICIENT_STOCK";
  } else if (plannedItems.length === 0 || plannedItems.every((it) => it.requiredQuantity <= QTY_EPSILON)) {
    nextStatus = "NO_INVENTORY";
  } else {
    nextStatus = "RESERVED";
  }

  return {
    status: nextStatus,
    unresolved: unresolved.length > 0,
    unresolvedReasons: unresolved,
    conflicts,
    epochIncrement,
    nextEpoch,
    nextRevision,
    items: plannedItems,
    mutations: sortedMutations,
    fullyCovered: unresolved.length === 0 && !hasShortage,
  };
}
