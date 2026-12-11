// Hotel-only folio service.
//
// The folio is the single financial source of truth for a Stay. It combines:
// - the Stay's immutable, finalized room-charge snapshot; and
// - persisted HotelPayment rows.
//
// Charges and payments are converted once to integer minor units (santim) and
// added as integers. A client-supplied total is never accepted. A null charge
// snapshot is reported as unknown, never substituted with zero.

import {
  HOTEL_PAYMENT_CURRENCY,
  HOTEL_PAYMENT_OVERPAYMENT_POLICY,
  HOTEL_STAY_CHARGE_RULE,
} from "../constants.js";
import mongoose from "mongoose";
import {
  HOTEL_ERROR_CODES,
  HotelApiError,
} from "../errors.js";
import {
  canHotel,
  HOTEL_PERMISSIONS,
} from "../auth/authorization.js";
import {
  folioChargeMinorUnits,
  getHotelFolioChargeModel,
  toSafeHotelFolioCharge,
} from "../models/folioCharge.js";
import {
  getHotelPaymentModel,
  paymentMinorUnits,
  toSafeHotelPayment,
} from "../models/hotelPayment.js";
import {
  getHotelPaymentReversalModel,
  reversalMinorUnits,
  toSafeHotelPaymentReversal,
} from "../models/hotelPaymentReversal.js";
import { getStayModel } from "../models/stay.js";
import {
  addHotelMinorUnits,
  fromHotelMinorUnits,
  toHotelMinorUnits,
} from "../money.js";
import { calculateHotelStayCharges } from "./roomCharges.js";
import { validateObjectIdString } from "../validation.js";

export const HOTEL_FOLIO_SOURCES = Object.freeze({
  HOTEL_PAYMENT_RECORDS: "HOTEL_PAYMENT_RECORDS",
  PAYMENTS_NOT_IMPLEMENTED: "PAYMENTS_NOT_IMPLEMENTED",
  PAYMENT_SUMMARY_UNAVAILABLE: "PAYMENT_SUMMARY_UNAVAILABLE",
  PAYMENT_RECORD_INVALID: "PAYMENT_RECORD_INVALID",
});

export const HOTEL_FOLIO_SETTLEMENT_STATUSES = Object.freeze({
  UNAVAILABLE: "UNAVAILABLE",
  CHARGES_NOT_FINALIZED: "CHARGES_NOT_FINALIZED",
  NO_CHARGE: "NO_CHARGE",
  UNPAID: "UNPAID",
  PARTIALLY_PAID: "PARTIALLY_PAID",
  SETTLED: "SETTLED",
  OVERPAID: "OVERPAID",
});

// RECORDED is the only status the Phase 4C model writes. PAID and
// PARTIALLY_PAID are accepted only as read-only Phase 4B compatibility values;
// VOIDED and CANCELLED never count toward paid totals.
const COUNTED_PAYMENT_STATUSES = new Set([
  "RECORDED",
  "PAID",
  "PARTIALLY_PAID",
]);
const EXCLUDED_PAYMENT_STATUSES = new Set(["VOIDED", "CANCELLED"]);

// Internal transaction reads must not swallow a retryable transaction error.
// MongoDB aborts a transaction with a TransientTransactionError label (for
// example LockTimeout, code 24) when it cannot acquire a lock within the
// server's maxTransactionLockRequestTimeoutMillis. The driver's
// session.withTransaction() retries such aborts, but only if the error
// propagates. Treating it as "payment records unavailable" would commit a
// misleading 503 instead of letting the transaction retry.
function isTransientTransactionReadError(error) {
  if (!error) return false;
  if (
    typeof error.hasErrorLabel === "function" &&
    error.hasErrorLabel("TransientTransactionError")
  ) {
    return true;
  }
  if (
    Array.isArray(error.errorLabels) &&
    error.errorLabels.includes("TransientTransactionError")
  ) {
    return true;
  }
  return error.code === 24 || error.code === 112 || error.code === 251;
}

function notFound(message = "Stay not found") {
  return new HotelApiError({
    code: HOTEL_ERROR_CODES.NOT_FOUND,
    message,
    status: 404,
    expose: true,
  });
}

function idString(value) {
  const id = value?._id ?? value;
  return id ? String(id) : null;
}

function safeMinor(value, field) {
  if (value == null) return null;
  try {
    return toHotelMinorUnits(value, { field });
  } catch {
    return null;
  }
}

function chargeFields(stay) {
  const totalChargesMinor = safeMinor(stay?.totalCharges, "totalCharges");
  const roomChargesMinor = safeMinor(stay?.roomCharges, "roomCharges");
  const billableNights = stay?.billableNights;
  const billableNightsValid =
    Number.isInteger(billableNights) && billableNights >= 1;
  const chargeRuleValid = stay?.chargeRule === HOTEL_STAY_CHARGE_RULE;
  const chargesFinalized =
    stay?.status === "CHECKED_OUT" &&
    totalChargesMinor != null &&
    roomChargesMinor != null &&
    billableNightsValid &&
    chargeRuleValid;

  return {
    totalChargesMinor,
    roomChargesMinor,
    billableNights: billableNightsValid ? billableNights : null,
    chargeRule: stay?.chargeRule ?? null,
    chargesFinalized,
  };
}

function scheduledRoomChargesMinor(stay) {
  if (stay?.status !== "IN_HOUSE") return null;
  if (!stay?.arrivalDate || !stay?.departureDate) return null;
  try {
    const calculated = calculateHotelStayCharges({
      nightlyRate: stay?.nightlyRate,
      checkedInAt: stay.arrivalDate,
      checkedOutAt: stay.departureDate,
    });
    return calculated.roomChargesMinor;
  } catch {
    return null;
  }
}

function provisionalChargeFields(stay, now) {
  if (stay?.status !== "IN_HOUSE") {
    return {
      provisionalBillableNights: null,
      provisionalRoomChargesMinor: null,
      provisionalRoomCharges: null,
    };
  }
  try {
    const calculated = calculateHotelStayCharges({
      nightlyRate: stay?.nightlyRate,
      checkedInAt: stay?.checkedInAt,
      checkedOutAt: new Date(now),
    });
    return {
      provisionalBillableNights: calculated.billableNights,
      provisionalRoomChargesMinor: calculated.roomChargesMinor,
      provisionalRoomCharges: calculated.roomCharges,
    };
  } catch {
    return {
      provisionalBillableNights: null,
      provisionalRoomChargesMinor: null,
      provisionalRoomCharges: null,
    };
  }
}

function baseFolio(stay, reservation) {
  const charges = chargeFields(stay);
  return {
    available: false,
    currency: HOTEL_PAYMENT_CURRENCY,
    stayId: idString(stay),
    stayStatus: stay?.status ?? null,
    reservationId: idString(reservation?._id ?? reservation) ?? idString(stay?.reservationId),
    guestId: idString(stay?.guestId),
    finalized: charges.chargesFinalized,
    chargeRule: charges.chargeRule,
    billableNights: charges.billableNights,
    nightlyRate: stay?.nightlyRate ?? null,
    roomCharges:
      charges.roomChargesMinor == null
        ? null
        : fromHotelMinorUnits(charges.roomChargesMinor),
    roomChargesMinor: charges.roomChargesMinor,
    totalCharges:
      charges.totalChargesMinor == null
        ? null
        : fromHotelMinorUnits(charges.totalChargesMinor),
    totalChargesMinor: charges.totalChargesMinor,
    totalPaid: null,
    totalPaidMinor: null,
    grossPaid: null,
    grossPaidMinor: null,
    totalReversed: null,
    totalReversedMinor: null,
    outstandingBalance: null,
    outstandingBalanceMinor: null,
    overpayment: null,
    overpaymentMinor: null,
    overpaymentPolicy: HOTEL_PAYMENT_OVERPAYMENT_POLICY,
    paymentCount: 0,
    payments: [],
    reversalCount: 0,
    reversals: [],
    settled: false,
    settlementStatus: HOTEL_FOLIO_SETTLEMENT_STATUSES.UNAVAILABLE,
    canRecordPayment: false,
    canVoidPayment: false,
    roomServicesTotal: null,
    roomServicesTotalMinor: null,
    chargesCount: 0,
    charges: [],
    canPostCharge: false,
    canVoidCharge: false,
    provisionalBillableNights: null,
    provisionalRoomCharges: null,
    provisionalRoomChargesMinor: null,
    payableCap: null,
    payableCapMinor: null,
    source: HOTEL_FOLIO_SOURCES.PAYMENTS_NOT_IMPLEMENTED,
    reason: "PAYMENT_RECORDS_NOT_IMPLEMENTED",
    calculatedAt: new Date().toISOString(),
  };
}

function unavailableFolio(stay, reservation, { source, reason }) {
  return {
    ...baseFolio(stay, reservation),
    source,
    reason,
  };
}

function settlementStatusOf({
  available,
  finalized,
  totalChargesMinor,
  totalPaidMinor,
}) {
  if (!available) return HOTEL_FOLIO_SETTLEMENT_STATUSES.UNAVAILABLE;
  if (!finalized) {
    return HOTEL_FOLIO_SETTLEMENT_STATUSES.CHARGES_NOT_FINALIZED;
  }
  if (totalChargesMinor === 0) {
    return HOTEL_FOLIO_SETTLEMENT_STATUSES.NO_CHARGE;
  }
  if (totalPaidMinor === 0) return HOTEL_FOLIO_SETTLEMENT_STATUSES.UNPAID;
  if (totalPaidMinor < totalChargesMinor) {
    return HOTEL_FOLIO_SETTLEMENT_STATUSES.PARTIALLY_PAID;
  }
  if (totalPaidMinor === totalChargesMinor) {
    return HOTEL_FOLIO_SETTLEMENT_STATUSES.SETTLED;
  }
  return HOTEL_FOLIO_SETTLEMENT_STATUSES.OVERPAID;
}

export async function buildHotelFolio({
  connection,
  stay,
  reservation = null,
  actorRole = null,
  now = Date.now(),
  session = null,
} = {}) {
  if (!stay) {
    throw new TypeError("buildHotelFolio requires a stay");
  }

  const charges = chargeFields(stay);

  // Prefer an already-registered model. In a fresh process none exists yet, so
  // compile it through the Hotel factory; reading `connection.models` directly
  // would report existing payments as unavailable until some other operation
  // compiled the model. Connections without a model factory are genuinely
  // unable to read payment records.
  let Payment = connection?.models?.HotelPayment;
  if (!Payment && typeof connection?.model === "function") {
    Payment = getHotelPaymentModel(connection);
  }
  if (!Payment || typeof Payment.find !== "function") {
    return unavailableFolio(stay, reservation, {
      source: HOTEL_FOLIO_SOURCES.PAYMENTS_NOT_IMPLEMENTED,
      reason: "PAYMENT_RECORDS_NOT_IMPLEMENTED",
    });
  }

  let records;
  try {
    let q = Payment.find({ stayId: stay._id }).sort({ recordedAt: 1, createdAt: 1 });
    if (session && typeof q.session === "function") q = q.session(session);
    records = await q.lean();
  } catch (error) {
    if (session && isTransientTransactionReadError(error)) throw error;
    return unavailableFolio(stay, reservation, {
      source: HOTEL_FOLIO_SOURCES.PAYMENT_SUMMARY_UNAVAILABLE,
      reason: "PAYMENT_SUMMARY_UNAVAILABLE",
    });
  }

  if (!Array.isArray(records)) {
    return unavailableFolio(stay, reservation, {
      source: HOTEL_FOLIO_SOURCES.PAYMENT_SUMMARY_UNAVAILABLE,
      reason: "PAYMENT_SUMMARY_UNAVAILABLE",
    });
  }

  let Charge = connection?.models?.HotelFolioCharge;
  if (
    !Charge &&
    typeof connection?.model === "function" &&
    connection instanceof mongoose.Connection
  ) {
    Charge = getHotelFolioChargeModel(connection);
  }
  let chargeRecords = [];
  if (Charge && typeof Charge.find === "function") {
    try {
      let cq = Charge.find({ stayId: stay._id }).sort({ postedAt: 1, _id: 1 });
      if (session && typeof cq.session === "function") cq = cq.session(session);
      chargeRecords = await cq.lean();
    } catch (error) {
      if (session && isTransientTransactionReadError(error)) throw error;
      return unavailableFolio(stay, reservation, {
        source: HOTEL_FOLIO_SOURCES.PAYMENT_SUMMARY_UNAVAILABLE,
        reason: "PAYMENT_SUMMARY_UNAVAILABLE",
      });
    }
    if (!Array.isArray(chargeRecords)) {
      return unavailableFolio(stay, reservation, {
        source: HOTEL_FOLIO_SOURCES.PAYMENT_SUMMARY_UNAVAILABLE,
        reason: "PAYMENT_SUMMARY_UNAVAILABLE",
      });
    }
  }

  // Reversals are optional for DB-free harnesses that do not model them. A
  // real connection compiles the model through the Hotel factory. If the model
  // exists but cannot be read, the folio is unavailable rather than silently
  // overstating the paid total.
  let Reversal = connection?.models?.HotelPaymentReversal;
  if (!Reversal && typeof connection?.model === "function") {
    Reversal = getHotelPaymentReversalModel(connection);
  }
  let reversalRecords = [];
  if (Reversal && typeof Reversal.find === "function") {
    try {
      let rq = Reversal.find({ stayId: stay._id }).sort({
        recordedAt: 1,
        _id: 1,
      });
      if (session && typeof rq.session === "function") rq = rq.session(session);
      reversalRecords = await rq.lean();
    } catch (error) {
      if (session && isTransientTransactionReadError(error)) throw error;
      return unavailableFolio(stay, reservation, {
        source: HOTEL_FOLIO_SOURCES.PAYMENT_SUMMARY_UNAVAILABLE,
        reason: "PAYMENT_SUMMARY_UNAVAILABLE",
      });
    }
    if (!Array.isArray(reversalRecords)) {
      return unavailableFolio(stay, reservation, {
        source: HOTEL_FOLIO_SOURCES.PAYMENT_SUMMARY_UNAVAILABLE,
        reason: "PAYMENT_SUMMARY_UNAVAILABLE",
      });
    }
  }

  const safeCharges = chargeRecords.map((record) =>
    toSafeHotelFolioCharge(record)
  );
  const postedChargeMinors = [];
  let invalidChargeRecord = false;
  for (const record of chargeRecords) {
    const status = String(record?.status ?? "").trim().toUpperCase();
    if (status === "VOIDED") continue;
    if (status !== "POSTED") {
      invalidChargeRecord = true;
      continue;
    }
    const minor = folioChargeMinorUnits(record);
    if (minor == null) {
      invalidChargeRecord = true;
      continue;
    }
    postedChargeMinors.push(minor);
  }
  const roomServicesTotalMinor = invalidChargeRecord
    ? null
    : addHotelMinorUnits(postedChargeMinors);

  const recordsById = new Map(
    records.map((record) => [String(record._id), record])
  );
  const countedRecords = [];
  const countedMinors = [];
  let invalidRecord = false;

  for (const record of records) {
    const status = String(record?.status ?? "").trim().toUpperCase();
    if (EXCLUDED_PAYMENT_STATUSES.has(status)) continue;
    if (!COUNTED_PAYMENT_STATUSES.has(status)) {
      invalidRecord = true;
      continue;
    }
    const minor = paymentMinorUnits(record);
    if (minor == null) {
      invalidRecord = true;
      continue;
    }
    countedRecords.push({ record, minor });
    countedMinors.push(minor);
  }

  // A confirmed reversal is appended to the ledger. It never changes the
  // original payment row, and each payment may be reversed at most once. Any
  // duplicate, orphaned, or over-amount reversal makes the folio unavailable
  // instead of silently double counting.
  const reversedByPayment = new Map();
  const reversalMinors = [];
  const safeReversals = [];
  let invalidReversalRecord = false;

  for (const reversal of reversalRecords) {
    const status = String(reversal?.status ?? "").trim().toUpperCase();
    const paymentId = reversal?.paymentId ? String(reversal.paymentId) : null;
    const original = paymentId ? recordsById.get(paymentId) : null;
    const originalMinor = original ? paymentMinorUnits(original) : null;
    const minor = reversalMinorUnits(reversal);
    const safe = toSafeHotelPaymentReversal(reversal);

    if (
      status !== "RECORDED" ||
      minor == null ||
      !paymentId ||
      !original ||
      originalMinor == null ||
      minor > originalMinor ||
      reversedByPayment.has(paymentId)
    ) {
      invalidReversalRecord = true;
      continue;
    }

    reversedByPayment.set(paymentId, { minor, safe });
    reversalMinors.push(minor);
    safeReversals.push(safe);
  }

  const grossPaidMinor = invalidRecord
    ? null
    : addHotelMinorUnits(countedMinors);
  const totalReversedMinor = invalidReversalRecord
    ? null
    : addHotelMinorUnits(reversalMinors);
  const signedPaidMinor =
    grossPaidMinor == null || totalReversedMinor == null
      ? null
      : grossPaidMinor - totalReversedMinor;
  if (signedPaidMinor != null && signedPaidMinor < 0) {
    invalidReversalRecord = true;
  }
  const totalPaidMinor =
    invalidRecord || invalidReversalRecord ? null : signedPaidMinor;

  const payments = records.map((record) => {
    const safe = toSafeHotelPayment(record);
    const originalMinor = paymentMinorUnits(record);
    const reversal = reversedByPayment.get(safe.id);
    if (!reversal) {
      return {
        ...safe,
        reversed: false,
        reversedAmount: 0,
        reversedAmountMinor: 0,
        netAmount:
          originalMinor == null ? null : fromHotelMinorUnits(originalMinor),
        netAmountMinor: originalMinor,
      };
    }
    const netMinor = originalMinor - reversal.minor;
    return {
      ...safe,
      reversed: true,
      reversedAmount: fromHotelMinorUnits(reversal.minor),
      reversedAmountMinor: reversal.minor,
      netAmount: netMinor == null ? null : fromHotelMinorUnits(netMinor),
      netAmountMinor: netMinor,
      reversal: reversal.safe,
    };
  });

  const unreversedPaymentCount = countedRecords.filter(
    (entry) => !reversedByPayment.has(String(entry.record._id))
  ).length;
  const available =
    !invalidRecord && !invalidChargeRecord && !invalidReversalRecord;
  const finalized = charges.chargesFinalized;
  const provisional = provisionalChargeFields(stay, now);
  const bookedRoomCapMinor = scheduledRoomChargesMinor(stay);
  const payableRoomCapMinor =
    provisional.provisionalRoomChargesMinor == null
      ? null
      : bookedRoomCapMinor == null
        ? provisional.provisionalRoomChargesMinor
        : Math.max(provisional.provisionalRoomChargesMinor, bookedRoomCapMinor);
  const totalChargesMinor =
    !available || roomServicesTotalMinor == null
      ? null
      : charges.roomChargesMinor != null
        ? charges.roomChargesMinor + roomServicesTotalMinor
        : stay?.status === "IN_HOUSE"
          ? null
          : charges.totalChargesMinor;
  const payableCapMinor =
    !available || roomServicesTotalMinor == null
      ? null
      : stay?.status === "IN_HOUSE"
        ? payableRoomCapMinor == null
          ? null
          : payableRoomCapMinor + roomServicesTotalMinor
        : totalChargesMinor;
  const effectiveChargesMinor =
    stay?.status === "IN_HOUSE" ? payableCapMinor : totalChargesMinor;
  const outstandingBalanceMinor =
    !available || effectiveChargesMinor == null || totalPaidMinor == null
      ? null
      : Math.max(0, effectiveChargesMinor - totalPaidMinor);
  const overpaymentMinor =
    !available || effectiveChargesMinor == null || totalPaidMinor == null
      ? null
      : Math.max(0, totalPaidMinor - effectiveChargesMinor);
  const settlementStatus = settlementStatusOf({
    available,
    finalized,
    totalChargesMinor,
    totalPaidMinor,
  });
  const settled =
    settlementStatus === HOTEL_FOLIO_SETTLEMENT_STATUSES.SETTLED;
  const canRecordPayment =
    available &&
    outstandingBalanceMinor != null &&
    outstandingBalanceMinor > 0 &&
    (finalized ||
      (stay?.status === "IN_HOUSE" && payableCapMinor != null));
  const canVoidPayment =
    available &&
    unreversedPaymentCount > 0 &&
    (stay?.status === "CHECKED_OUT"
      ? actorRole == null
        ? false
        : canHotel(
            actorRole,
            HOTEL_PERMISSIONS.BILLING_PAYMENT_VOID_POST_CHECKOUT
          )
      : actorRole == null
        ? true
        : canHotel(actorRole, HOTEL_PERMISSIONS.BILLING_MANAGE));

  return {
    available,
    currency: HOTEL_PAYMENT_CURRENCY,
    stayId: idString(stay),
    stayStatus: stay?.status ?? null,
    reservationId:
      idString(reservation?._id ?? reservation) ?? idString(stay?.reservationId),
    guestId: idString(stay?.guestId),
    finalized,
    chargeRule: charges.chargeRule,
    billableNights: charges.billableNights,
    nightlyRate: stay?.nightlyRate ?? null,
    roomCharges:
      charges.roomChargesMinor == null
        ? null
        : fromHotelMinorUnits(charges.roomChargesMinor),
    roomChargesMinor: charges.roomChargesMinor,
    totalCharges:
      totalChargesMinor == null
        ? null
        : fromHotelMinorUnits(totalChargesMinor),
    totalChargesMinor,
    totalPaid:
      totalPaidMinor == null ? null : fromHotelMinorUnits(totalPaidMinor),
    totalPaidMinor,
    grossPaid:
      grossPaidMinor == null ? null : fromHotelMinorUnits(grossPaidMinor),
    grossPaidMinor,
    totalReversed:
      totalReversedMinor == null
        ? null
        : fromHotelMinorUnits(totalReversedMinor),
    totalReversedMinor,
    outstandingBalance:
      outstandingBalanceMinor == null
        ? null
        : fromHotelMinorUnits(outstandingBalanceMinor),
    outstandingBalanceMinor,
    overpayment:
      overpaymentMinor == null ? null : fromHotelMinorUnits(overpaymentMinor),
    overpaymentMinor,
    overpaymentPolicy: HOTEL_PAYMENT_OVERPAYMENT_POLICY,
    paymentCount: available ? countedMinors.length : null,
    unreversedPaymentCount: available ? unreversedPaymentCount : null,
    payments,
    reversalCount: available ? safeReversals.length : null,
    reversals: available ? safeReversals : [],
    settled,
    settlementStatus,
    canRecordPayment,
    canVoidPayment,
    canReversePayment: canVoidPayment,
    provisionalBillableNights: provisional.provisionalBillableNights,
    provisionalRoomCharges: provisional.provisionalRoomCharges,
    provisionalRoomChargesMinor: provisional.provisionalRoomChargesMinor,
    payableCap:
      payableCapMinor == null ? null : fromHotelMinorUnits(payableCapMinor),
    payableCapMinor,
    roomServicesTotal:
      roomServicesTotalMinor == null
        ? null
        : fromHotelMinorUnits(roomServicesTotalMinor),
    roomServicesTotalMinor,
    chargesCount: safeCharges.length,
    charges: safeCharges,
    canPostCharge:
      available &&
      stay?.status === "IN_HOUSE" &&
      canHotel(actorRole, HOTEL_PERMISSIONS.BILLING_MANAGE),
    canVoidCharge:
      available &&
      stay?.status === "IN_HOUSE" &&
      postedChargeMinors.length > 0 &&
      canHotel(actorRole, HOTEL_PERMISSIONS.BILLING_CHARGE_VOID),
    source: available
      ? HOTEL_FOLIO_SOURCES.HOTEL_PAYMENT_RECORDS
      : HOTEL_FOLIO_SOURCES.PAYMENT_RECORD_INVALID,
    reason: available ? null : "PAYMENT_RECORD_INVALID",
    calculatedAt: new Date().toISOString(),
  };
}

export async function getHotelFolio({
  connection,
  stayId,
  stay = null,
  reservation = null,
  actorRole = null,
  now = Date.now(),
} = {}) {
  let targetStay = stay;
  if (!targetStay) {
    const normalizedId = validateObjectIdString(stayId, "id");
    const Stay = getStayModel(connection);
    targetStay = await Stay.findById(normalizedId).lean();
    if (!targetStay) throw notFound();
  }
  return buildHotelFolio({
    connection,
    stay: targetStay,
    reservation,
    actorRole,
    now,
  });
}

// Payment detail responses need totals, not every payment row. The folio
// endpoint is the only place that returns the full persisted payment list.
export function toHotelFolioSummary(folio) {
  if (!folio) return null;
  const { payments, charges, reversals, ...summary } = folio;
  return summary;
}
