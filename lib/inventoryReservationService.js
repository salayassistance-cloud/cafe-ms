// inventoryReservationService.js — Phase 1 inventory hardening.
//
// PRE-PREPARATION INVENTORY GATE (Stock Policy A)
//
// Physical stock              -> InventoryItem.currentStock
// Held for active orders      -> InventoryItem.reservedStock
// Sellable now                -> currentStock - reservedStock
// Insufficient stock          -> InventoryReservation.status INSUFFICIENT_STOCK
//                                (blocks preparation AND payment; never negative)
// Actual consumption          -> StockMovement reason SaleDeduction at FIRST
//                                preparation start (payment is idempotent
//                                fallback for legacy direct settlement)
// Post-preparation cancellation -> reservation void + SaleDeduction reclassified
//                                to Waste; stock is never restored
//
// Design guarantees:
//  * A reservation is one document per order (unique orderId) and is idempotent.
//  * All hold changes are atomic conditional updates inside a MongoDB session.
//    A read followed by an unconditional decrement is never used.
//  * Shortage is never represented as negative currentStock.
//  * There is no Manager shortage override. A shortage blocks preparation and
//    payment; stock must become available (or the order edited) first.
//  * Cancellation before preparation releases holds exactly once.
//  * Cancellation after preparation never restores consumed stock; it records
//    an auditable void/waste instead.
//  * Consumption is claimed once, so preparation retries and payment retries
//    cannot deduct stock twice.
//  * No dependencies and no production database access at import time.

import mongoose from "mongoose";
import { getInventoryReservationModel } from "@/lib/models/InventoryReservation";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { createInventoryAudit } from "@/lib/inventoryAuditService";
import { prepareInventoryDeduction } from "@/lib/inventoryDeductionService";
import {
  QTY_EPSILON,
  round3,
  sameUnit,
  availableOf,
  planCoverage,
  hasConsumedStock,
  releasePlan,
  consumptionPlan,
  buildRequirementFingerprint,
  buildShortageFingerprint,
  resolveSingleStoreSourcing,
  mintAllocationId,
  buildAllocationFingerprint,
  buildOperationFingerprint,
  normalizeAndMergeRequirements,
  makeReservationRequirementKey,
  planReconciliation,
} from "@/lib/inventoryReservationRules";
import {
  canStationUseInventoryItem,
  normalizeStockAccess,
  stockGroupForStation,
} from "@/lib/inventoryCategories";
import { reserveStock, releaseStock, consumeReservedStock } from "@/lib/inventoryBalanceWriter";
import { isInventoryStore } from "@/lib/inventoryStores";
import { convertRequirementToStockUnit, mergeRequirements } from "@/lib/inventoryRequirementConversion";
import { validateInventoryUnit } from "@/lib/inventoryUnitGuard";
import { runInTransaction as runSharedTransaction } from "@/lib/transactionRunner";
import {
  normalizeStation,
  stationFromOrderLineType,
  isKnownStation,
  buildSaleDeductionIdempotencyKey,
} from "@/lib/menuStation";

export { buildRequirementFingerprint, buildShortageFingerprint };

// OBS-1: a reservation in an in-flight or terminal state belongs to the
// consumption/void path. Reconciliation must never rewrite it, and the guard
// must hold even if consumption claims the status between the read and the
// write — so the same canonical list feeds both the read-side guards and the
// atomic write predicate below.
export const IMMUTABLE_RESERVATION_STATUSES = Object.freeze([
  "CONSUMING",
  "CONSUMED",
  "RELEASED",
]);

export function canReconcileReservation(status) {
  return !IMMUTABLE_RESERVATION_STATUSES.includes(status);
}

// Atomic predicate for the reconciliation write. Built from the canonical list
// so a stale snapshot can never overwrite a newer immutable status.
export function buildReconcileWriteFilter(reservationId) {
  return { _id: reservationId, status: { $nin: IMMUTABLE_RESERVATION_STATUSES } };
}

export class InventoryReservationError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.name = "InventoryReservationError";
    this.status = status;
    if (code) this.code = code;
  }
}

function toOid(value) {
  const s = String(value || "").trim();
  return s && mongoose.isValidObjectId(s) ? new mongoose.Types.ObjectId(s) : null;
}

function orderIdOf(order) {
  const oid = toOid(order?._id || order?.id);
  if (!oid) throw new InventoryReservationError("Order id is required", 400);
  return oid;
}

// Phase 2.3 runner extracted to lib/transactionRunner.js (single retry policy
// shared with Recipe writes and InventoryItem unit changes). This wrapper keeps
// the reservation layer's typed TRANSACTIONS_UNAVAILABLE 503 contract; the
// retry classification and bounds are unchanged.
async function runInTransaction(conn, fn) {
  return runSharedTransaction(conn, fn, {
    makeUnavailableError: (message, status, code) =>
      new InventoryReservationError(message, status, code),
  });
}

// Helper to extract authoritative preparation station provenance from the Order document.
// Maps each inventoryItemId to its originating station (KITCHEN, BARISTA, HOT_DRINK, etc.)
// If an item is required by multiple conflicting stations, records the conflict so the
// reservation fails closed rather than inventing an arbitrary station or allocation identity.
// WP-2E: classify a single order line's authoritative station provenance.
//   1. An explicit persisted `line.station` wins. If it is present but invalid,
//      provenance is INVALID -> caller fails closed (never guesses).
//   2. Order-level `order.station`, if present, is used when the line has no
//      explicit station; invalid order-level station fails closed. NOTE:
//      `OrderSchema` does NOT define an order-level `station` field and the app
//      never writes one; strict hydration strips it on `Order` documents. This
//      is a defensive read for raw/`.lean()`/legacy documents only, not a
//      schema-persisted production legacy path. Canonical per-line `station`
//      (WP-2E) and supported legacy `type` are the real compatibility paths.
//   3. Otherwise a supported legacy `line.type` -> station mapping applies
//      (FOOD->KITCHEN, DRINK->BARISTA, HOT_DRINK->HOT_DRINK) ONLY when no
//      explicit station exists; unknown types are ambiguous.
//   4. Otherwise no provenance -> caller fails closed.
// Client-supplied station overrides are never an input here.
function classifyLineStation(line, orderStation) {
  const rawLine = line?.station;
  if (rawLine != null && String(rawLine).trim() !== "") {
    const s = String(rawLine).trim().toUpperCase();
    if (isKnownStation(s)) return { ok: true, station: s };
    return { ok: false, station: null, invalid: true };
  }
  if (orderStation != null && String(orderStation).trim() !== "") {
    const s = String(orderStation).trim().toUpperCase();
    if (isKnownStation(s)) return { ok: true, station: s };
    return { ok: false, station: null, invalid: true };
  }
  const legacy = stationFromOrderLineType(line?.type);
  if (legacy) return { ok: true, station: legacy };
  return { ok: false, station: null, invalid: false };
}

async function extractStationMapFromOrder(conn, order) {
  const stationMap = new Map();
  const orderStation = order?.station || null;
  const unresolved = [];

  const recipeMap = new Map();
  if (order?.inventoryRecipeSnapshot?.recipes) {
    for (const r of order.inventoryRecipeSnapshot.recipes) {
      if (r?.menuItemId) {
        recipeMap.set(String(r.menuItemId), r.ingredients || []);
      }
    }
  }

  const items = Array.isArray(order?.items) ? order.items : [];
  const candidateMenuIds = [];

  for (const line of items) {
    if (line?.cancelled === true) continue;
    const rawMenuId = line?.itemId ?? line?._id ?? line?.menuItemId;
    if (rawMenuId) {
      const menuIdStr = String(rawMenuId);
      if (!recipeMap.has(menuIdStr)) candidateMenuIds.push(menuIdStr);
    }
  }

  if (candidateMenuIds.length > 0 && conn) {
    try {
      const { getRecipeModel } = await import("@/lib/models/Recipe");
      const Recipe = getRecipeModel(conn);
      const liveRecipes = await Recipe.find({ menuItemId: { $in: candidateMenuIds } }).lean();
      for (const r of liveRecipes) {
        if (r?.menuItemId) {
          recipeMap.set(String(r.menuItemId), r.ingredients || []);
        }
      }
    } catch {
      // Stub connections in DB-free unit tests may not have Recipe model
    }
  }

  for (const line of items) {
    if (line?.cancelled === true) continue;
    const classified = classifyLineStation(line, orderStation);
    const rawMenuId = line?.itemId ?? line?._id ?? line?.menuItemId;
    const menuIdStr = rawMenuId ? String(rawMenuId) : "";

    // Collect recipe inventory ids (attributed to line's prep station) and
    // ExtraItem component ids (attributed to component's consumingStation when
    // present, falling back to line's station for legacy components).
    const ings = recipeMap.get(menuIdStr) || [];
    if (ings.length > 0 && !classified.ok) {
      const kind = classified.invalid ? "invalid" : "missing";
      const reason = `${kind} station provenance for order line referencing inventory — requirement unresolved`;
      if (!unresolved.includes(reason)) unresolved.push(reason);
    }
    for (const ing of ings) {
      const invId = String(ing?.inventoryItemId || "").trim();
      if (!invId) continue;
      let set = stationMap.get(invId);
      if (!set) {
        set = new Set();
        stationMap.set(invId, set);
      }
      if (classified.ok && classified.station) set.add(classified.station);
    }

    const comps = Array.isArray(line?.components) ? line.components : [];
    for (const comp of comps) {
      if (!comp || comp.kind !== "PRICED_COMPONENT") continue;
      const invId = String(comp.inventoryItemId ?? comp.inventoryId ?? "").trim();
      if (!invId) continue;
      const compStation = normalizeStation(comp.consumingStation) || (classified.ok ? classified.station : null);
      if (!compStation) {
        const kind = classified.invalid ? "invalid" : "missing";
        const reason = `${kind} station provenance for order line referencing inventory — requirement unresolved`;
        if (!unresolved.includes(reason)) unresolved.push(reason);
      }
      let set = stationMap.get(invId);
      if (!set) {
        set = new Set();
        stationMap.set(invId, set);
      }
      if (compStation) set.add(compStation);
    }
  }

  return { stationMap, unresolved };
}

// Calculate recipe-linked requirements (read-only). Cancelled lines, NOTE
// components and recipe-less items never reserve stock. `unresolved` carries
// required recipe rows that could not be extracted safely (missing link,
// quantity, or unit) so the reservation fails closed instead of becoming a
// payable NO_INVENTORY. Exported for DB-free regression tests.
export async function calculateRawRequirements(conn, order) {
  const plan = await prepareInventoryDeduction(order, { connection: conn });
  const warnings = Array.isArray(plan.warnings) ? [...plan.warnings] : [];
  const unresolved = Array.isArray(plan.unresolved) ? [...plan.unresolved] : [];

  const { stationMap, unresolved: stationProblems } = await extractStationMapFromOrder(conn, order);
  for (const problem of stationProblems) {
    warnings.push(problem);
    if (!unresolved.includes(problem)) unresolved.push(problem);
  }
  const defaultStation = normalizeStation(order?.station) || null;

  const sourceRows = Array.isArray(plan.stationIngredients)
    ? plan.stationIngredients
    : Array.isArray(plan.ingredients)
      ? plan.ingredients
      : [];

  const requirements = [];
  for (const it of sourceRows) {
    const invId = String(it.inventoryItemId || "");
    const unit = String(it.unit || "").trim();
    const requiredQuantity = round3(it.quantity);
    if (!invId || requiredQuantity <= 0) continue;

    let station =
      it.consumingStation && isKnownStation(it.consumingStation)
        ? String(it.consumingStation).trim().toUpperCase()
        : null;
    let conflicted = false;

    if (!station && !Array.isArray(plan.stationIngredients)) {
      const stations = stationMap.get(invId);
      station = defaultStation;
      if (stations && stations.size === 1) {
        station = [...stations][0];
      } else if (stations && stations.size > 1) {
        const stationList = [...stations].sort().join(", ");
        const reason = `Conflicting station requirements for inventory item ${invId} (${stationList}) — requirement unresolved`;
        warnings.push(reason);
        unresolved.push(reason);
        station = null;
        conflicted = true;
      }
    }

    // WP-2E: a tracked inventory requirement with no resolvable, valid station
    // provenance fails closed; never silently substitute MAIN.
    if (!station && !conflicted) {
      const reason = `No station provenance for inventory item ${invId} — requirement unresolved`;
      warnings.push(reason);
      if (!unresolved.includes(reason)) unresolved.push(reason);
      continue;
    }

    requirements.push({
      inventoryItemId: invId,
      unit,
      requiredQuantity,
      station,
    });
  }

  return {
    warnings,
    unresolved,
    requirements,
  };
}

// Validate every requirement against the live InventoryItem documents.
// Invalid references and unit mismatches are explicit warnings and never
// fabricate a deduction. They do not block unrelated (valid) items, but they
// are also recorded in `unresolved`: a required recipe ingredient that cannot
// be validated must fail closed instead of disappearing into a payable
// NO_INVENTORY. A truly untracked item produces no requirement at all and is
// therefore never marked unresolved.
//
// `unresolved` is a seed from requirement extraction (malformed recipe rows).
// Every caller must pass it; the seed survives even when the requirement list
// is empty. Exported for DB-free regression tests.
export async function validateRequirements(
  conn,
  requirements,
  { session = null, unresolved: seededUnresolved = [] } = {}
) {
  const warnings = [];
  const unresolved = Array.isArray(seededUnresolved) ? [...seededUnresolved] : [];
  if (!requirements.length) return { items: [], inventory: new Map(), warnings, unresolved };
  const InventoryItem = getInventoryItemModel(conn);
  const ids = [...new Set(requirements.map((it) => it.inventoryItemId))].filter((id) =>
    mongoose.isValidObjectId(id)
  );
  let query = InventoryItem.find({ _id: { $in: ids } }).select(
    "_id name unit stockGroup stockAccess currentStock reservedStock stores cost"
  );
  if (session) query = query.session(session);
  const docs = await query.lean();
  const inventory = new Map(docs.map((d) => [String(d._id), d]));

  const items = [];
  for (const req of requirements) {
    const doc = inventory.get(req.inventoryItemId);
    if (!doc) {
      const warning = `Inventory item ${req.inventoryItemId} referenced by recipe was not found — no reservation`;
      warnings.push(warning);
      unresolved.push(warning);
      continue;
    }
    const invUnit = String(doc.unit || "").trim();
    if (!sameUnit(invUnit, req.unit)) {
      // Units differ. Convert exactly into the item's stock unit, or fail
      // closed. V1's three-decimal precision is enforced inside the helper
      // before any rounding can happen; nothing is ever rounded into range.
      const conversion = convertRequirementToStockUnit(
        req.requiredQuantity,
        req.unit,
        invUnit
      );
      if (!conversion.ok) {
        const warning = `Unit mismatch for inventory item ${req.inventoryItemId}: recipe ${req.unit}, inventory ${invUnit || "(missing)"} — no reservation (${conversion.code})`;
        warnings.push(warning);
        unresolved.push(warning);
        continue;
      }
      items.push({
        inventoryItemId: req.inventoryItemId,
        unit: invUnit,
        requiredQuantity: conversion.quantity,
        station: req.station || null,
      });
      continue;
    }
    // Identical unit text keeps the existing V1 semantics — but only for an
    // approved unit. cup/cup or bottle/bottle must not silently pass just
    // because both free-text values happen to match.
    const unitCheck = validateInventoryUnit(invUnit || req.unit, "inventory unit");
    if (!unitCheck.ok) {
      const warning = `Unsupported inventory unit for item ${req.inventoryItemId}: recipe ${req.unit}, inventory ${invUnit || "(missing)"} — no reservation (${unitCheck.code})`;
      warnings.push(warning);
      unresolved.push(warning);
      continue;
    }
    items.push({
      inventoryItemId: req.inventoryItemId,
      unit: invUnit || req.unit,
      requiredQuantity: round3(req.requiredQuantity),
      station: req.station || null,
    });
  }

  // Enforce central station eligibility (OWN_STATION vs SHARED) at the reservation
  // boundary, and merge deterministically by (inventoryItemId, unit, station).
  const eligibleItems = [];
  for (const it of items) {
    const doc = inventory.get(it.inventoryItemId);
    if (
      it.station &&
      doc &&
      (Object.prototype.hasOwnProperty.call(doc, "stockGroup") ||
        Object.prototype.hasOwnProperty.call(doc, "stockAccess"))
    ) {
      const targetGroup = stockGroupForStation(it.station);
      if (!targetGroup || !canStationUseInventoryItem(doc, targetGroup)) {
        const reason = `Station ${it.station} is not authorized to use inventory item ${it.inventoryItemId} (stockGroup: ${doc.stockGroup || "UNASSIGNED"}, stockAccess: ${normalizeStockAccess(doc.stockAccess)})`;
        warnings.push(reason);
        unresolved.push(reason);
        continue;
      }
    }
    eligibleItems.push(it);
  }

  const merged = normalizeAndMergeRequirements(eligibleItems);
  for (const reason of merged.unresolved) {
    warnings.push(reason);
    if (!unresolved.includes(reason)) unresolved.push(reason);
  }
  return { items: merged.items, inventory, warnings, unresolved };
}

function itemsFromReservation(reservation) {
  return (Array.isArray(reservation?.items) ? reservation.items : []).map((it) => ({
    inventoryItemId: String(it.inventoryItemId),
    unit: String(it.unit || ""),
    requiredQuantity: round3(it.requiredQuantity),
    reservedQuantity: round3(it.reservedQuantity),
    shortageQuantity: round3(it.shortageQuantity),
    availableAtDecision: round3(it.availableAtDecision),
    consumedQuantity: round3(it.consumedQuantity),
  }));
}

function summarize(reservation) {
  if (!reservation) return null;
  const doc = typeof reservation.toObject === "function" ? reservation.toObject() : reservation;
  const items = itemsFromReservation(doc);
  return {
    reservationId: doc._id ? String(doc._id) : null,
    orderId: doc.orderId ? String(doc.orderId) : null,
    orderNumber: doc.orderNumber || null,
    status: doc.status,
    items,
    warnings: Array.isArray(doc.warnings) ? doc.warnings : [],
    unresolved: doc.unresolved === true,
    requirementFingerprint: doc.requirementFingerprint || null,
    shortageFingerprint: doc.shortageFingerprint || null,
    approval: doc.approval
      ? {
          managerId: doc.approval.managerId ? String(doc.approval.managerId) : null,
          approvedAt: doc.approval.approvedAt ? new Date(doc.approval.approvedAt).toISOString() : null,
          reason: doc.approval.reason || null,
          requirementFingerprint: doc.approval.requirementFingerprint || null,
          shortageFingerprint: doc.approval.shortageFingerprint || null,
          shortages: (doc.approval.shortages || []).map((s) => ({
            inventoryItemId: String(s.inventoryItemId),
            unit: s.unit,
            requiredQuantity: Number(s.requiredQuantity) || 0,
            availableQuantity: Number(s.availableQuantity) || 0,
            shortageQuantity: Number(s.shortageQuantity) || 0,
          })),
        }
      : null,
    decisionAt: doc.decisionAt ? new Date(doc.decisionAt).toISOString() : null,
    consumedAt: doc.consumedAt ? new Date(doc.consumedAt).toISOString() : null,
    consumedBy: doc.consumedBy ? String(doc.consumedBy) : null,
    consumedTrigger: doc.consumedTrigger || null,
    releasedAt: doc.releasedAt ? new Date(doc.releasedAt).toISOString() : null,
    releaseReason: doc.releaseReason || null,
    voidedAt: doc.voidedAt ? new Date(doc.voidedAt).toISOString() : null,
    voidReason: doc.voidReason || null,
    voidedBy: doc.voidedBy ? String(doc.voidedBy) : null,
    voids: (doc.voids || []).map((v) => ({
      at: v.at ? new Date(v.at).toISOString() : null,
      by: v.by ? String(v.by) : null,
      reason: v.reason || null,
      phase: v.phase || null,
      source: v.source || null,
      lineId: v.lineId ? String(v.lineId) : null,
      station: v.station || null,
      items: (v.items || []).map((it) => ({
        inventoryItemId: String(it.inventoryItemId),
        unit: it.unit || "",
        quantity: Number(it.quantity) || 0,
      })),
    })),
    hasShortage: items.some((it) => it.shortageQuantity > QTY_EPSILON),
  };
}

export { summarize as serializeInventoryReservation };

async function createNoInventoryReservation(conn, order, warnings, { blocked = false, session = null } = {}) {
  const Reservation = getInventoryReservationModel(conn);
  const orderId = orderIdOf(order);
  const now = new Date();
  const requirementFingerprint = buildRequirementFingerprint(orderId, []);
  // An unresolved requirement is NOT the same as a legitimately untracked
  // order: it must block preparation/payment. Reusing INSUFFICIENT_STOCK keeps
  // the existing blocking state contract; `unresolved` records why.
  const status = blocked ? "INSUFFICIENT_STOCK" : "NO_INVENTORY";
  try {
    return await Reservation.findOneAndUpdate(
      { orderId },
      {
        $setOnInsert: {
          orderId,
          orderNumber: order.orderNumber || null,
          status,
          items: [],
          warnings: warnings.slice(0, 50),
          unresolved: blocked,
          requirementFingerprint,
          shortageFingerprint: buildShortageFingerprint(requirementFingerprint, []),
          decisionAt: now,
        },
      },
      {
        upsert: true,
        returnDocument: "after",
        setDefaultsOnInsert: true,
        ...(session ? { session } : {}),
      }
    ).lean();
  } catch (err) {
    if (err?.code === 11000) {
      let query = Reservation.findOne({ orderId });
      if (session) query = query.session(session);
      return query.lean();
    }
    throw err;
  }
}

// Idempotently create the pre-preparation reservation for an order.
// Safe to call from order creation, the preparation gate and payment fallback.
export async function ensureOrderInventoryReservation(conn, order, { session = null } = {}) {
  if (!conn) throw new InventoryReservationError("Database connection is required", 503);
  const orderId = orderIdOf(order);
  const Reservation = getInventoryReservationModel(conn);

  let existingQuery = Reservation.findOne({ orderId });
  if (session) existingQuery = existingQuery.session(session);
  const existing = await existingQuery.lean();
  if (existing) return existing;

  const raw = await calculateRawRequirements(conn, order);
  const validated = await validateRequirements(conn, raw.requirements, { session, unresolved: raw.unresolved });
  const warnings = [...raw.warnings, ...validated.warnings].slice(0, 50);
  const unresolved = validated.unresolved;

  if (validated.items.length === 0) {
    return createNoInventoryReservation(conn, order, warnings, {
      blocked: unresolved.length > 0,
      session,
    });
  }

  const requirementFingerprint = buildRequirementFingerprint(orderId, validated.items);
  const runWithSession = (fn) => (session ? fn(session) : runInTransaction(conn, fn));

  try {
    return await runWithSession(async (activeSession) => {
      const current = await Reservation.findOne({ orderId }).session(activeSession).lean();
      if (current) return current;

      // Re-validate inside the transaction so availability is transaction-consistent.
      const live = await validateRequirements(conn, raw.requirements, {
        session: activeSession,
        unresolved: raw.unresolved,
      });
      if (live.items.length === 0) {
        const blocked = live.unresolved.length > 0;
        const [doc] = await Reservation.create(
          [
            {
              orderId,
              orderNumber: order.orderNumber || null,
              status: blocked ? "INSUFFICIENT_STOCK" : "NO_INVENTORY",
              items: [],
              warnings: warnings.slice(0, 50),
              unresolved: blocked,
              requirementFingerprint: buildRequirementFingerprint(orderId, []),
              shortageFingerprint: buildShortageFingerprint(
                buildRequirementFingerprint(orderId, []),
                []
              ),
              decisionAt: new Date(),
            },
          ],
          { session: activeSession }
        );
        return doc ? doc.toObject?.() || doc : null;
      }

      const InventoryItem = getInventoryItemModel(conn);
      const now = new Date();
      // WP-3.2 Store-Aware Sourcing & Reservation Gateway Integration:
      // Resolve sourcing for each required item using resolveSingleStoreSourcing.
      // Sourcing rules:
      //   - Preferred store from line station (or order.station / null fallback)
      //   - Alternative store if capable of covering full demand independently
      //   - If neither covers full demand, partial hold placed ONLY in preferred store
      //   - Zero splitting across multiple stores
      const defaultStation = order?.station || null;
      // Delegate initial allocation planning to planReconciliation so initial
      // reservation and reconciliation share identical all-or-nothing multi-station
      // availability, Policy A store sourcing, and unit-safe identity rules.
      const initialPlan = planReconciliation({
        orderId,
        currentEpoch: 1,
        currentRevision: 1,
        currentItems: [],
        newRequirements: live.items,
        inventorySnapshots: live.inventory,
        defaultStation,
      });

      const items = initialPlan.items.map((it) => ({
        inventoryItemId: new mongoose.Types.ObjectId(it.inventoryItemId),
        allocationId: it.allocationId,
        version: it.version,
        storeId: it.storeId || null,
        consumingStation: it.consumingStation || null,
        unit: it.unit,
        requiredQuantity: it.requiredQuantity,
        reservedQuantity: it.reservedQuantity,
        shortageQuantity: it.shortageQuantity,
        availableAtDecision: it.availableAtDecision,
        consumedQuantity: 0,
      }));

      const fullyReserved =
        live.unresolved.length === 0 &&
        !initialPlan.unresolved &&
        items.every((it) => it.shortageQuantity <= QTY_EPSILON);

      // Deterministic lexicographical sorting of reservation updates by itemId:storeId:consumingStation
      // to minimize cross-transaction database deadlocks.
      const sortedHoldItems =
        live.unresolved.length > 0 || initialPlan.unresolved
          ? []
          : [...items]
              .filter((it) => it.reservedQuantity > 0)
              .sort((a, b) =>
                `${String(a.inventoryItemId)}:${a.storeId || ""}:${a.consumingStation || ""}`.localeCompare(
                  `${String(b.inventoryItemId)}:${b.storeId || ""}:${b.consumingStation || ""}`
                )
              );

      const operations = [];

      for (const it of sortedHoldItems) {
        // Execute atomic balance hold through the canonical gateway
        await reserveStock(conn, {
          itemId: it.inventoryItemId,
          storeId: it.storeId,
          quantity: it.reservedQuantity,
          session: activeSession,
        });

        // Record immutable operation evidence
        const opId = `OP:RESERVE:${String(orderId)}:${it.allocationId}:1`;
        const fingerprint = buildOperationFingerprint({
          opId,
          type: "RESERVE",
          orderId,
          allocationId: it.allocationId,
          version: 1,
          inventoryItemId: it.inventoryItemId,
          storeId: it.storeId,
          quantity: it.reservedQuantity,
        });

        operations.push({
          opId,
          type: "RESERVE",
          allocationId: it.allocationId,
          version: 1,
          inventoryItemId: it.inventoryItemId,
          storeId: it.storeId,
          consumingStation: it.consumingStation || null,
          quantity: it.reservedQuantity,
          fingerprint,
          at: now,
        });
      }

      const status = fullyReserved ? "RESERVED" : "INSUFFICIENT_STOCK";
      const requirementFp = buildRequirementFingerprint(orderId, items);
      const allocationFp = buildAllocationFingerprint(orderId, items, 1);
      const shortageFp = buildShortageFingerprint(requirementFp, items);

      const [doc] = await Reservation.create(
        [
          {
            orderId,
            orderNumber: order.orderNumber || null,
            status,
            reservationRevision: 1,
            allocationEpoch: 1,
            items,
            operations,
            warnings: [...warnings, ...live.warnings].slice(0, 50),
            unresolved: live.unresolved.length > 0,
            requirementFingerprint: requirementFp,
            allocationFingerprint: allocationFp,
            shortageFingerprint: shortageFp,
            decisionAt: now,
          },
        ],
          { session: activeSession }
        );
      return doc ? doc.toObject?.() || doc : null;
    });
  } catch (err) {
    if (err?.code === 11000) {
      let racedQuery = Reservation.findOne({ orderId });
      if (session) racedQuery = racedQuery.session(session);
      const raced = await racedQuery.lean();
      if (raced) return raced;
    }
    throw err;
  }
}

// Recompute requirements and adjust the hold. Used after edit/cancel operations
// and by the preparation gate (self-healing if a hook was missed).
export async function reconcileOrderInventory(conn, order, { session = null } = {}) {
  const orderId = orderIdOf(order);
  const Reservation = getInventoryReservationModel(conn);
  let resQuery = Reservation.findOne({ orderId });
  if (session) resQuery = resQuery.session(session);
  let reservation = await resQuery.lean();
  if (!reservation) reservation = await ensureOrderInventoryReservation(conn, order, { session });
  if (!reservation) return null;
  if (!canReconcileReservation(reservation.status)) return reservation;

  const raw = await calculateRawRequirements(conn, order);
  const validated = await validateRequirements(conn, raw.requirements, { session, unresolved: raw.unresolved });
  const newRequirementFp = buildRequirementFingerprint(orderId, validated.items);

  // Fast no-op for stable reservations. Historical APPROVED reservations are
  // also left untouched while their requirement is unchanged so old orders
  // remain readable/reportable; they are never re-created by new code.
  // Require valid allocation fingerprint and structural store bindings to allow fast-path.
  if (
    ["RESERVED", "APPROVED", "NO_INVENTORY"].includes(reservation.status) &&
    reservation.requirementFingerprint === newRequirementFp &&
    validated.unresolved.length === 0 &&
    Boolean(reservation.allocationFingerprint) &&
    (reservation.items || []).every((it) => it.allocationId)
  ) {
    return reservation;
  }

  const runWithSession = (fn) => (session ? fn(session) : runInTransaction(conn, fn));

  return runWithSession(async (activeSession) => {
    const current = await Reservation.findOne({ orderId }).session(activeSession).lean();
    if (!current) {
      throw new InventoryReservationError("Reservation disappeared", 409, "RESERVATION_CONFLICT");
    }
    if (!canReconcileReservation(current.status)) return current;

    const orderStation = normalizeStation(order?.station) || null;

    // Re-validate inside the transaction so requirements and item inventory are transaction-consistent
    const live = await validateRequirements(conn, raw.requirements, {
      session: activeSession,
      unresolved: raw.unresolved,
    });

    // Preserve station-scoped requirements from live validation
    const enrichedRequirements = live.items.map((it) => ({
      inventoryItemId: it.inventoryItemId,
      unit: it.unit,
      requiredQuantity: it.requiredQuantity,
      station: it.station || orderStation || null,
    }));

    // Load InventoryItems for all required items + all previously held items inside session
    const allItemIds = new Set();
    for (const it of live.items) allItemIds.add(String(it.inventoryItemId));
    for (const it of current.items || []) allItemIds.add(String(it.inventoryItemId));

    const InventoryItem = getInventoryItemModel(conn);
    const itemDocs = await InventoryItem.find({ _id: { $in: Array.from(allItemIds) } }).session(activeSession).lean();
    const inventorySnapshots = new Map();
    for (const doc of itemDocs) {
      inventorySnapshots.set(String(doc._id), doc);
    }

    // Call pure reconciliation planner
    const plan = planReconciliation({
      orderId,
      currentEpoch: current.allocationEpoch || 1,
      currentRevision: current.reservationRevision || 1,
      currentItems: current.items || [],
      newRequirements: enrichedRequirements,
      inventorySnapshots,
      defaultStation: orderStation,
    });

    // If cross-station authorization/unit conflict was detected by validation or planner, fail closed with zero mutations
    const hasCrossStationConflict =
      (plan.conflicts && plan.conflicts.length > 0) || live.unresolved.length > 0;
    const finalUnresolved = hasCrossStationConflict || plan.unresolved || live.unresolved.length > 0;
    const nextStatus = finalUnresolved ? "INSUFFICIENT_STOCK" : plan.status;
    const mutationsToExecute = hasCrossStationConflict ? [] : plan.mutations;

    // Validate planner mutations before proceeding
    for (const m of mutationsToExecute) {
      if (!["RESERVE", "RELEASE"].includes(m.action)) {
        throw new InventoryReservationError(`Invalid planner mutation action: ${m.action}`, 500, "INVALID_PLAN");
      }
      if (!Number.isFinite(m.quantity) || m.quantity <= 0) {
        throw new InventoryReservationError(`Invalid planner mutation quantity: ${m.quantity}`, 500, "INVALID_PLAN");
      }
      if (!m.itemId) {
        throw new InventoryReservationError("Missing itemId in planner mutation", 500, "INVALID_PLAN");
      }
    }

    // F-02: Build operation ledger entries and determine mutations to dispatch.
    // An operation ID with matching fingerprint is skipped from BOTH ledger append AND gateway execution.
    // An operation ID with conflicting fingerprint throws OPERATION_EVIDENCE_CONFLICT.
    const now = new Date();
    const operationsToAppend = [];
    const mutationsToDispatch = [];
    const currentOps = current.operations || [];

    for (const m of mutationsToExecute) {
      const opId = `OP:${m.action}:${String(orderId)}:${m.allocationId}:${m.version}`;

      const existingOp = currentOps.find((op) => op.opId === opId);
      const fingerprint = buildOperationFingerprint({
        opId,
        type: m.action,
        orderId,
        allocationId: m.allocationId,
        version: m.version,
        inventoryItemId: m.itemId,
        storeId: m.storeId || null,
        quantity: m.quantity,
      });

      if (existingOp) {
        if (existingOp.fingerprint && existingOp.fingerprint !== fingerprint) {
          throw new InventoryReservationError(
            `Contradictory operation evidence for opId ${opId}`,
            409,
            "OPERATION_EVIDENCE_CONFLICT"
          );
        }
        // Matching evidence exists; idempotent skip for both ledger append and gateway execution
        continue;
      }

      operationsToAppend.push({
        opId,
        type: m.action,
        allocationId: m.allocationId,
        version: m.version,
        inventoryItemId: m.itemId,
        storeId: m.storeId || null,
        consumingStation: m.consumingStation || null,
        quantity: m.quantity,
        fingerprint,
        at: now,
        createdAt: now, // Dual timestamp compatibility (WP-3.4.1 F-01)
      });

      mutationsToDispatch.push(m);
    }

    // F-01: When cross-station conflict is detected, preserve the existing reservation items and allocation
    // evidence in their entirety (never zero out held quantities or re-interpret held items as removed).
    const itemsSource = hasCrossStationConflict ? (current.items || []) : plan.items;
    const finalItems = itemsSource.map((it) => ({
      inventoryItemId: new mongoose.Types.ObjectId(it.inventoryItemId),
      allocationId: it.allocationId,
      version: it.version,
      storeId: it.storeId || null,
      consumingStation: it.consumingStation || null,
      unit: it.unit,
      requiredQuantity: it.requiredQuantity,
      reservedQuantity: it.reservedQuantity,
      shortageQuantity: it.shortageQuantity,
      availableAtDecision: it.availableAtDecision,
      consumedQuantity: it.consumedQuantity || 0,
    }));

    const nextEpoch = hasCrossStationConflict ? (current.allocationEpoch || 1) : plan.nextEpoch;
    const requirementFp = buildRequirementFingerprint(orderId, finalItems);
    const allocationFp = buildAllocationFingerprint(orderId, finalItems, nextEpoch);
    const shortageFp = buildShortageFingerprint(requirementFp, finalItems);

    // Conditional CAS update on Reservation:
    // Guarantees reservationRevision is exact and status has not changed to an immutable state
    const currentRevision = typeof current.reservationRevision === "number" ? current.reservationRevision : 1;
    const casFilter = {
      _id: current._id,
      reservationRevision: currentRevision,
      status: { $nin: IMMUTABLE_RESERVATION_STATUSES },
    };

    const updateDoc = {
      $set: {
        status: nextStatus,
        items: finalItems,
        allocationEpoch: nextEpoch,
        warnings: [...raw.warnings, ...live.warnings, ...(plan.conflicts || [])].slice(0, 50),
        unresolved: finalUnresolved,
        requirementFingerprint: requirementFp,
        allocationFingerprint: allocationFp,
        shortageFingerprint: shortageFp,
        decisionAt: now,
        approval: null,
      },
      $inc: { reservationRevision: 1 },
    };

    if (operationsToAppend.length > 0) {
      updateDoc.$push = { operations: { $each: operationsToAppend } };
    }

    const updated = await Reservation.findOneAndUpdate(
      casFilter,
      updateDoc,
      { session: activeSession, returnDocument: "after" }
    ).lean();

    if (!updated) {
      throw new InventoryReservationError(
        "Reservation changed during reconciliation",
        409,
        "RESERVATION_CONFLICT"
      );
    }

    // Execute canonical gateway mutations in pre-sorted order using the active session.
    // mutationsToDispatch contains only newly staged mutations not already present in current.operations.
    // If cross-station conflict occurred, mutationsToDispatch is empty (zero balance mutations).
    for (const m of mutationsToDispatch) {
      if (m.action === "RELEASE") {
        await releaseStock(conn, {
          itemId: m.itemId,
          storeId: m.storeId || null,
          quantity: m.quantity,
          session: activeSession,
        });
      } else if (m.action === "RESERVE") {
        await reserveStock(conn, {
          itemId: m.itemId,
          storeId: m.storeId || null,
          quantity: m.quantity,
          session: activeSession,
        });
      }
    }

    return updated;
  });
}

// Pre-preparation gate used by the station dispatch path.
export async function assertOrderInventoryReady(conn, order) {
  const orderId = orderIdOf(order);
  const Reservation = getInventoryReservationModel(conn);
  let reservation = await Reservation.findOne({ orderId }).lean();
  if (!reservation) reservation = await ensureOrderInventoryReservation(conn, order);
  if (!reservation) {
    throw new InventoryReservationError(
      "Inventory check could not be completed. Preparation is blocked.",
      503,
      "INVENTORY_CHECK_UNAVAILABLE"
    );
  }

  // Mixed-station orders: after the first station starts, the whole order's
  // stock is already consumed. Later stations must be allowed to start without
  // re-reserving or re-consuming; post-consumption line changes are voided,
  // not reconciled back into availability.
  if (hasConsumedStock(reservation)) {
    return reservation;
  }

  // Self-heal if the order changed without a successful reconcile hook. An
  // unresolved requirement is always reconciled so the blocking status is
  // written before the gate below reads it.
  const raw = await calculateRawRequirements(conn, order);
  const validated = await validateRequirements(conn, raw.requirements, { unresolved: raw.unresolved });
  if (validated.unresolved.length > 0) {
    reservation = (await reconcileOrderInventory(conn, order)) || reservation;
  }
  const currentFp = buildRequirementFingerprint(orderId, validated.items);
  if (reservation.requirementFingerprint !== currentFp) {
    reservation = (await reconcileOrderInventory(conn, order)) || reservation;
    if (reservation.requirementFingerprint !== currentFp) {
      throw new InventoryReservationError(
        "Inventory requirements changed. Please retry preparation.",
        409,
        "RESERVATION_CONFLICT"
      );
    }
  }

  if (reservation.status === "INSUFFICIENT_STOCK") {
    const names = (reservation.items || [])
      .filter((it) => Number(it.shortageQuantity) > QTY_EPSILON)
      .map((it) => String(it.inventoryItemId))
      .slice(0, 5);
    throw new InventoryReservationError(
      `Insufficient stock. Preparation is blocked until stock is available${
        names.length ? ` (${names.join(", ")})` : ""
      }`,
      409,
      "INSUFFICIENT_STOCK"
    );
  }
  if (reservation.status === "APPROVAL_REQUIRED") {
    // Legacy pre-policy shortage state: there is no approval path anymore, so
    // the order is treated exactly like a blocking shortage.
    throw new InventoryReservationError(
      "Insufficient stock. Preparation is blocked until stock is available.",
      409,
      "INSUFFICIENT_STOCK"
    );
  }
  if (reservation.status === "RELEASED") {
    throw new InventoryReservationError(
      "Inventory was released for this order. Preparation is blocked.",
      409,
      "RESERVATION_RELEASED"
    );
  }
  if (reservation.status === "CONSUMED") {
    // Stock was already physically deducted for this order — the normal
    // post-preparation state and payable (hasConsumedStock returns true for
    // CONSUMED, so a fresh read returns early above). This branch is reached
    // only when a concurrent payment consumed the reservation between the
    // stale read and the reconcile refresh; the reservation returned by
    // reconcile is adopted as-is. Payment must stay idempotent, so a consumed
    // reservation is ready, never an error.
    return reservation;
  }
  if (!["RESERVED", "APPROVED", "NO_INVENTORY"].includes(reservation.status)) {
    throw new InventoryReservationError(
      "Inventory reservation is not ready. Preparation is blocked.",
      503
    );
  }
  return reservation;
}

// Payment gate. Stock Policy A: an order with a shortage can never be paid,
// even if a legacy/direct path bypassed the preparation gate. A consumed
// reservation (normal PREPARING path) or a fully reserved one is payable.
export async function assertOrderInventoryPayable(conn, order) {
  try {
    return await assertOrderInventoryReady(conn, order);
  } catch (err) {
    if (err instanceof InventoryReservationError && err.code === "INSUFFICIENT_STOCK") {
      throw new InventoryReservationError(
        "Insufficient stock. Payment is blocked until stock is available.",
        409,
        "INSUFFICIENT_STOCK"
      );
    }
    throw err;
  }
}

// True when physical stock has already been decremented for this order. Used by
// cancellation paths to choose between "release the hold" and "record a void".
export async function isOrderInventoryConsumed(conn, orderOrId) {
  const orderId = toOid(orderOrId?._id || orderOrId);
  if (!orderId) return false;
  const Reservation = getInventoryReservationModel(conn);
  const reservation = await Reservation.findOne({ orderId })
    .select("status consumedAt items.consumedQuantity")
    .lean();
  return hasConsumedStock(reservation);
}

// Append an auditable post-preparation void inside an existing transaction.
// Whole-order cancellations additionally reclassify the original SaleDeduction
// movements to Waste so reports stop treating them as sold consumption without
// decrementing stock a second time.
async function appendPostPreparationVoid(conn, current, opts, session) {
  const Reservation = getInventoryReservationModel(conn);
  const StockMovement = getStockMovementModel(conn);
  const source = String(opts.source || "ORDER").toUpperCase();
  const reason = (String(opts.reason || "CANCELLED").trim() || "CANCELLED").slice(0, 200);
  const actorOid = toOid(opts.actorId);
  const actorRole = opts.actorRole ? String(opts.actorRole).trim().toUpperCase() : null;
  const lineOid = toOid(opts.lineId);
  const station = opts.station || null;
  const now = new Date();

  const filter = { _id: current._id };
  if (source === "LINE" && lineOid) {
    // One void record per cancelled line; retries are no-ops.
    filter["voids.lineId"] = { $ne: lineOid };
  } else {
    // One whole-order void record; repeated cancel/archive calls are no-ops.
    filter["voids.source"] = { $ne: "ORDER" };
  }

  const voidItems =
    source === "ORDER"
      ? (current.items || [])
          .map((it) => ({
            inventoryItemId: it.inventoryItemId,
            unit: it.unit || "",
            quantity: round3(it.consumedQuantity),
          }))
          .filter((it) => it.quantity > QTY_EPSILON)
      : [];

  const set = {
    voidedAt: current.voidedAt || now,
    voidReason: reason,
    voidedBy: actorOid,
  };
  if (source === "ORDER") set.releaseReason = reason.slice(0, 100);

  const updated = await Reservation.findOneAndUpdate(
    filter,
    {
      $set: set,
      $push: {
        voids: {
          at: now,
          by: actorOid,
          reason,
          phase: "AFTER_PREPARATION",
          source,
          lineId: lineOid,
          station,
          items: voidItems,
        },
      },
    },
    { session, returnDocument: 'after' }
  ).lean();

  if (!updated) {
    const fresh = await Reservation.findOne({ _id: current._id }).session(session).lean();
    return fresh || current;
  }

  if (source === "ORDER") {
    // 1. Retrieve and validate qualifying movements BEFORE any reclassification
    const qualifyingMovements = await StockMovement.find({
      refOrderId: current.orderId,
      reason: "SaleDeduction",
    }).session(session).lean();

    if (qualifyingMovements.length > 0) {
      // F-01: Fail-closed validation across the entire qualifying movement set.
      // Every qualifying movement must have a valid item ObjectId and a strictly
      // positive finite number quantity. Any invalid data throws InventoryReservationError
      // and cleanly aborts the transaction before reclassifying movements or writing audits.
      for (const m of qualifyingMovements) {
        const itemOid = m.item ? String(m.item).trim() : "";
        if (!itemOid || !mongoose.isValidObjectId(itemOid)) {
          throw new InventoryReservationError(
            `Invalid movement item ObjectId '${m.item}' for post-preparation cancellation`,
            500,
            "INVALID_MOVEMENT_DATA"
          );
        }
        // Strict numeric quantity validation: reject strings, booleans, arrays, null, undefined,
        // NaN, Infinity, zero, and negative values. Require primitive number type.
        if (typeof m.quantity !== "number" || !Number.isFinite(m.quantity) || m.quantity <= 0) {
          throw new InventoryReservationError(
            `Invalid movement quantity (${m.quantity}) for item ${itemOid} in post-preparation cancellation`,
            500,
            "INVALID_MOVEMENT_DATA"
          );
        }
      }

      // 2. Reclassify consumed SaleDeduction movements to Waste in-place
      await StockMovement.updateMany(
        { refOrderId: current.orderId, reason: "SaleDeduction" },
        { $set: { reason: "Waste", voidedAt: now, voidReason: reason, voidedBy: actorOid } },
        { session }
      );

      // 3. Write central InventoryAudit(action: "WASTE") records for each qualifying movement
      // atomically inside the same transaction session (WP-3.9.2 / WP-3.9.2R-Fix)
      const orderRef = current.orderNumber ? `#${current.orderNumber}` : String(current.orderId);
      for (const m of qualifyingMovements) {
        const itemOid = String(m.item).trim();
        const movementQty = Number(m.quantity);

        const storeNote = m.storeId ? ` from store ${m.storeId}` : "";
        const auditReason = `Order cancelled post-preparation: ${reason} (Order ${orderRef}${storeNote})`;

        await createInventoryAudit(
          conn,
          {
            itemId: itemOid,
            action: "WASTE",
            actorId: actorOid ? String(actorOid) : null,
            actorRole: actorRole || null,
            quantityDelta: movementQty,
            beforeStock: null,
            afterStock: null,
            unit: m.unit || null,
            unitCost: m.unitCost != null && Number.isFinite(Number(m.unitCost)) ? Number(m.unitCost) : null,
            totalCost: m.totalCost != null && Number.isFinite(Number(m.totalCost)) ? Number(m.totalCost) : null,
            reason: auditReason,
            correlationId: m._id ? String(m._id) : null,
          },
          { session }
        );
      }
    }
  }

  return updated;
}

// Idempotent release for cancellation/archive.
//  * Before preparation: hold is returned (reservedStock decremented).
//  * After preparation: stock is already consumed and is NEVER restored; an
//    auditable void is recorded. Whole-order cancels reclassify the consumed
//    sale movements as Waste.
export async function releaseOrderInventory(
  conn,
  orderOrId,
  {
    reason = "CANCELLED",
    actorId = null,
    actorRole = null,
    source = "ORDER",
    recordVoid = true,
    lineId = null,
    station = null,
  } = {}
) {
  const orderId = toOid(orderOrId?._id || orderOrId);
  if (!orderId) throw new InventoryReservationError("Order id is required", 400);
  const Reservation = getInventoryReservationModel(conn);
  const InventoryItem = getInventoryItemModel(conn);

  return runInTransaction(conn, async (session) => {
    const current = await Reservation.findOne({ orderId }).session(session).lean();
    if (!current) return null;

    const plan = releasePlan(current, { source, recordVoid });
    if (plan.action === "VOID_CONSUMED") {
      if (!plan.recordVoid) return current;
      return appendPostPreparationVoid(
        conn,
        current,
        { reason, actorId, actorRole, source, lineId, station },
        session
      );
    }

    if (current.status === "RELEASED") return current;

    // Filter items with active held quantity and sort lexicographically by itemId:storeId
    const activeItems = (current.items || [])
      .filter((it) => round3(it.reservedQuantity) > 0)
      .sort((a, b) => {
        const keyA = `${String(a.inventoryItemId || "")}:${a.storeId ? String(a.storeId) : ""}`;
        const keyB = `${String(b.inventoryItemId || "")}:${b.storeId ? String(b.storeId) : ""}`;
        return keyA.localeCompare(keyB);
      });

    const now = new Date();
    const releaseOperations = [];
    const currentOps = current.operations || [];

    for (const it of activeItems) {
      const qty = round3(it.reservedQuantity);
      const allocationId = it.allocationId ? String(it.allocationId) : String(it.inventoryItemId);
      const version = typeof it.version === "number" ? it.version : 1;
      const opId = `OP:RELEASE:${String(orderId)}:${allocationId}:${version}`;

      const alreadyExists = currentOps.some((op) => op.opId === opId);
      if (!alreadyExists) {
        const fingerprint = buildOperationFingerprint({
          opId,
          type: "RELEASE",
          orderId,
          allocationId,
          version,
          inventoryItemId: it.inventoryItemId,
          storeId: it.storeId || null,
          quantity: qty,
        });

        releaseOperations.push({
          opId,
          type: "RELEASE",
          allocationId,
          version,
          inventoryItemId: it.inventoryItemId,
          storeId: it.storeId || null,
          quantity: qty,
          fingerprint,
          createdAt: now,
        });
      }
    }

    // Fenced conditional CAS update to claim RELEASED state and increment revision atomically
    const currentRevision = typeof current.reservationRevision === "number" ? current.reservationRevision : 1;
    const filter = {
      _id: current._id,
      reservationRevision: currentRevision,
      status: { $nin: ["RELEASED", "CONSUMED", "CONSUMING"] },
    };

    const zeroedItems = (current.items || []).map((it) => ({
      ...it,
      reservedQuantity: 0,
    }));

    const updateDoc = {
      $set: {
        status: "RELEASED",
        releasedAt: now,
        releaseReason: String(reason || "CANCELLED").slice(0, 100),
        items: zeroedItems,
      },
      $inc: { reservationRevision: 1 },
    };

    if (releaseOperations.length > 0) {
      updateDoc.$push = { operations: { $each: releaseOperations } };
    }

    const updated = await Reservation.findOneAndUpdate(
      filter,
      updateDoc,
      { session, returnDocument: "after" }
    ).lean();

    if (!updated) {
      const fresh = await Reservation.findOne({ _id: current._id }).session(session).lean();
      if (fresh?.status === "RELEASED") {
        return fresh;
      }
      throw new InventoryReservationError(
        "Reservation revision changed or status ineligible for release",
        409,
        "RESERVATION_CONFLICT"
      );
    }

    // Invoke canonical releaseStock gateway for each active item in lexicographical order
    for (const it of activeItems) {
      const qty = round3(it.reservedQuantity);
      await releaseStock(conn, {
        itemId: it.inventoryItemId,
        storeId: it.storeId || null,
        quantity: qty,
        session,
      });
    }

    return updated;
  });
}

// Record a line/whole-order void when stock was consumed after preparation
// began. Safe to call more than once: the reservation void entry is deduplicated
// by order or lineId.
export async function recordPostPreparationVoid(conn, orderOrId, opts = {}) {
  const orderId = toOid(orderOrId?._id || orderOrId);
  if (!orderId) throw new InventoryReservationError("Order id is required", 400);
  const Reservation = getInventoryReservationModel(conn);

  return runInTransaction(conn, async (session) => {
    const current = await Reservation.findOne({ orderId }).session(session).lean();
    if (!current) return null;
    if (!hasConsumedStock(current)) return current;
    return appendPostPreparationVoid(conn, current, opts, session);
  });
}

// Consume physical stock exactly once. Primary trigger is the first successful
// PREPARING transition (ingredients are physically used when preparation
// starts). Payment calls it as an idempotent fallback for legacy/edge orders.
// The order/payment is never rolled back if inventory fails; failures are
// returned for server logging.
export async function consumeOrderInventory(conn, order, { actorId, trigger = "PAYMENT" } = {}) {
  const orderId = orderIdOf(order);
  const Reservation = getInventoryReservationModel(conn);
  let reservation = await Reservation.findOne({ orderId }).lean();
  if (!reservation) {
    // Pre-Phase-1 orders were deducted by the legacy payment hook and have no
    // reservation. A retried payment must never deduct those a second time.
    const StockMovement = getStockMovementModel(conn);
    const legacyDeduction = await StockMovement.exists({
      refOrderId: orderId,
      reason: "SaleDeduction",
    });
    if (legacyDeduction) {
      return {
        success: true,
        skipped: true,
        warnings: ["Legacy sale deduction already recorded for this order"],
      };
    }
    reservation = await ensureOrderInventoryReservation(conn, order);
  }
  if (!reservation) return { success: true, skipped: true, warnings: ["No reservation"] };

  // Stock Policy A: a shortage blocks consumption/payment. The only exception
  // is a legacy APPROVED reservation (historical in-flight orders), which is
  // consumed from physical stock only (never negative).
  if (["INSUFFICIENT_STOCK", "APPROVAL_REQUIRED"].includes(reservation.status)) {
    return {
      success: false,
      blocked: true,
      skipped: false,
      error: "Insufficient stock. Payment is blocked until stock is available.",
      code: "INSUFFICIENT_STOCK",
      status: 409,
      warnings: Array.isArray(reservation.warnings) ? reservation.warnings : [],
    };
  }

  const plan = consumptionPlan(reservation.status);
  if (plan === "ALREADY_CONSUMED") {
    return { success: true, skipped: true, warnings: ["Inventory already consumed"] };
  }
  if (plan === "IN_PROGRESS") {
    return { success: true, skipped: true, warnings: ["Inventory consumption already in progress"] };
  }
  if (plan === "RELEASED") {
    return {
      success: true,
      skipped: true,
      warnings: ["Inventory was released; nothing consumed"],
    };
  }

  const raw = await calculateRawRequirements(conn, order);
  const validated = await validateRequirements(conn, raw.requirements, { unresolved: raw.unresolved });
  // A recipe/unit edited after reservation can leave a required ingredient
  // unresolved. Never consume or accept payment in that state.
  if (validated.unresolved.length > 0) {
    return {
      success: false,
      blocked: true,
      skipped: false,
      error:
        "Inventory requirement cannot be validated (recipe or stock unit). Payment is blocked until it is corrected.",
      code: "INVENTORY_UNRESOLVED",
      status: 409,
      warnings: [...raw.warnings, ...validated.warnings],
    };
  }
  const currentRequired = new Map();
  const itemCounts = new Map();
  const fallbackRequiredByItem = new Map();
  for (const it of validated.items) {
    const reqKey = makeReservationRequirementKey(it.inventoryItemId, it.station, it.unit);
    currentRequired.set(reqKey, round3(it.requiredQuantity));
    const count = (itemCounts.get(it.inventoryItemId) || 0) + 1;
    itemCounts.set(it.inventoryItemId, count);
    if (count === 1) {
      fallbackRequiredByItem.set(it.inventoryItemId, round3(it.requiredQuantity));
    } else {
      fallbackRequiredByItem.delete(it.inventoryItemId);
    }
  }
  const actorOid = toOid(actorId);

  try {
    return await runInTransaction(conn, async (session) => {
      const currentRevision = typeof reservation.reservationRevision === "number" ? reservation.reservationRevision : 1;
      const claimed = await Reservation.findOneAndUpdate(
        {
          _id: reservation._id,
          reservationRevision: currentRevision,
          status: { $in: ["RESERVED", "APPROVED", "NO_INVENTORY"] },
        },
        {
          $set: { status: "CONSUMING" },
          $inc: { reservationRevision: 1 },
        },
        { session, returnDocument: 'after' }
      ).lean();
      if (!claimed) {
        const now = await Reservation.findOne({ _id: reservation._id }).session(session).lean();
        if (now?.status === "CONSUMED") {
          return { success: true, skipped: true, warnings: ["Inventory already consumed"] };
        }
        if (now?.status === "RELEASED") {
          return { success: true, skipped: true, warnings: ["Inventory was released"] };
        }
        if (now?.status === "CONSUMING") {
          // A concurrent payment retry owns the claim. Never report failure
          // here: the caller would otherwise release a live consumption.
          return { success: true, skipped: true, warnings: ["Inventory consumption already in progress"] };
        }
        throw new InventoryReservationError("Could not claim reservation for consumption", 409, "RESERVATION_CONFLICT");
      }

      const InventoryItem = getInventoryItemModel(conn);
      const claimedItems = claimed.items || [];
      const ids = claimedItems.map((it) => it.inventoryItemId);
      const invDocs = ids.length
        ? await InventoryItem.find({ _id: { $in: ids } }).session(session).lean()
        : [];
      const invMap = new Map(invDocs.map((d) => [String(d._id), d]));

      // Sort items deterministically by itemId:storeId:consumingStation to prevent deadlock across multi-document transactions
      const sortedItems = [...claimedItems].sort((a, b) => {
        const keyA = `${String(a.inventoryItemId || "")}:${a.storeId ? String(a.storeId) : ""}:${a.consumingStation || ""}`;
        const keyB = `${String(b.inventoryItemId || "")}:${b.storeId ? String(b.storeId) : ""}:${b.consumingStation || ""}`;
        return keyA.localeCompare(keyB);
      });

      const finalItems = [];
      const operationsToAppend = [];
      const currentOps = claimed.operations || [];
      const now = new Date();
      let totalConsumedQuantity = 0;
      let totalMovements = 0;

      for (const it of sortedItems) {
        const invId = String(it.inventoryItemId);
        const inv = invMap.get(invId);
        if (!inv) {
          throw new InventoryReservationError(
            `Inventory item ${invId} referenced by reservation not found`,
            404,
            "ITEM_NOT_FOUND"
          );
        }

        const isStoresEnabled = inv.stores != null;
        if (isStoresEnabled) {
          if (!it.storeId || !isInventoryStore(it.storeId)) {
            throw new InventoryReservationError(
              `Missing or invalid storeId '${it.storeId}' for stores-enabled reservation item ${invId}`,
              400,
              "INVALID_STORE"
            );
          }
          if (!it.allocationId) {
            throw new InventoryReservationError(
              `Missing allocationId for stores-enabled reservation item ${invId}`,
              400,
              "MISSING_ALLOCATION_ID"
            );
          }
        }

        const reserved = round3(it.reservedQuantity);
        const reqKey = makeReservationRequirementKey(invId, it.consumingStation, it.unit);
        const required = currentRequired.has(reqKey)
          ? currentRequired.get(reqKey)
          : !it.consumingStation && fallbackRequiredByItem.has(invId)
            ? fallbackRequiredByItem.get(invId)
            : Math.max(0, round3(it.requiredQuantity) - round3(it.consumedQuantity));
        const consumeQty = Math.max(0, Math.min(reserved, required));
        const releaseQty = Math.max(0, round3(reserved - consumeQty));
        const allocId = it.allocationId ? String(it.allocationId) : String(invId);
        const ver = typeof it.version === "number" ? it.version : 1;

        if (consumeQty > 0) {
          const idempotencyKey = buildSaleDeductionIdempotencyKey({
            orderId,
            itemId: invId,
            consumingStation: it.consumingStation,
          });
          const consumeResult = await consumeReservedStock(conn, {
            itemId: it.inventoryItemId,
            storeId: it.storeId || null,
            consumingStation: it.consumingStation,
            quantity: consumeQty,
            orderId,
            actorId: actorOid,
            idempotencyKey,
            unit: it.unit || inv.unit || null,
            unitCost: Number(inv?.cost) || 0,
            session,
          });

          if (consumeResult?.success) {
            totalMovements += 1;
            totalConsumedQuantity = round3(totalConsumedQuantity + consumeQty);
          }

          const opId = `OP:CONSUME:${String(orderId)}:${allocId}:${ver}`;
          const fingerprint = buildOperationFingerprint({
            opId,
            type: "CONSUME",
            orderId,
            allocationId: allocId,
            version: ver,
            inventoryItemId: it.inventoryItemId,
            storeId: it.storeId || null,
            quantity: consumeQty,
          });

          const existingOp = currentOps.find((op) => op.opId === opId);
          if (existingOp) {
            if (existingOp.fingerprint && existingOp.fingerprint !== fingerprint) {
              throw new InventoryReservationError(
                `Contradictory operation evidence for opId ${opId}`,
                409,
                "OPERATION_EVIDENCE_CONFLICT"
              );
            }
          } else {
            operationsToAppend.push({
              opId,
              type: "CONSUME",
              allocationId: allocId,
              version: ver,
              inventoryItemId: new mongoose.Types.ObjectId(invId),
              storeId: it.storeId || null,
              consumingStation: it.consumingStation || null,
              quantity: consumeQty,
              fingerprint,
              at: now,
              createdAt: now,
            });
          }
        }

        if (releaseQty > 0) {
          await releaseStock(conn, {
            itemId: it.inventoryItemId,
            storeId: it.storeId || null,
            quantity: releaseQty,
            session,
          });

          const opId = `OP:RELEASE:${String(orderId)}:${allocId}:${ver}`;
          const fingerprint = buildOperationFingerprint({
            opId,
            type: "RELEASE",
            orderId,
            allocationId: allocId,
            version: ver,
            inventoryItemId: it.inventoryItemId,
            storeId: it.storeId || null,
            quantity: releaseQty,
          });

          const existingOp = currentOps.find((op) => op.opId === opId);
          if (existingOp) {
            if (existingOp.fingerprint && existingOp.fingerprint !== fingerprint) {
              throw new InventoryReservationError(
                `Contradictory operation evidence for opId ${opId}`,
                409,
                "OPERATION_EVIDENCE_CONFLICT"
              );
            }
          } else {
            operationsToAppend.push({
              opId,
              type: "RELEASE",
              allocationId: allocId,
              version: ver,
              inventoryItemId: new mongoose.Types.ObjectId(invId),
              storeId: it.storeId || null,
              quantity: releaseQty,
              fingerprint,
              at: now,
              createdAt: now,
            });
          }
        }

        finalItems.push({
          inventoryItemId: new mongoose.Types.ObjectId(invId),
          allocationId: it.allocationId || null,
          version: ver,
          storeId: it.storeId || null,
          unit: it.unit,
          requiredQuantity: round3(it.requiredQuantity),
          reservedQuantity: 0,
          shortageQuantity: round3(it.shortageQuantity),
          availableAtDecision: round3(it.availableAtDecision),
          consumedQuantity: round3(round3(it.consumedQuantity) + consumeQty),
        });
      }

      const updateDoc = {
        $set: {
          status: "CONSUMED",
          items: finalItems,
          consumedAt: now,
          consumedBy: actorOid || null,
          consumedTrigger: String(trigger || "PAYMENT").slice(0, 30),
          decisionAt: now,
        },
        $inc: { reservationRevision: 1 },
      };

      if (operationsToAppend.length > 0) {
        updateDoc.$push = { operations: { $each: operationsToAppend } };
      }

      const updated = await Reservation.findOneAndUpdate(
        { _id: claimed._id, status: "CONSUMING" },
        updateDoc,
        { session, returnDocument: 'after' }
      ).lean();

      if (!updated) {
        throw new InventoryReservationError("Consumption could not be finalized", 409);
      }

      return {
        success: true,
        skipped: false,
        consumed: totalConsumedQuantity,
        movements: totalMovements,
        warnings: [...raw.warnings, ...validated.warnings],
        reservation: summarize(updated),
      };
    });
  } catch (err) {
    return {
      success: false,
      skipped: false,
      error: err?.message || "Inventory consumption failed",
      code: err?.code || null,
      status: Number.isInteger(err?.status) ? err.status : 409,
      warnings: [...raw.warnings, ...validated.warnings],
    };
  }
}
