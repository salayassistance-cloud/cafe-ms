import mongoose from "mongoose";

import {
  HOTEL_PAYMENT_CURRENCY,
  HOTEL_PAYMENT_METHODS,
  HOTEL_PAYMENT_REVERSAL_STATUSES,
} from "../constants.js";
import {
  fromHotelMinorUnits,
  HOTEL_MAX_MONEY_MINOR,
} from "../money.js";

// A HotelPaymentReversal is an append-only record that a previously recorded
// HotelPayment was refunded/reversed outside the system. It never mutates or
// deletes the original payment: the payment row keeps status RECORDED, and the
// folio subtracts confirmed reversals from the paid total.
//
// `paymentId` is unique so a payment can be reversed at most once. That index
// is the durable backstop; the per-room lock plus the conditional first-write
// check serialize concurrent attempts even before indexes are deployed.
//
// Indexes are DEFINED here but never built automatically.

const HotelPaymentReversalSchema = new mongoose.Schema(
  {
    reversalNumber: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 40,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotelPayment",
      required: true,
    },
    stayId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Stay",
      required: true,
    },
    reservationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Reservation",
      default: null,
    },
    guestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Guest",
      default: null,
    },
    chargeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotelFolioCharge",
      default: null,
    },
    paymentNumber: {
      type: String,
      trim: true,
      maxlength: 40,
      default: "",
    },
    chargeNumber: {
      type: String,
      trim: true,
      maxlength: 40,
      default: "",
    },
    amountMinor: {
      type: Number,
      required: true,
      min: 1,
      max: HOTEL_MAX_MONEY_MINOR,
      validate: {
        validator: Number.isSafeInteger,
        message: "amountMinor must be an integer number of minor units",
      },
    },
    currency: {
      type: String,
      enum: [HOTEL_PAYMENT_CURRENCY],
      default: HOTEL_PAYMENT_CURRENCY,
      required: true,
    },
    method: {
      type: String,
      enum: HOTEL_PAYMENT_METHODS,
      required: true,
    },
    status: {
      type: String,
      enum: HOTEL_PAYMENT_REVERSAL_STATUSES,
      default: "RECORDED",
      required: true,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    refundReference: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
    },
    refundDetails: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
      match: /^[A-Za-z0-9._:-]+$/,
    },
    // SHA-256 of the normalized reversal request. Internal only; the serializer
    // never exposes it.
    requestHash: {
      type: String,
      required: true,
      match: /^[a-f0-9]{64}$/,
    },
    actorUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotelUser",
      default: null,
    },
    recordedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    timestamps: true,
    strict: "throw",
    versionKey: false,
    collection: "hotel_payment_reversals",
  }
);

HotelPaymentReversalSchema.index({ reversalNumber: 1 }, { unique: true });
HotelPaymentReversalSchema.index({ paymentId: 1 }, { unique: true });
HotelPaymentReversalSchema.index(
  { stayId: 1, idempotencyKey: 1 },
  { unique: true }
);
HotelPaymentReversalSchema.index({ stayId: 1, recordedAt: 1 });
HotelPaymentReversalSchema.index({ chargeId: 1, recordedAt: -1 });
HotelPaymentReversalSchema.index({ status: 1, recordedAt: -1 });

export function getHotelPaymentReversalModel(connection) {
  if (!connection?.models) {
    throw new Error("A dedicated Hotel Mongoose connection is required");
  }
  if (connection.models.HotelPaymentReversal) {
    return connection.models.HotelPaymentReversal;
  }
  if (typeof connection.model !== "function") {
    throw new Error("A dedicated Hotel Mongoose connection is required");
  }
  return connection.model(
    "HotelPaymentReversal",
    HotelPaymentReversalSchema,
    "hotel_payment_reversals"
  );
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function idString(value) {
  const id = value?._id ?? value;
  return id ? String(id) : null;
}

export function reversalMinorUnits(reversal) {
  if (
    typeof reversal?.amountMinor === "number" &&
    Number.isSafeInteger(reversal.amountMinor) &&
    reversal.amountMinor > 0
  ) {
    return reversal.amountMinor;
  }
  return null;
}

export function toSafeHotelPaymentReversal(reversal) {
  if (!reversal) return null;
  const amountMinor = reversalMinorUnits(reversal);

  return {
    id: idString(reversal),
    reversalNumber: reversal.reversalNumber ?? null,
    paymentId: idString(reversal.paymentId),
    paymentNumber: reversal.paymentNumber ?? null,
    stayId: idString(reversal.stayId),
    reservationId: idString(reversal.reservationId),
    guestId: idString(reversal.guestId),
    chargeId: idString(reversal.chargeId),
    chargeNumber: reversal.chargeNumber ?? null,
    amount: amountMinor == null ? null : fromHotelMinorUnits(amountMinor),
    amountMinor,
    currency: reversal.currency ?? null,
    method: reversal.method ?? null,
    status: reversal.status ?? null,
    reason: reversal.reason ?? "",
    refundReference: reversal.refundReference ?? "",
    refundDetails: reversal.refundDetails ?? "",
    actorUserId: idString(reversal.actorUserId),
    recordedAt: iso(reversal.recordedAt ?? reversal.createdAt),
    createdAt: iso(reversal.createdAt),
    updatedAt: iso(reversal.updatedAt),
  };
}

export { HotelPaymentReversalSchema };
