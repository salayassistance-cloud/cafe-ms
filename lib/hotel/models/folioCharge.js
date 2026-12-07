import mongoose from "mongoose";

import {
  HOTEL_FOLIO_CHARGE_CATEGORIES,
  HOTEL_FOLIO_CHARGE_DESCRIPTION_MAX_LENGTH,
  HOTEL_FOLIO_CHARGE_MAX_QUANTITY,
  HOTEL_FOLIO_CHARGE_SOURCE_TYPES,
  HOTEL_FOLIO_CHARGE_STATUSES,
  HOTEL_FOLIO_CHARGE_UNIT_MAX_LENGTH,
  HOTEL_DEFERRED_REASON_MAX_LENGTH,
  HOTEL_PAYMENT_CURRENCY,
  HOTEL_SETTLEMENT_MODES,
} from "../constants.js";
import {
  fromHotelMinorUnits,
  HOTEL_MAX_MONEY_MINOR,
} from "../money.js";

// A HotelFolioCharge is an append-only incidental or room-service charge line
// item on a Hotel Stay. Posted financial fields are immutable; corrections are
// non-destructive POSTED -> VOIDED transitions with a mandatory voidReason.
//
// `unitAmountMinor` and `amountMinor` are stored in integer minor units
// (santim). Indexes are defined here only and never auto-built; the per-room
// booking lock serializes writers in the application layer.

const HotelFolioChargeSchema = new mongoose.Schema(
  {
    chargeNumber: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 40,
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
    roomId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Room",
      required: true,
    },
    sourceType: {
      type: String,
      enum: HOTEL_FOLIO_CHARGE_SOURCE_TYPES,
      default: "HOTEL_INCIDENTAL",
      required: true,
    },
    category: {
      type: String,
      enum: HOTEL_FOLIO_CHARGE_CATEGORIES,
      required: true,
    },
    description: {
      type: String,
      required: true,
      trim: true,
      maxlength: HOTEL_FOLIO_CHARGE_DESCRIPTION_MAX_LENGTH,
    },
    quantity: {
      type: Number,
      required: true,
      min: 1,
      max: HOTEL_FOLIO_CHARGE_MAX_QUANTITY,
      validate: {
        validator: Number.isSafeInteger,
        message: "quantity must be a positive safe integer",
      },
    },
    unit: {
      type: String,
      required: true,
      trim: true,
      maxlength: HOTEL_FOLIO_CHARGE_UNIT_MAX_LENGTH,
    },
    unitAmountMinor: {
      type: Number,
      required: true,
      min: 1,
      max: HOTEL_MAX_MONEY_MINOR,
      validate: {
        validator: Number.isSafeInteger,
        message: "unitAmountMinor must be an integer number of minor units",
      },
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
    status: {
      type: String,
      enum: HOTEL_FOLIO_CHARGE_STATUSES,
      default: "POSTED",
      required: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
      match: /^[A-Za-z0-9._:-]+$/,
    },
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
    postedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    voidedAt: {
      type: Date,
      default: null,
    },
    voidedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotelUser",
      default: null,
    },
    voidReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    settlementMode: {
      type: String,
      enum: [...HOTEL_SETTLEMENT_MODES, null],
      default: null,
    },
    deferredReason: {
      type: String,
      trim: true,
      maxlength: HOTEL_DEFERRED_REASON_MAX_LENGTH,
      default: "",
    },
    deferredAuthorizedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotelUser",
      default: null,
    },
    deferredAuthorizedAt: {
      type: Date,
      default: null,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotelPayment",
      default: null,
    },
  },
  {
    timestamps: true,
    strict: "throw",
    versionKey: false,
    collection: "hotel_folio_charges",
  }
);

HotelFolioChargeSchema.index({ chargeNumber: 1 }, { unique: true });
HotelFolioChargeSchema.index({ stayId: 1, idempotencyKey: 1 }, { unique: true });
HotelFolioChargeSchema.index({ stayId: 1, postedAt: 1 });
HotelFolioChargeSchema.index({ status: 1, postedAt: 1 });
HotelFolioChargeSchema.index({ roomId: 1, postedAt: -1 });

export function getHotelFolioChargeModel(connection) {
  if (!connection?.models) {
    throw new Error("A dedicated Hotel Mongoose connection is required");
  }
  if (connection.models.HotelFolioCharge) {
    return connection.models.HotelFolioCharge;
  }
  if (typeof connection.model !== "function") {
    throw new Error("A dedicated Hotel Mongoose connection is required");
  }
  return connection.model(
    "HotelFolioCharge",
    HotelFolioChargeSchema,
    "hotel_folio_charges"
  );
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function folioChargeMinorUnits(charge) {
  if (
    typeof charge?.amountMinor === "number" &&
    Number.isSafeInteger(charge.amountMinor) &&
    charge.amountMinor > 0
  ) {
    return charge.amountMinor;
  }
  return null;
}

export function folioChargeUnitMinorUnits(charge) {
  if (
    typeof charge?.unitAmountMinor === "number" &&
    Number.isSafeInteger(charge.unitAmountMinor) &&
    charge.unitAmountMinor > 0
  ) {
    return charge.unitAmountMinor;
  }
  return null;
}

export function toSafeHotelFolioCharge(doc) {
  if (!doc) return null;
  const amountMinor = folioChargeMinorUnits(doc);
  const unitAmountMinor = folioChargeUnitMinorUnits(doc);
  return {
    id: String(doc._id),
    chargeNumber: doc.chargeNumber ?? null,
    stayId: doc.stayId ? String(doc.stayId) : null,
    reservationId: doc.reservationId ? String(doc.reservationId) : null,
    guestId: doc.guestId ? String(doc.guestId) : null,
    roomId: doc.roomId ? String(doc.roomId) : null,
    sourceType: doc.sourceType ?? "HOTEL_INCIDENTAL",
    category: doc.category ?? null,
    description: doc.description ?? "",
    quantity: doc.quantity ?? null,
    unit: doc.unit ?? "",
    unitAmount:
      unitAmountMinor == null ? null : fromHotelMinorUnits(unitAmountMinor),
    unitAmountMinor,
    amount: amountMinor == null ? null : fromHotelMinorUnits(amountMinor),
    amountMinor,
    currency: doc.currency ?? HOTEL_PAYMENT_CURRENCY,
    status: doc.status ?? null,
    actorUserId: doc.actorUserId ? String(doc.actorUserId) : null,
    postedAt: iso(doc.postedAt),
    voidedAt: iso(doc.voidedAt),
    voidedBy: doc.voidedBy ? String(doc.voidedBy) : null,
    voidReason: doc.voidReason ?? "",
    settlementMode: doc.settlementMode ?? null,
    deferredReason: doc.deferredReason ?? "",
    deferredAuthorizedBy: doc.deferredAuthorizedBy ? String(doc.deferredAuthorizedBy) : null,
    deferredAuthorizedAt: iso(doc.deferredAuthorizedAt),
    paymentId: doc.paymentId ? String(doc.paymentId) : null,
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
  };
}

export { HotelFolioChargeSchema };
