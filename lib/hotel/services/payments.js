// Hotel-only payment service.
//
// Phase 4C records payments only after a Stay has been checked out and its
// room-charge snapshot is final. The folio service is the sole source of
// balances; this service never trusts a client-supplied total.
//
// Concurrency:
// - The existing per-room lock serializes payment creation and voiding for one
//   Stay, so two different idempotency keys cannot both pass the overpayment
//   check.
// - `stayId + idempotencyKey` is unique in the model. Until that index is
//   deployed, the lock is the application-level backstop.
// - Same key + identical details replays the persisted result. Same key +
//   different details returns 409 and never creates a second payment.
//
// Voiding is a conditional, non-destructive status transition. There is no
// amount or method edit path.

import crypto from "crypto";

import {
  HOTEL_PAYMENT_CURRENCY,
  HOTEL_PAYMENT_OVERPAYMENT_POLICY,
  HOTEL_PAYMENT_REVERSAL_ID_PREFIX,
} from "../constants.js";
import {
  hashAuditValue,
  HOTEL_AUDIT_ACTIONS,
  safeRecordHotelAudit,
} from "../audit.js";
import { formatHotelLocalDate } from "../dates.js";
import {
  HOTEL_ERROR_CODES,
  HotelApiError,
} from "../errors.js";
import {
  canHotel,
  HOTEL_PERMISSIONS,
} from "../auth/authorization.js";
import {
  getHotelPaymentModel,
  paymentMinorUnits,
  toSafeHotelPayment,
} from "../models/hotelPayment.js";
import {
  getHotelPaymentReversalModel,
  toSafeHotelPaymentReversal,
} from "../models/hotelPaymentReversal.js";
import { getHotelFolioChargeModel } from "../models/folioCharge.js";
import { getStayModel } from "../models/stay.js";
import { fromHotelMinorUnits } from "../money.js";
import {
  validateHotelPaymentPayload,
  validateHotelPaymentReversalPayload,
  validateObjectIdString,
} from "../validation.js";
import { withHotelRoomBookingLocks } from "./bookingLocks.js";
import { runHotelTransaction, withOptionalSession } from "./hotelTransaction.js";
import {
  buildHotelFolio,
  getHotelFolio,
  toHotelFolioSummary,
} from "./folio.js";

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

function notFound(message = "Stay not found") {
  return new HotelApiError({
    code: HOTEL_ERROR_CODES.NOT_FOUND,
    message,
    status: 404,
    expose: true,
  });
}

function conflict(message, field = null) {
  return new HotelApiError({
    code: HOTEL_ERROR_CODES.CONFLICT,
    message,
    status: 409,
    expose: true,
    details: field ? { field } : null,
  });
}

function paymentRecordsUnavailable() {
  return new HotelApiError({
    code: HOTEL_ERROR_CODES.DATABASE_UNAVAILABLE,
    message: "Hotel payment records are temporarily unavailable",
    status: 503,
    expose: true,
  });
}

function overpaymentError(folio) {
  return new HotelApiError({
    code: HOTEL_ERROR_CODES.CONFLICT,
    message: "Payment exceeds the outstanding balance",
    status: 409,
    expose: true,
    details: {
      field: "amount",
      currency: folio.currency,
      outstandingBalance: folio.outstandingBalance,
      outstandingBalanceMinor: folio.outstandingBalanceMinor,
    },
  });
}

function idString(value) {
  const id = value?._id ?? value;
  return id ? String(id) : null;
}

function resolveActorId(actor) {
  const id = actor?.id ?? actor?._id ?? actor;
  const value = id ? String(id) : "";
  return value && OBJECT_ID_RE.test(value) ? value : null;
}

function paymentNumberFor(now) {
  const datePart = formatHotelLocalDate(new Date(now)).replaceAll("-", "");
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `PAY-${datePart}-${suffix}`;
}

function reversalNumberFor(now) {
  const datePart = formatHotelLocalDate(new Date(now)).replaceAll("-", "");
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${HOTEL_PAYMENT_REVERSAL_ID_PREFIX}-${datePart}-${suffix}`;
}

function reversalRequestHash({
  paymentId,
  stayId,
  amountMinor,
  reason,
  refundReference,
  refundDetails,
  chargeId,
}) {
  const canonical = JSON.stringify({
    paymentId: String(paymentId),
    stayId: String(stayId),
    amountMinor,
    reason,
    refundReference,
    refundDetails: refundDetails ?? "",
    chargeId: chargeId ? String(chargeId) : null,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function sameReference(value, ...candidates) {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (!normalized) return false;
  return candidates
    .filter((candidate) => candidate != null)
    .some((candidate) => String(candidate).trim().toUpperCase() === normalized);
}

async function createReversalWithUniqueNumber({
  Reversal,
  doc,
  stayId,
  paymentId,
  idempotencyKey,
  now,
  session = null,
}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const payload = {
        ...doc,
        reversalNumber: reversalNumberFor(now + attempt),
      };
      const created = session
        ? (await Reversal.create([payload], { session }))[0]
        : await Reversal.create(payload);
      return { created, duplicate: null };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const duplicateByKey = await withOptionalSession(
        Reversal.findOne({ stayId, idempotencyKey }),
        session
      ).lean();
      if (duplicateByKey) return { created: null, duplicate: duplicateByKey };
      const duplicateByPayment = await withOptionalSession(
        Reversal.findOne({ paymentId }),
        session
      ).lean();
      if (duplicateByPayment) {
        return { created: null, duplicate: duplicateByPayment };
      }
    }
  }
  throw conflict("Could not allocate a unique reversal number; retry");
}

function paymentRequestHash({
  stayId,
  amountMinor,
  method,
  currency = HOTEL_PAYMENT_CURRENCY,
}) {
  const canonical = JSON.stringify({
    stayId: String(stayId),
    amountMinor,
    method,
    currency,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

async function audit(connection, event) {
  await safeRecordHotelAudit(connection, event);
}

async function auditRejected({
  connection,
  actor,
  request,
  stay = null,
  payment = null,
  reason,
  metadata = {},
}) {
  await audit(connection, {
    action: HOTEL_AUDIT_ACTIONS.PAYMENT_REJECTED,
    outcome: "FAILURE",
    actorUserId: actor?.id ?? null,
    actorRole: actor?.role ?? null,
    entityType: payment ? "HotelPayment" : "Stay",
    entityId: idString(payment ?? stay),
    metadata: {
      reason,
      stayId: idString(stay),
      paymentId: idString(payment),
      ...metadata,
    },
    request,
  });
}

async function findStay(connection, id) {
  const normalizedId = validateObjectIdString(id, "id");
  const Stay = getStayModel(connection);
  const stay = await Stay.findById(normalizedId).lean();
  if (!stay) throw notFound();
  return stay;
}

async function findPayment(connection, id) {
  const normalizedId = validateObjectIdString(id, "id");
  const Payment = getHotelPaymentModel(connection);
  const payment = await Payment.findById(normalizedId).lean();
  if (!payment) throw notFound("Payment not found");
  return payment;
}

function existingMatches(existing, requestHash) {
  if (
    typeof existing?.requestHash === "string" &&
    existing.requestHash.length > 0
  ) {
    return existing.requestHash === requestHash;
  }

  const amountMinor = paymentMinorUnits(existing);
  if (amountMinor == null) return false;
  return (
    paymentRequestHash({
      stayId: existing.stayId,
      amountMinor,
      method: existing.method,
      currency: existing.currency ?? HOTEL_PAYMENT_CURRENCY,
    }) === requestHash
  );
}

async function replayExistingPayment({
  connection,
  existing,
  stay,
  requestHash,
  actor,
  request,
}) {
  if (!existingMatches(existing, requestHash)) {
    await auditRejected({
      connection,
      actor,
      request,
      stay,
      payment: existing,
      reason: "IDEMPOTENCY_KEY_CONFLICT",
      metadata: {
        idempotencyKeyHash: hashAuditValue(existing.idempotencyKey),
      },
    });
    throw conflict(
      "Idempotency key was already used with different payment details",
      "idempotencyKey"
    );
  }

  const folio = await buildHotelFolio({ connection, stay });
  await audit(connection, {
    action: HOTEL_AUDIT_ACTIONS.PAYMENT_REPLAYED,
    outcome: "SUCCESS",
    actorUserId: actor?.id ?? null,
    actorRole: actor?.role ?? null,
    entityType: "HotelPayment",
    entityId: idString(existing),
    metadata: {
      paymentId: idString(existing),
      paymentNumber: existing.paymentNumber ?? null,
      stayId: idString(stay),
      amountMinor: paymentMinorUnits(existing),
      method: existing.method ?? null,
      status: existing.status ?? null,
      replayed: true,
      idempotencyKeyHash: hashAuditValue(existing.idempotencyKey),
    },
    request,
  });

  return {
    payment: toSafeHotelPayment(existing),
    folio,
    created: false,
    replayed: true,
    changed: false,
  };
}

async function withPaymentLock({ connection, stay, now, fn }) {
  if (!stay?.roomId) {
    throw conflict("Stay has no room; payment cannot be processed", "roomId");
  }
  return withHotelRoomBookingLocks({
    connection,
    roomIds: [stay.roomId],
    now,
    busyMessage: "Payment is being processed; retry shortly",
    busyField: "stayId",
    fn,
  });
}

async function createPaymentWithUniqueNumber({
  Payment,
  doc,
  stayId,
  idempotencyKey,
  now,
  session = null,
}) {
  let lastError = null;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const payload = {
        ...doc,
        paymentNumber: paymentNumberFor(now + attempt),
      };
      const created = session
        ? (await Payment.create([payload], { session }))[0]
        : await Payment.create(payload);
      return { created, duplicate: null };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      lastError = error;
      const duplicate = await withOptionalSession(
        Payment.findOne({
          stayId,
          idempotencyKey,
        }),
        session
      ).lean();
      if (duplicate) return { created: null, duplicate };
    }
  }

  throw new HotelApiError({
    code: HOTEL_ERROR_CODES.CONFLICT,
    message: "Could not allocate a unique payment number; retry",
    status: 409,
    expose: true,
    details: { field: "paymentNumber" },
    cause: lastError,
  });
}

export async function recordStayPaymentUnlocked({
  connection,
  stay,
  validated,
  actor = null,
  request = null,
  now = Date.now(),
  session = null,
} = {}) {
  const actorUserId = resolveActorId(actor);
  const Payment = getHotelPaymentModel(connection);
  const requestHash = paymentRequestHash({
    stayId: String(stay._id),
    amountMinor: validated.amountMinor,
    method: validated.method,
    currency: HOTEL_PAYMENT_CURRENCY,
  });

  const existing = await withOptionalSession(
    Payment.findOne({
      stayId: stay._id,
      idempotencyKey: validated.idempotencyKey,
    }),
    session
  ).lean();
  if (existing) {
    return replayExistingPayment({
      connection,
      existing,
      stay,
      requestHash,
      actor,
      request,
    });
  }

  if (!["IN_HOUSE", "CHECKED_OUT"].includes(stay.status)) {
    await auditRejected({
      connection,
      actor,
      request,
      stay,
      reason: "STAY_NOT_PAYABLE",
      metadata: {
        status: stay.status ?? null,
        amountMinor: validated.amountMinor,
        method: validated.method,
      },
    });
    throw conflict(
      "Payments can only be recorded for IN_HOUSE or CHECKED_OUT stays",
      "stayId"
    );
  }

  const folio = await buildHotelFolio({
    connection,
    stay,
    actorRole: actor?.role ?? null,
    now,
    session,
  });
  if (!folio.available) {
    throw paymentRecordsUnavailable();
  }
  if (stay.status === "CHECKED_OUT" && !folio.finalized) {
    await auditRejected({
      connection,
      actor,
      request,
      stay,
      reason: "FOLIO_NOT_FINALIZED",
      metadata: {
        status: stay.status ?? null,
        chargeRule: stay.chargeRule ?? null,
        billableNights: stay.billableNights ?? null,
        totalCharges: stay.totalCharges ?? null,
      },
    });
    throw conflict(
      "Stay charges are not finalized; payment cannot be recorded",
      "totalCharges"
    );
  }
  if (stay.status === "IN_HOUSE" && folio.payableCapMinor == null) {
    await auditRejected({
      connection,
      actor,
      request,
      stay,
      reason: "PAYABLE_CAP_UNAVAILABLE",
      metadata: {
        status: stay.status ?? null,
        nightlyRate: stay.nightlyRate ?? null,
        checkedInAt: stay.checkedInAt ?? null,
      },
    });
    throw conflict(
      "Stay payable balance is unavailable; payment cannot be recorded",
      "totalCharges"
    );
  }
  if (folio.outstandingBalanceMinor == null) {
    await auditRejected({
      connection,
      actor,
      request,
      stay,
      reason: "OUTSTANDING_BALANCE_UNAVAILABLE",
    });
    throw conflict(
      "Stay balance is unavailable; payment cannot be recorded",
      "totalCharges"
    );
  }
  if (validated.amountMinor > folio.outstandingBalanceMinor) {
    await auditRejected({
      connection,
      actor,
      request,
      stay,
      reason: "OVERPAYMENT",
      metadata: {
        amountMinor: validated.amountMinor,
        outstandingBalanceMinor: folio.outstandingBalanceMinor,
        totalChargesMinor: folio.totalChargesMinor,
        totalPaidMinor: folio.totalPaidMinor,
        overpaymentPolicy: HOTEL_PAYMENT_OVERPAYMENT_POLICY,
      },
    });
    throw overpaymentError(folio);
  }

  const { created, duplicate } = await createPaymentWithUniqueNumber({
    Payment,
    stayId: stay._id,
    idempotencyKey: validated.idempotencyKey,
    now,
    session,
    doc: {
      stayId: stay._id,
      reservationId: stay.reservationId,
      guestId: stay.guestId,
      amountMinor: validated.amountMinor,
      currency: HOTEL_PAYMENT_CURRENCY,
      method: validated.method,
      status: "RECORDED",
      idempotencyKey: validated.idempotencyKey,
      requestHash,
      actorUserId,
      recordedAt: new Date(now),
    },
  });

  if (duplicate) {
    return replayExistingPayment({
      connection,
      existing: duplicate,
      stay,
      requestHash,
      actor,
      request,
    });
  }

  const updatedFolio = await buildHotelFolio({
    connection,
    stay,
    actorRole: actor?.role ?? null,
    now,
    session,
  });
  await audit(connection, {
    action: HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
    outcome: "SUCCESS",
    actorUserId,
    actorRole: actor?.role ?? null,
    entityType: "HotelPayment",
    entityId: idString(created),
    session,
    metadata: {
      paymentId: idString(created),
      paymentNumber: created.paymentNumber ?? null,
      stayId: idString(stay),
      reservationId: idString(stay.reservationId),
      guestId: idString(stay.guestId),
      amountMinor: validated.amountMinor,
      amount: fromHotelMinorUnits(validated.amountMinor),
      currency: HOTEL_PAYMENT_CURRENCY,
      method: validated.method,
      status: "RECORDED",
      idempotencyKeyHash: hashAuditValue(validated.idempotencyKey),
      totalChargesMinor: updatedFolio.totalChargesMinor,
      totalPaidMinor: updatedFolio.totalPaidMinor,
      outstandingBalanceMinor: updatedFolio.outstandingBalanceMinor,
      settlementStatus: updatedFolio.settlementStatus,
    },
    request,
  });

  return {
    payment: toSafeHotelPayment(created),
    folio: updatedFolio,
    created: true,
    replayed: false,
    changed: true,
  };
}

export async function recordStayPayment({
  connection,
  stayId,
  input = {},
  actor = null,
  request = null,
  now = Date.now(),
} = {}) {
  const validated = validateHotelPaymentPayload(input ?? {});
  const normalizedStayId = validateObjectIdString(stayId, "id");
  const initialStay = await findStay(connection, normalizedStayId);

  return withPaymentLock({
    connection,
    stay: initialStay,
    now,
    fn: async () => {
      return runHotelTransaction(connection, async (session) => {
        const stay = await findStay(connection, normalizedStayId);
        return recordStayPaymentUnlocked({
          connection,
          stay,
          validated,
          actor,
          request,
          now,
          session,
        });
      });
    },
  });
}

// Append-only refund/reversal. The original HotelPayment row is immutable;
// this writes a new HotelPaymentReversal and lets the folio subtract it. Callers
// must explicitly confirm the real refund happened and provide a refund
// reference plus a reason. `paymentReference` must identify the payment being
// reversed so a mistaken id cannot silently refund another guest's payment.
export async function reverseHotelPayment({
  connection,
  paymentId,
  input = {},
  actor = null,
  request = null,
  now = Date.now(),
} = {}) {
  const validated = validateHotelPaymentReversalPayload(input ?? {});
  const normalizedPaymentId = validateObjectIdString(paymentId, "id");
  const actorUserId = resolveActorId(actor);
  const Reversal = getHotelPaymentReversalModel(connection);
  const initialPayment = await findPayment(connection, normalizedPaymentId);
  const initialStay = await findStay(connection, initialPayment.stayId);

  return withPaymentLock({
    connection,
    stay: initialStay,
    now,
    fn: async () => {
      return runHotelTransaction(connection, async (session) => {
        const stay = await findStay(connection, initialPayment.stayId);
        const payment = await findPayment(connection, normalizedPaymentId);

        if (
          stay.status === "CHECKED_OUT" &&
          !canHotel(
            actor?.role,
            HOTEL_PERMISSIONS.BILLING_PAYMENT_VOID_POST_CHECKOUT
          )
        ) {
          await auditRejected({
            connection,
            actor,
            request,
            stay,
            payment,
            reason: "POST_CHECKOUT_REVERSAL_FORBIDDEN",
            metadata: {
              stayStatus: stay.status,
            },
          });
          throw new HotelApiError({
            code: HOTEL_ERROR_CODES.FORBIDDEN,
            message: "Only a manager may refund a payment after check-out",
            status: 403,
            expose: true,
          });
        }

        if (payment.status !== "RECORDED") {
          await auditRejected({
            connection,
            actor,
            request,
            stay,
            payment,
            reason: "PAYMENT_NOT_REVERSIBLE",
            metadata: { paymentStatus: payment.status ?? null },
          });
          throw conflict(
            "Payment cannot be reversed in its current state",
            "status"
          );
        }

        if (
          !sameReference(
            validated.paymentReference,
            payment.paymentNumber,
            payment._id
          )
        ) {
          await auditRejected({
            connection,
            actor,
            request,
            stay,
            payment,
            reason: "PAYMENT_REFERENCE_MISMATCH",
            metadata: {
              paymentNumber: payment.paymentNumber ?? null,
            },
          });
          throw conflict(
            "paymentReference does not identify this payment",
            "paymentReference"
          );
        }

        const amountMinor = paymentMinorUnits(payment);
        if (amountMinor == null) {
          throw conflict("Payment amount is invalid", "amount");
        }

        let linkedCharge = null;
        if (
          connection?.models?.HotelFolioCharge ||
          typeof connection?.model === "function"
        ) {
          const Charge = getHotelFolioChargeModel(connection);
          linkedCharge = await withOptionalSession(
            Charge.findOne({ paymentId: payment._id }),
            session
          ).lean();
        }

        if (validated.chargeReference) {
          if (
            !linkedCharge ||
            !sameReference(
              validated.chargeReference,
              linkedCharge.chargeNumber,
              linkedCharge._id
            )
          ) {
            await auditRejected({
              connection,
              actor,
              request,
              stay,
              payment,
              reason: "CHARGE_REFERENCE_MISMATCH",
              metadata: {
                chargeReferenceProvided: true,
                linkedChargeId: idString(linkedCharge),
              },
            });
            throw conflict(
              "chargeReference does not identify the charge linked to this payment",
              "chargeReference"
            );
          }
        }

        if (linkedCharge && linkedCharge.status !== "VOIDED") {
          await auditRejected({
            connection,
            actor,
            request,
            stay,
            payment,
            reason: "LINKED_CHARGE_NOT_VOIDED",
            metadata: {
              chargeId: idString(linkedCharge),
              chargeStatus: linkedCharge.status ?? null,
            },
          });
          throw conflict(
            "Void the linked folio charge before refunding its payment",
            "chargeId"
          );
        }

        const chargeId = linkedCharge ? linkedCharge._id : null;
        const requestHash = reversalRequestHash({
          paymentId: payment._id,
          stayId: stay._id,
          amountMinor,
          reason: validated.reason,
          refundReference: validated.refundReference,
          refundDetails: validated.refundDetails,
          chargeId,
        });

        const existingByKey = await withOptionalSession(
          Reversal.findOne({
            stayId: stay._id,
            idempotencyKey: validated.idempotencyKey,
          }),
          session
        ).lean();

        const replay = async (existing, replayed) => {
          if (existing.requestHash !== requestHash) {
            await auditRejected({
              connection,
              actor,
              request,
              stay,
              payment,
              reason: "REVERSAL_IDEMPOTENCY_KEY_CONFLICT",
              metadata: {
                idempotencyKeyHash: hashAuditValue(validated.idempotencyKey),
                reversalId: idString(existing),
              },
            });
            throw conflict(
              "Idempotency key was already used with different reversal details",
              "idempotencyKey"
            );
          }
          const folio = await buildHotelFolio({
            connection,
            stay,
            actorRole: actor?.role ?? null,
            now,
            session,
          });
          await audit(connection, {
            action: HOTEL_AUDIT_ACTIONS.PAYMENT_REVERSAL_REPLAYED,
            outcome: "SUCCESS",
            actorUserId,
            actorRole: actor?.role ?? null,
            entityType: "HotelPaymentReversal",
            entityId: idString(existing),
            session,
            metadata: {
              paymentId: idString(payment),
              paymentNumber: payment.paymentNumber ?? null,
              stayId: idString(stay),
              reversalId: idString(existing),
              reversalNumber: existing.reversalNumber ?? null,
              amountMinor,
              replayed,
              idempotencyKeyHash: hashAuditValue(validated.idempotencyKey),
            },
            request,
          });
          return {
            payment: toSafeHotelPayment(payment),
            reversal: toSafeHotelPaymentReversal(existing),
            folio,
            changed: false,
            replayed: true,
            refunded: true,
          };
        };

        if (existingByKey) {
          return replay(existingByKey, true);
        }

        const existingByPayment = await withOptionalSession(
          Reversal.findOne({ paymentId: payment._id }),
          session
        ).lean();
        if (existingByPayment) {
          if (existingByPayment.idempotencyKey === validated.idempotencyKey) {
            return replay(existingByPayment, true);
          }
          await auditRejected({
            connection,
            actor,
            request,
            stay,
            payment,
            reason: "PAYMENT_ALREADY_REVERSED",
            metadata: {
              reversalId: idString(existingByPayment),
              reversalNumber: existingByPayment.reversalNumber ?? null,
            },
          });
          throw conflict(
            "Payment has already been reversed; a second reversal is not allowed",
            "paymentId"
          );
        }

        const { created, duplicate } = await createReversalWithUniqueNumber({
          Reversal,
          stayId: stay._id,
          paymentId: payment._id,
          idempotencyKey: validated.idempotencyKey,
          now,
          session,
          doc: {
            paymentId: payment._id,
            stayId: stay._id,
            reservationId: stay.reservationId ?? null,
            guestId: stay.guestId ?? null,
            chargeId,
            paymentNumber: payment.paymentNumber ?? "",
            chargeNumber: linkedCharge?.chargeNumber ?? "",
            amountMinor,
            currency: HOTEL_PAYMENT_CURRENCY,
            method: payment.method,
            status: "RECORDED",
            reason: validated.reason,
            refundReference: validated.refundReference,
            refundDetails: validated.refundDetails,
            idempotencyKey: validated.idempotencyKey,
            requestHash,
            actorUserId,
            recordedAt: new Date(now),
          },
        });

        if (duplicate) {
          if (duplicate.idempotencyKey === validated.idempotencyKey) {
            return replay(duplicate, true);
          }
          await auditRejected({
            connection,
            actor,
            request,
            stay,
            payment,
            reason: "PAYMENT_ALREADY_REVERSED",
            metadata: {
              reversalId: idString(duplicate),
              reversalNumber: duplicate.reversalNumber ?? null,
            },
          });
          throw conflict(
            "Payment has already been reversed; a second reversal is not allowed",
            "paymentId"
          );
        }

        const folio = await buildHotelFolio({
          connection,
          stay,
          actorRole: actor?.role ?? null,
          now,
          session,
        });
        await audit(connection, {
          action: HOTEL_AUDIT_ACTIONS.PAYMENT_REVERSAL_RECORDED,
          outcome: "SUCCESS",
          actorUserId,
          actorRole: actor?.role ?? null,
          entityType: "HotelPaymentReversal",
          entityId: idString(created),
          session,
          metadata: {
            paymentId: idString(payment),
            paymentNumber: payment.paymentNumber ?? null,
            stayId: idString(stay),
            reservationId: idString(stay.reservationId),
            guestId: idString(stay.guestId),
            reversalId: idString(created),
            reversalNumber: created.reversalNumber ?? null,
            chargeId: idString(linkedCharge),
            chargeNumber: linkedCharge?.chargeNumber ?? null,
            amountMinor,
            amount: fromHotelMinorUnits(amountMinor),
            currency: HOTEL_PAYMENT_CURRENCY,
            method: payment.method ?? null,
            reason: validated.reason,
            refundReference: validated.refundReference,
            refundDetails: validated.refundDetails,
            originalPaymentStatus: payment.status,
            originalPaymentImmutable: true,
            idempotencyKeyHash: hashAuditValue(validated.idempotencyKey),
            totalChargesMinor: folio.totalChargesMinor,
            grossPaidMinor: folio.grossPaidMinor,
            totalReversedMinor: folio.totalReversedMinor,
            totalPaidMinor: folio.totalPaidMinor,
            outstandingBalanceMinor: folio.outstandingBalanceMinor,
            settlementStatus: folio.settlementStatus,
          },
          request,
        });

        return {
          payment: toSafeHotelPayment(payment),
          reversal: toSafeHotelPaymentReversal(created),
          folio,
          changed: true,
          replayed: false,
          refunded: true,
        };
      });
    },
  });
}

// Backwards-compatible alias for the old endpoint name. It now records an
// append-only reversal; it never mutates the original payment.
export async function voidHotelPayment(args = {}) {
  return reverseHotelPayment(args);
}

export async function getStayFolio({
  connection,
  stayId,
  actorRole = null,
  now = Date.now(),
} = {}) {
  const stay = await findStay(connection, stayId);
  const folio = await buildHotelFolio({ connection, stay, actorRole, now });
  return { folio };
}

export async function getHotelPayment({ connection, id } = {}) {
  const payment = await findPayment(connection, id);
  let folio = null;

  try {
    folio = await getHotelFolio({
      connection,
      stayId: payment.stayId,
    });
  } catch (error) {
    if (error?.status !== 404) throw error;
  }

  return {
    payment: toSafeHotelPayment(payment),
    folio: toHotelFolioSummary(folio),
  };
}
