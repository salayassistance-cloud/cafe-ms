// Pure, dependency-free date preset helpers for Hotel Room Reports.
// Reuses canonical Africa/Addis_Ababa civil-date & Ethiopian-calendar boundaries
// from lib/ethiopianCalendar.js.
//
// Week boundary convention: Monday-first Addis Ababa civil week (`startOfWeekAddis`).
// LAST_7_DAYS: inclusive 7 calendar dates ending on today ([today - 6 days, today]).

import { ethQuickRanges } from "../ethiopianCalendar.js";

export const HOTEL_REPORT_PRESET_KEYS = Object.freeze([
  "TODAY",
  "YESTERDAY",
  "THIS_WEEK",
  "THIS_MONTH",
  "LAST_7_DAYS",
]);

export function getHotelReportDatePresets(now = new Date()) {
  const q = ethQuickRanges(now);
  return [
    { key: "TODAY", from: q.today.from, to: q.today.to },
    { key: "YESTERDAY", from: q.yesterday.from, to: q.yesterday.to },
    { key: "THIS_WEEK", from: q.thisWeek.from, to: q.thisWeek.to },
    { key: "THIS_MONTH", from: q.thisMonth.from, to: q.thisMonth.to },
    { key: "LAST_7_DAYS", from: q.last7.from, to: q.last7.to },
  ];
}

export function detectActiveReportPreset(from, to, now = new Date()) {
  if (!from || !to) return "CUSTOM";
  const presets = getHotelReportDatePresets(now);
  const match = presets.find((p) => p.from === from && p.to === to);
  return match ? match.key : "CUSTOM";
}
