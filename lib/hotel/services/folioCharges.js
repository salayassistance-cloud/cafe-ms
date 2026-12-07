// Hotel-only Room Services / Folio Charge service.
//
// Charges are append-only line items linked to an IN_HOUSE Stay. Posted amounts
// are stored in integer minor units (santim) computed server-side from
// unitAmountMinor * quantity. Only MANAGER may void a POSTED charge (non-
// destructive POSTED -> VOIDED transition with mandatory reason).
//
// Concurrency:
// - Every write acquires `withHotelRoomBookingLocks` on `stay.roomId` so
//   charge posting, voiding, and check-out serialize per room.
// - `stayId + idempotencyKey` unique index is defined on the model as a durable
//   backstop; the room lock serializes writers even before indexes are built.

import crypto from "crypto";

import {
  HOTEL_FOLIO_CHARGE_ID_PREFIX,
  HOTEL_PAYMENT_CURRENCY,
} from "../constants.js";
import {
  hashAuditValue,
  HOTEL_AUDIT_ACTIONS,
  safeRecordHotelAudit,
} from "../audit.js";
import {
  assertHotelPermission,
  HOTEL_PERMISSIONS,
} from "../auth/authorization.js";
import { formatHotelLocalDate } from "../dates.js";
import {
  HOTEL_ERROR_CODES,
  HotelApiError,
} from "../errors.js";
import {
  folioChargeMinorUnits,
  folioChargeUnitMinorUnits,
  getHotelFolioChargeModel,
  toSafeHotelFolioCharge,
} from "../models/folioCharge.js";
import {
  getHotelPaymentModel,
  toSafeHotelPayment,
} from "../models/hotelPayment.js";
import { getStayModel } from "../models/stay.js";
import {
  addHotelMinorUnits,
  fromHotelMinorUnits,
} from "../money.js";
import {
  validateHotelFolioChargePayload,
  validateHotelFolioChargeVoidPayload,
  validateObjectIdString,
} from "../validation.js";
import { withHotelRoomBookingLocks } from "./bookingLocks.js";
import { buildHotelFolio } from "./folio.js";
import { runHotelTransaction, withOptionalSession } from "./hotelTransaction.js";
import { recordStayPaymentUnlocked } from "./payments.js";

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

function idString(value) {
  const id = value?._id ?? value;
  return id ? String(id) : null;
}

function resolveActorId(actor) {
  const id = actor?.id ?? actor?._id ?? actor;
  const value = id ? String(id) : "";
  return value && OBJECT_ID_RE.test(value) ? value : null;
}

function chargeNumberFor(now) {
  const datePart = formatHotelLocalDate(new Date(now)).replaceAll("-", "");
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${HOTEL_FOLIO_CHARGE_ID_PREFIX}-${datePart}-${suffix}`;
}

export function folioChargeRequestHash({
  stayId,
  category,
  description,
  quantity,
  unit,
  unitAmountMinor,
  amountMinor,
  currency = HOTEL_PAYMENT_CURRENCY,
  settlementMode = null,
  paymentMethod = null,
  deferredReason = "",
}) {
  const canonical = JSON.stringify({
    stayId: String(stayId),
    category,
    description,
    quantity,
    unit,
    unitAmountMinor,
    amountMinor,
    currency,
    settlementMode: settlementMode ?? null,
    paymentMethod: paymentMethod ?? null,
    deferredReason: deferredReason ?? "",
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
  charge = null,
  reason,
  metadata = {},
}) {
  await audit(connection, {
    action: HOTEL_AUDIT_ACTIONS.FOLIO_CHARGE_REJECTED,
    outcome: "FAILURE",
    actorUserId: resolveActorId(actor),
    actorRole: actor?.role ?? null,
    entityType: charge ? "HotelFolioCharge" : "Stay",
    entityId: idString(charge ?? stay),
    metadata: {
      reason,
      stayId: idString(stay),
      chargeId: idString(charge),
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

async function findCharge(connection, id) {
  const normalizedId = validateObjectIdString(id, "id");
  const Charge = getHotelFolioChargeModel(connection);
  const charge = await Charge.findById(normalizedId).lean();
  if (!charge) throw notFound("Folio charge not found");
  return charge;
}

function existingMatches(existing, requestHash) {
  if (
    typeof existing?.requestHash === "string" &&
    existing.requestHash.length > 0
  ) {
    return existing.requestHash === requestHash;
  }
  const amountMinor = folioChargeMinorUnits(existing);
  const unitAmountMinor = folioChargeUnitMinorUnits(existing);
  if (amountMinor == null || unitAmountMinor == null) return false;
  return (
    folioChargeRequestHash({
      stayId: existing.stayId,
      category: existing.category,
      description: existing.description,
      quantity: existing.quantity,
      unit: existing.unit,
      unitAmountMinor,
      amountMinor,
      currency: existing.currency ?? HOTEL_PAYMENT_CURRENCY,
    }) === requestHash
  );
}

async function replayExistingCharge({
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
      charge: existing,
      reason: "IDEMPOTENCY_KEY_REUSED",
      metadata: {
        idempotencyKeyHash: hashAuditValue(existing.idempotencyKey),
      },
    });
    throw conflict(
      "Idempotency key was already used with different charge details",
      "idempotencyKey"
    );
  }

  await audit(connection, {
    action: HOTEL_AUDIT_ACTIONS.FOLIO_CHARGE_REPLAYED,
    outcome: "SUCCESS",
    actorUserId: resolveActorId(actor),
    actorRole: actor?.role ?? null,
    entityType: "HotelFolioCharge",
    entityId: idString(existing),
    metadata: {
      chargeId: idString(existing),
      chargeNumber: existing.chargeNumber ?? null,
      stayId: idString(stay),
      amountMinor: folioChargeMinorUnits(existing),
      idempotencyKeyHash: hashAuditValue(existing.idempotencyKey),
    },
    request,
  });

  let replayedPayment = null;
  if (existing?.paymentId) {
    try {
      const Payment = getHotelPaymentModel(connection);
      const payDoc = await Payment.findById(existing.paymentId).lean();
      if (payDoc) replayedPayment = toSafeHotelPayment(payDoc);
    } catch {
      replayedPayment = null;
    }
  }
  let folio = null;
  try {
    folio = await buildHotelFolio({
      connection,
      stay,
      actorRole: actor?.role ?? null,
    });
  } catch {
    folio = null;
  }

  return {
    charge: toSafeHotelFolioCharge(existing),
    payment: replayedPayment,
    folio,
    created: false,
    replayed: true,
    changed: false,
  };
}

function isDuplicateIdempotencyError(error, keyPattern) {
  if (error?.code !== 11000) return false;
  if (!error.keyPattern) return true;
  return Object.keys(error.keyPattern).some((key) => keyPattern.includes(key));
}

async function createChargeWithUniqueNumber({
  Charge,
  stayId,
  idempotencyKey,
  now,
  doc,
  session = null,
}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const payload = {
        ...doc,
        chargeNumber: chargeNumberFor(now + attempt),
      };
      const created = session
        ? (await Charge.create([payload], { session }))[0]
        : await Charge.create(payload);
      return { created, duplicate: null };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      if (isDuplicateIdempotencyError(error, ["idempotencyKey", "stayId"])) {
        const duplicate = await withOptionalSession(
          Charge.findOne({
            stayId,
            idempotencyKey,
          }),
          session
        ).lean();
        if (duplicate) return { created: null, duplicate };
      }
      if (!isDuplicateIdempotencyError(error, ["chargeNumber"])) throw error;
    }
  }
  throw conflict("Unable to allocate a unique charge number; retry");
}

function withChargeLock({ connection, stay, now, fn }) {
  if (!stay?.roomId) {
    throw conflict("Stay has no room lock reference", "roomId");
  }
  return withHotelRoomBookingLocks({
    connection,
    roomIds: [stay.roomId],
    now,
    busyMessage: "Stay billing is busy; retry shortly",
    busyField: "stayId",
    fn,
  });
}

export async function listStayCharges({ connection, stayId } = {}) {
  const stay = await findStay(connection, stayId);
  const Charge = getHotelFolioChargeModel(connection);
  const rows = await Charge.find({ stayId: stay._id })
    .sort({ postedAt: 1, _id: 1 })
    .lean();

  const charges = rows.map(toSafeHotelFolioCharge);
  const postedMinors = [];
  for (const row of rows) {
    if (row.status === "POSTED") {
      const minor = folioChargeMinorUnits(row);
      if (minor != null) postedMinors.push(minor);
    }
  }
  const roomServicesTotalMinor = addHotelMinorUnits(postedMinors);
  return {
    stayId: idString(stay),
    currency: HOTEL_PAYMENT_CURRENCY,
    charges,
    chargesCount: rows.length,
    postedCount: postedMinors.length,
    roomServicesTotalMinor,
    roomServicesTotal: fromHotelMinorUnits(roomServicesTotalMinor),
  };
}

export async function postStayCharge({
  connection,
  stayId,
  input = {},
  actor = null,
  request = null,
  now = Date.now(),
} = {}) {
  const normalizedStayId = validateObjectIdString(stayId, "id");
  const validated = validateHotelFolioChargePayload(input ?? {});
  const actorUserId = resolveActorId(actor);
  const Charge = getHotelFolioChargeModel(connection);
  const initialStay = await findStay(connection, normalizedStayId);

  const requestHash = folioChargeRequestHash({
    stayId: initialStay._id,
    category: validated.category,
    description: validated.description,
    quantity: validated.quantity,
    unit: validated.unit,
    unitAmountMinor: validated.unitAmountMinor,
    amountMinor: validated.amountMinor,
    currency: HOTEL_PAYMENT_CURRENCY,
    settlementMode: validated.settlementMode,
    paymentMethod: validated.paymentMethod,
    deferredReason: validated.deferredReason,
  });

  return withChargeLock({
    connection,
    stay: initialStay,
    now,
    fn: async () => {
      const stay = await findStay(connection, normalizedStayId);

      const existing = await Charge.findOne({
        stayId: stay._id,
        idempotencyKey: validated.idempotencyKey,
      }).lean();
      if (existing) {
        return replayExistingCharge({
          connection,
          existing,
          stay,
          requestHash,
          actor,
          request,
        });
      }

      if (stay.status !== "IN_HOUSE") {
        await auditRejected({
          connection,
          actor,
          request,
          stay,
          reason: "STAY_NOT_IN_HOUSE",
          metadata: {
            status: stay.status ?? null,
            amountMinor: validated.amountMinor,
            category: validated.category,
          },
        });
        throw conflict(
          "Room service charges can only be posted to an IN_HOUSE stay",
          "stayId"
        );
      }

      if (!stay.roomId) {
        throw conflict("Stay has no room reference", "roomId");
      }

      const nowDate = new Date(now);
      const isDeferred = validated.settlementMode === "PAY_AT_CHECKOUT";

      const txResult = await runHotelTransaction(connection, async (session) => {
        const { created, duplicate } = await createChargeWithUniqueNumber({
          Charge,
          stayId: stay._id,
          idempotencyKey: validated.idempotencyKey,
          now,
          session,
          doc: {
            stayId: stay._id,
            reservationId: stay.reservationId ?? null,
            guestId: stay.guestId ?? null,
            roomId: stay.roomId,
            sourceType: "HOTEL_INCIDENTAL",
            category: validated.category,
            description: validated.description,
            quantity: validated.quantity,
            unit: validated.unit,
            unitAmountMinor: validated.unitAmountMinor,
            amountMinor: validated.amountMinor,
            currency: HOTEL_PAYMENT_CURRENCY,
            status: "POSTED",
            idempotencyKey: validated.idempotencyKey,
            requestHash,
            actorUserId,
            postedAt: nowDate,
            settlementMode: validated.settlementMode,
            deferredReason: isDeferred ? validated.deferredReason : "",
            deferredAuthorizedBy: isDeferred ? actorUserId : null,
            deferredAuthorizedAt: isDeferred ? nowDate : null,
            paymentId: null,
          },
        });

        if (duplicate) {
          return { duplicate };
        }

        let paymentResult = null;
        if (validated.settlementMode === "PAY_NOW") {
          paymentResult = await recordStayPaymentUnlocked({
            connection,
            stay,
            validated: {
              amountMinor: validated.amountMinor,
              method: validated.paymentMethod,
              idempotencyKey: `${validated.idempotencyKey}:pay`,
            },
            actor,
            request,
            now,
            session,
          });
          if (paymentResult?.payment?.id) {
            if (typeof Charge.updateOne === "function") {
              await Charge.updateOne(
                { _id: created._id },
                { $set: { paymentId: paymentResult.payment.id } },
                session ? { session } : undefined
              );
            }
            created.paymentId = paymentResult.payment.id;
          }
        }

        const folio =
          paymentResult?.folio ??
          (await buildHotelFolio({
            connection,
            stay,
            actorRole: actor?.role ?? null,
            now,
            session,
          }));

        return {
          created,
          duplicate: null,
          payment: paymentResult?.payment ?? null,
          folio,
        };
      });

      if (txResult.duplicate) {
        return replayExistingCharge({
          connection,
          existing: txResult.duplicate,
          stay,
          requestHash,
          actor,
          request,
        });
      }

      const { created, payment, folio } = txResult;

      if (isDeferred) {
        await audit(connection, {
          action: HOTEL_AUDIT_ACTIONS.DEFERRED_PAYMENT_AUTHORIZED,
          outcome: "SUCCESS",
          actorUserId,
          actorRole: actor?.role ?? null,
          entityType: "HotelFolioCharge",
          entityId: idString(created),
          metadata: {
            chargeId: idString(created),
            chargeNumber: created.chargeNumber ?? null,
            stayId: idString(stay),
            targetType: "ROOM_SERVICE_CHARGE",
            amountMinor: validated.amountMinor,
            currency: HOTEL_PAYMENT_CURRENCY,
            deferredReason: validated.deferredReason,
          },
          request,
        });
      }

      await audit(connection, {
        action: HOTEL_AUDIT_ACTIONS.FOLIO_CHARGE_POSTED,
        outcome: "SUCCESS",
        actorUserId,
        actorRole: actor?.role ?? null,
        entityType: "HotelFolioCharge",
        entityId: idString(created),
        metadata: {
          chargeId: idString(created),
          chargeNumber: created.chargeNumber ?? null,
          stayId: idString(stay),
          reservationId: idString(stay.reservationId),
          guestId: idString(stay.guestId),
          roomId: idString(stay.roomId),
          category: validated.category,
          quantity: validated.quantity,
          unitAmountMinor: validated.unitAmountMinor,
          amountMinor: validated.amountMinor,
          amount: fromHotelMinorUnits(validated.amountMinor),
          currency: HOTEL_PAYMENT_CURRENCY,
          status: "POSTED",
          settlementMode: validated.settlementMode,
          paymentId: payment?.id ?? null,
          idempotencyKeyHash: hashAuditValue(validated.idempotencyKey),
        },
        request,
      });

      return {
        charge: toSafeHotelFolioCharge(created),
        payment,
        folio,
        created: true,
        replayed: false,
        changed: true,
      };
    },
  });
}

export async function voidStayCharge({
  connection,
  chargeId,
  stayId = null,
  input = {},
  actor = null,
  request = null,
  now = Date.now(),
} = {}) {
  assertHotelPermission(actor?.role, HOTEL_PERMISSIONS.BILLING_CHARGE_VOID);

  const normalizedChargeId = validateObjectIdString(chargeId, "id");
  const normalizedStayId =
    stayId != null ? validateObjectIdString(stayId, "stayId") : null;
  const validated = validateHotelFolioChargeVoidPayload(input ?? {});
  const actorUserId = resolveActorId(actor);
  const Charge = getHotelFolioChargeModel(connection);

  const initialCharge = await findCharge(connection, normalizedChargeId);
  if (normalizedStayId && String(initialCharge.stayId) !== normalizedStayId) {
    throw notFound("Folio charge not found for this stay");
  }
  const initialStay = await findStay(connection, initialCharge.stayId);

  return withChargeLock({
    connection,
    stay: initialStay,
    now,
    fn: async () => {
      const stay = await findStay(connection, initialCharge.stayId);
      const charge = await findCharge(connection, normalizedChargeId);
      if (String(charge.stayId) !== String(stay._id)) {
        throw notFound("Folio charge not found for this stay");
      }

      if (stay.status !== "IN_HOUSE") {
        await auditRejected({
          connection,
          actor,
          request,
          stay,
          charge,
          reason: "STAY_NOT_IN_HOUSE",
          metadata: {
            stayStatus: stay.status ?? null,
            chargeStatus: charge.status ?? null,
          },
        });
        throw conflict(
          "Room service charges can only be voided while the stay is IN_HOUSE",
          "stayId"
        );
      }

      if (charge.status === "VOIDED") {
        await audit(connection, {
          action: HOTEL_AUDIT_ACTIONS.FOLIO_CHARGE_VOID_REPLAYED,
          outcome: "SUCCESS",
          actorUserId,
          actorRole: actor?.role ?? null,
          entityType: "HotelFolioCharge",
          entityId: idString(charge),
          metadata: {
            chargeId: idString(charge),
            chargeNumber: charge.chargeNumber ?? null,
            stayId: idString(stay),
          },
          request,
        });
        return {
          charge: toSafeHotelFolioCharge(charge),
          replayed: true,
          changed: false,
        };
      }

      if (charge.status !== "POSTED") {
        throw conflict(
          `A ${charge.status} folio charge cannot be voided`,
          "status"
        );
      }

      const voidedAt = new Date(now);
      const updated = await Charge.findOneAndUpdate(
        { _id: charge._id, status: "POSTED" },
        {
          $set: {
            status: "VOIDED",
            voidedAt,
            voidedBy: actorUserId,
            voidReason: validated.reason,
          },
        },
        { returnDocument: "after", runValidators: true }
      ).lean();

      if (!updated) {
        const current = await findCharge(connection, normalizedChargeId);
        if (current.status === "VOIDED") {
          return {
            charge: toSafeHotelFolioCharge(current),
            replayed: true,
            changed: false,
          };
        }
        throw conflict(
          "Folio charge status changed concurrently; retry",
          "status"
        );
      }

      await audit(connection, {
        action: HOTEL_AUDIT_ACTIONS.FOLIO_CHARGE_VOIDED,
        outcome: "SUCCESS",
        actorUserId,
        actorRole: actor?.role ?? null,
        entityType: "HotelFolioCharge",
        entityId: idString(updated),
        metadata: {
          chargeId: idString(updated),
          chargeNumber: updated.chargeNumber ?? null,
          stayId: idString(stay),
          amountMinor: folioChargeMinorUnits(updated),
          voidReason: validated.reason,
        },
        request,
      });

      return {
        charge: toSafeHotelFolioCharge(updated),
        replayed: false,
        changed: true,
      };
    },
  });
}
