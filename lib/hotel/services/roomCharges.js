// Shared Hotel-only room-night charge calculation.
//
// Single authoritative formula used by both checkout snapshot calculation
// (services/stays.js) and IN_HOUSE provisional payable-cap calculation
// (services/folio.js). All civil-date comparisons use Africa/Addis_Ababa.

import { HOTEL_STAY_CHARGE_RULE } from "../constants.js";
import {
  formatHotelLocalDate,
  getHotelStayNights,
  parseHotelLocalDate,
} from "../dates.js";
import { HotelValidationError } from "../errors.js";
import {
  fromHotelMinorUnits,
  multiplyHotelMinorUnits,
  toHotelMinorUnits,
} from "../money.js";

function asDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function calculateHotelStayCharges({
  nightlyRate,
  checkedInAt,
  checkedOutAt,
} = {}) {
  const rate = Number(nightlyRate);
  if (!Number.isFinite(rate) || rate < 0) {
    throw new HotelValidationError({
      nightlyRate: "nightlyRate must be a non-negative number",
    });
  }

  const checkIn = asDate(checkedInAt);
  const checkOut = asDate(checkedOutAt);
  if (!checkIn) {
    throw new HotelValidationError({
      checkedInAt: "checkedInAt must be a valid date",
    });
  }
  if (!checkOut) {
    throw new HotelValidationError({
      checkedOutAt: "checkedOutAt must be a valid date",
    });
  }
  if (checkOut.getTime() < checkIn.getTime()) {
    throw new HotelValidationError({
      checkedOutAt: "checkedOutAt must be on or after checkedInAt",
    });
  }

  const checkInLocalDate = formatHotelLocalDate(checkIn);
  const checkOutLocalDate = formatHotelLocalDate(checkOut);
  const crossedNights = getHotelStayNights(
    parseHotelLocalDate(checkInLocalDate),
    parseHotelLocalDate(checkOutLocalDate)
  );
  const billableNights = Math.max(1, crossedNights);
  const nightlyRateMinor = toHotelMinorUnits(rate, {
    field: "nightlyRate",
    allowZero: true,
  });
  const roomChargesMinor =
    nightlyRateMinor === 0
      ? 0
      : multiplyHotelMinorUnits(nightlyRateMinor, billableNights, {
          field: "roomCharges",
        });
  const roomCharges = fromHotelMinorUnits(roomChargesMinor);

  return {
    billableNights,
    nightlyRate: fromHotelMinorUnits(nightlyRateMinor),
    nightlyRateMinor,
    roomCharges,
    roomChargesMinor,
    totalCharges: roomCharges,
    chargeRule: HOTEL_STAY_CHARGE_RULE,
    checkInLocalDate,
    checkOutLocalDate,
  };
}
