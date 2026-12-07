import {
  addisYMDToUTCStart,
  formatEthiopianDate,
  formatEthiopianDateTime,
} from "../ethiopianCalendar.js";

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Formats a date-only YYYY-MM-DD string or ISO/Date instant into an Ethiopian
 * Calendar date string using Africa/Addis_Ababa civil-date semantics.
 * Returns null for missing or invalid inputs.
 */
export function formatEthiopianDisplayDate(value, lang = "en") {
  if (!value) return null;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (DATE_ONLY_RE.test(trimmed)) {
      const start = addisYMDToUTCStart(trimmed);
      if (!start || !Number.isFinite(start.getTime())) return null;
      return formatEthiopianDate(start, lang);
    }
  }

  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return formatEthiopianDate(date, lang);
}

/**
 * Formats an ISO/Date instant into an Ethiopian Calendar date + Ethiopian
 * clock string in Africa/Addis_Ababa. Date-only YYYY-MM-DD inputs format as
 * an Ethiopian date without an invented time. Returns null when invalid/empty.
 */
export function formatEthiopianDisplayDateTime(value, lang = "en") {
  if (!value) return null;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (DATE_ONLY_RE.test(trimmed)) {
      return formatEthiopianDisplayDate(trimmed, lang);
    }
  }

  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return formatEthiopianDateTime(date, lang);
}
