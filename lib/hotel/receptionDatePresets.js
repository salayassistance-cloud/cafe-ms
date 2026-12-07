import {
  addisYMDToUTCStart,
  getAddisYMD,
  startOfWeekGregorian,
} from "../ethiopianCalendar.js";

// Reception's calendar presets, in their fixed left-to-right UI order.
// Yesterday/Today/Tomorrow stay consecutive: Yesterday immediately left of
// Today, Tomorrow immediately right of Today.
export const RECEPTION_DATE_PRESETS = Object.freeze([
  "lastWeek",
  "yesterday",
  "today",
  "tomorrow",
  "thisWeek",
  "nextWeek",
]);

export const RECEPTION_PRESET_LABEL_KEYS = Object.freeze({
  lastWeek: "reception.presetLastWeek",
  yesterday: "reception.presetYesterday",
  today: "reception.presetToday",
  tomorrow: "reception.presetTomorrow",
  thisWeek: "reception.presetThisWeek",
  nextWeek: "reception.presetNextWeek",
});

// "custom" is a UI state for a manually selected range, not a computed preset.
export const RECEPTION_CUSTOM_PRESET = "custom";

// Canonical empty/filter state. Clearing dates means "no date restriction".
export const EMPTY_RECEPTION_FILTER = Object.freeze({
  preset: null,
  from: "",
  to: "",
});

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeYMD(value) {
  return String(value ?? "").trim();
}

// Addis Ababa has no DST, so moving a civil date by whole days is stable.
function addAddisDays(ymd, days) {
  const start = addisYMDToUTCStart(ymd);
  if (!start) return "";
  return getAddisYMD(new Date(start.getTime() + days * DAY_MS));
}

/**
 * Normalizes an authoritative Reception date-filter state.
 *
 * The preset is never inferred from the range when it is supplied: two presets
 * may legitimately produce the same bounds (for example "Today" and "This
 * Week" on a Monday). Only callers that omit the `preset` key entirely get the
 * manual/custom fallback.
 *
 * An explicitly supplied `preset: null` is preserved. The Reception page uses
 * that for its initial state: today's bounds are applied, but no preset is
 * highlighted and the query is still date-restricted.
 */
export function normalizeReceptionFilter(filter = {}) {
  const from = normalizeYMD(filter?.from);
  const to = normalizeYMD(filter?.to);
  const hasPresetKey = Object.prototype.hasOwnProperty.call(filter || {}, "preset");
  const suppliedPreset = filter?.preset;
  const preset = hasPresetKey
    ? suppliedPreset === undefined || suppliedPreset === ""
      ? from || to
        ? RECEPTION_CUSTOM_PRESET
        : null
      : suppliedPreset === null
        ? null
        : String(suppliedPreset)
    : from || to
      ? RECEPTION_CUSTOM_PRESET
      : null;
  return { preset, from, to };
}

/**
 * Initial Reception date state: today's Addis Ababa civil day with no preset
 * highlighted. A null preset here means "unselected default", never "all
 * dates" — the bounds still restrict the query to today.
 */
export function getReceptionDefaultFilter(now = new Date()) {
  const today = getAddisYMD(now);
  return { preset: null, from: today, to: today };
}

export function isSameReceptionFilter(left, right) {
  if (!left || !right) return false;
  const a = normalizeReceptionFilter(left);
  const b = normalizeReceptionFilter(right);
  return a.preset === b.preset && a.from === b.from && a.to === b.to;
}

/**
 * Returns the previous state object when the next state is identical. This lets
 * callers avoid redundant renders and, more importantly, redundant requests
 * when a preset with the same bounds is selected again.
 */
export function mergeReceptionFilter(previous, next) {
  const normalized = normalizeReceptionFilter(next);
  return isSameReceptionFilter(previous, normalized) ? previous : normalized;
}

/**
 * Authoritative preset selection: updates the selected preset and the bounds
 * together. Returns null for "custom" (the picker supplies its own bounds).
 */
export function getReceptionPresetFilter(presetKey, now = new Date()) {
  const range = getReceptionDatePresetRange(presetKey, now);
  if (!range) return null;
  return { preset: presetKey, from: range.from, to: range.to };
}

/**
 * Manual picker selection always transitions to the custom state. If both
 * bounds are cleared, the filter has no active preset and no restriction.
 */
export function getReceptionManualFilter(from, to) {
  return normalizeReceptionFilter({ from, to });
}

export function getReceptionClearedFilter() {
  return EMPTY_RECEPTION_FILTER;
}

/**
 * Reservation API date params (GET /api/hotel/reservations). The server maps
 * arrivalFrom -> arrivalDate >= start-of-day and arrivalTo -> arrivalDate <=
 * start-of-day, so the upper bound is inclusive for Addis civil dates.
 */
export function getReceptionReservationDateParams(from, to) {
  const params = {};
  const cleanFrom = normalizeYMD(from);
  const cleanTo = normalizeYMD(to);
  if (cleanFrom) params.arrivalFrom = cleanFrom;
  if (cleanTo) params.arrivalTo = cleanTo;
  return params;
}

/**
 * Stay API date params (GET /api/hotel/stays). The server maps checkedInFrom ->
 * checkedInAt >= start-of-day and checkedInTo -> checkedInAt < next-day start,
 * so the transport value is an inclusive Addis civil date.
 */
export function getReceptionStayDateParams(from, to) {
  const params = {};
  const cleanFrom = normalizeYMD(from);
  const cleanTo = normalizeYMD(to);
  if (cleanFrom) params.checkedInFrom = cleanFrom;
  if (cleanTo) params.checkedInTo = cleanTo;
  return params;
}

/**
 * Returns true when both bounds are empty or valid YYYY-MM-DD strings with from <= to.
 */
export function isValidReceptionDateRange(from, to) {
  const cleanFrom = String(from || "").trim();
  const cleanTo = String(to || "").trim();
  if (cleanFrom && !YMD_RE.test(cleanFrom)) return false;
  if (cleanTo && !YMD_RE.test(cleanTo)) return false;
  if (cleanFrom && cleanTo && cleanFrom > cleanTo) return false;
  return true;
}

/**
 * Computes Reception's six preset ranges on Africa/Addis_Ababa civil dates.
 *
 * "Last Week" is the previous complete Monday–Sunday calendar week, and
 * "Next Week" is the next complete Monday–Sunday calendar week. They are not
 * rolling seven-day windows. "This Week" is the current Monday–Sunday week.
 */
export function getReceptionPresetRanges(now = new Date()) {
  const today = getAddisYMD(now);
  const weekStart = getAddisYMD(startOfWeekGregorian(now));

  return {
    yesterday: {
      from: addAddisDays(today, -1),
      to: addAddisDays(today, -1),
    },
    lastWeek: {
      from: addAddisDays(weekStart, -7),
      to: addAddisDays(weekStart, -1),
    },
    today: { from: today, to: today },
    thisWeek: {
      from: weekStart,
      to: addAddisDays(weekStart, 6),
    },
    tomorrow: {
      from: addAddisDays(today, 1),
      to: addAddisDays(today, 1),
    },
    nextWeek: {
      from: addAddisDays(weekStart, 7),
      to: addAddisDays(weekStart, 13),
    },
  };
}

/**
 * Returns the canonical { from, to } transport bounds for a Reception preset.
 * "custom" has no computed range because the picker supplies manual bounds.
 */
export function getReceptionDatePresetRange(presetKey, now = new Date()) {
  if (presetKey === RECEPTION_CUSTOM_PRESET) return null;
  return getReceptionPresetRanges(now)[presetKey] || null;
}

/**
 * Non-authoritative inference, kept for compatibility and diagnostics.
 *
 * The Reception UI stores the selected preset explicitly and never calls this
 * to drive selection state; two presets could still resolve to the same bounds
 * in a future calendar change. This helper returns the first canonical match.
 */
export function detectActiveReceptionPreset(from, to, now = new Date()) {
  const cleanFrom = String(from || "").trim();
  const cleanTo = String(to || "").trim();
  if (!cleanFrom && !cleanTo) return null;

  const ranges = getReceptionPresetRanges(now);
  for (const key of RECEPTION_DATE_PRESETS) {
    const range = ranges[key];
    if (range && range.from === cleanFrom && range.to === cleanTo) {
      return key;
    }
  }
  return RECEPTION_CUSTOM_PRESET;
}

/**
 * Canonical reservation date inclusion: matches on arrivalLocalDate (YYYY-MM-DD).
 */
export function matchesReservationDateRange(reservation, from, to) {
  if (!reservation) return false;
  const arrival = String(reservation.arrivalLocalDate || "").trim();
  if (!arrival) return false;
  if (from && arrival < from) return false;
  if (to && arrival > to) return false;
  return true;
}

/**
 * Canonical stay date inclusion: matches on checkedInLocalDate (YYYY-MM-DD).
 * Note: IN_HOUSE stays with empty (from, to) are always included; when a range
 * is active, both IN_HOUSE and CHECKED_OUT stays are filtered by checkedInLocalDate
 * to match GET /api/hotel/stays (checkedInFrom/checkedInTo -> checkedInAt).
 */
export function matchesStayDateRange(stay, from, to) {
  if (!stay) return false;
  if (!from && !to) return true;
  const checkedIn = String(stay.checkedInLocalDate || "").trim();
  if (!checkedIn) return false;
  if (from && checkedIn < from) return false;
  if (to && checkedIn > to) return false;
  return true;
}
