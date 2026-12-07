const DAILY_ACTIVITY_FIELDS = [
  "occupiedRoomNights",
  "paymentsRecordedMinor",
  "paymentsVoidedMinor",
  "postedRoomChargesMinor",
  "postedServiceChargesMinor",
  "postedOtherChargesMinor",
  "postedRoomServicesMinor",
  "scheduledArrivals",
  "noShowArrivals",
  "checkIns",
  "departuresDue",
  "checkOuts",
];

/**
 * Returns true when a daily report row has at least one reportable financial
 * or operational activity metric > 0. Capacity-only rows (availableRoomNights)
 * with zero activity are omitted.
 */
export function hasDailyReportActivity(day) {
  if (!day || typeof day !== "object") return false;
  return DAILY_ACTIVITY_FIELDS.some((field) => {
    const value = Number(day[field]);
    return Number.isFinite(value) && value > 0;
  });
}

/**
 * Filters a chronological daily report array to only dates with reportable
 * activity, preserving original chronological ordering.
 */
export function filterActiveDailyRows(days) {
  if (!Array.isArray(days)) return [];
  return days.filter(hasDailyReportActivity);
}
