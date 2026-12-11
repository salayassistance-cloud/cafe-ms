import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  RECEPTION_DATE_PRESETS,
  RECEPTION_PRESET_LABEL_KEYS,
  detectActiveReceptionPreset,
  getReceptionDatePresetRange,
  isValidReceptionDateRange,
  matchesReservationDateRange,
  matchesStayDateRange,
} from "../lib/hotel/receptionDatePresets.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("WP-RECEPTION-DATE-PRESET-FILTER-1", () => {
  test("uses exactly five presets in order and computes Monday–Sunday Addis ranges", () => {
    assert.deepEqual([...RECEPTION_DATE_PRESETS], [
      "lastWeek",
      "yesterday",
      "today",
      "tomorrow",
      "thisWeek",
    ]);

    // 2026-12-09 is a Wednesday in Africa/Addis_Ababa.
    const wednesday = new Date("2026-12-09T10:00:00+03:00");
    const expected = {
      yesterday: { from: "2026-12-08", to: "2026-12-08" },
      // Previous complete Monday–Sunday week, not a rolling seven-day range.
      lastWeek: { from: "2026-11-30", to: "2026-12-06" },
      today: { from: "2026-12-09", to: "2026-12-09" },
      // Current Monday–Sunday week.
      thisWeek: { from: "2026-12-07", to: "2026-12-13" },
      tomorrow: { from: "2026-12-10", to: "2026-12-10" },
    };

    for (const presetKey of RECEPTION_DATE_PRESETS) {
      assert.deepEqual(
        getReceptionDatePresetRange(presetKey, wednesday),
        expected[presetKey],
        `Unexpected range for ${presetKey}`
      );
    }

    for (const key of ["lastWeek", "thisWeek"]) {
      const range = expected[key];
      const startDow = new Date(`${range.from}T12:00:00+03:00`).getUTCDay();
      const endDow = new Date(`${range.to}T12:00:00+03:00`).getUTCDay();
      assert.equal(startDow, 1, `${key} must start on Monday`);
      assert.equal(endDow, 0, `${key} must end on Sunday`);
    }

    // Custom/manual state has no computed preset range.
    assert.equal(getReceptionDatePresetRange("custom", wednesday), null);
    assert.equal(getReceptionDatePresetRange("unknown", wednesday), null);
    // The removed Next Week preset has no computed range either.
    assert.equal(getReceptionDatePresetRange("nextWeek", wednesday), null);
  });

  test("detects a preset for diagnostics and treats manual dates as custom", () => {
    const ref = new Date("2026-12-09T10:00:00+03:00");
    assert.equal(detectActiveReceptionPreset("", "", ref), null);
    assert.equal(
      detectActiveReceptionPreset("2026-12-09", "2026-12-09", ref),
      "today"
    );
    assert.equal(
      detectActiveReceptionPreset("2026-12-08", "2026-12-08", ref),
      "yesterday"
    );
    assert.equal(
      detectActiveReceptionPreset("2026-12-07", "2026-12-13", ref),
      "thisWeek"
    );
    assert.equal(
      detectActiveReceptionPreset("2026-11-30", "2026-12-06", ref),
      "lastWeek"
    );
    assert.equal(
      detectActiveReceptionPreset("2026-12-10", "2026-12-10", ref),
      "tomorrow"
    );
    // Next Week is no longer a preset, so its old bounds are a custom range.
    assert.equal(
      detectActiveReceptionPreset("2026-12-14", "2026-12-20", ref),
      "custom"
    );
    // Manual date change outside presets activates custom
    assert.equal(
      detectActiveReceptionPreset("2026-12-01", "2026-12-05", ref),
      "custom"
    );
  });

  test("validates date ranges and rejects inverted or malformed ranges", () => {
    assert.equal(isValidReceptionDateRange("", ""), true);
    assert.equal(isValidReceptionDateRange("2026-12-01", ""), true);
    assert.equal(isValidReceptionDateRange("", "2026-12-05"), true);
    assert.equal(isValidReceptionDateRange("2026-12-05", "2026-12-05"), true);
    assert.equal(isValidReceptionDateRange("2026-12-01", "2026-12-05"), true);
    assert.equal(isValidReceptionDateRange("2026-12-10", "2026-12-05"), false);
    assert.equal(isValidReceptionDateRange("invalid", "2026-12-05"), false);
  });

  test("filters reservations strictly by canonical arrivalLocalDate (not createdAt)", () => {
    const reservations = [
      {
        id: "r1",
        status: "CONFIRMED",
        guestId: "g1",
        arrivalLocalDate: "2026-12-09",
        createdAt: "2026-11-01T08:00:00.000Z",
      },
      {
        id: "r2",
        status: "CONFIRMED",
        guestId: "g1",
        arrivalLocalDate: "2026-12-12",
        createdAt: "2026-12-09T08:00:00.000Z",
      },
      {
        id: "r3",
        status: "CANCELLED",
        guestId: "g2",
        arrivalLocalDate: "2026-12-08",
        createdAt: "2026-12-09T08:00:00.000Z",
      },
    ];

    const todayOnly = reservations.filter((r) =>
      matchesReservationDateRange(r, "2026-12-09", "2026-12-09")
    );
    assert.deepEqual(
      todayOnly.map((r) => r.id),
      ["r1"]
    );

    // Combined date + guest/status filtering
    const combined = reservations.filter(
      (r) =>
        r.status === "CONFIRMED" &&
        r.guestId === "g1" &&
        matchesReservationDateRange(r, "2026-12-07", "2026-12-09")
    );
    assert.deepEqual(
      combined.map((r) => r.id),
      ["r1"]
    );

    // Empty result range
    const empty = reservations.filter((r) =>
      matchesReservationDateRange(r, "2026-12-20", "2026-12-25")
    );
    assert.equal(empty.length, 0);
  });

  test("filters stays by checkedInLocalDate when range is set and keeps all IN_HOUSE stays when range is cleared", () => {
    const stays = [
      { id: "s1", status: "IN_HOUSE", checkedInLocalDate: "2026-12-01" },
      { id: "s2", status: "IN_HOUSE", checkedInLocalDate: "2026-12-09" },
      { id: "s3", status: "CHECKED_OUT", checkedInLocalDate: "2026-12-08" },
    ];

    // Cleared range keeps all active IN_HOUSE stays visible
    const allInHouse = stays.filter(
      (s) => s.status === "IN_HOUSE" && matchesStayDateRange(s, "", "")
    );
    assert.deepEqual(
      allInHouse.map((s) => s.id),
      ["s1", "s2"]
    );

    // Preset range filters both IN_HOUSE and CHECKED_OUT by checkedInLocalDate
    const thisWeekCheckedOut = stays.filter(
      (s) =>
        s.status === "CHECKED_OUT" &&
        matchesStayDateRange(s, "2026-12-07", "2026-12-09")
    );
    assert.deepEqual(
      thisWeekCheckedOut.map((s) => s.id),
      ["s3"]
    );
  });

  test("wires ReceptionDateFilter, tab-preserved dates, and AbortController stale-request guards", () => {
    const receptionUi = readRepoFile("app/components/hotel/ReceptionUI.jsx");
    const reservationsPanel = readRepoFile(
      "app/components/hotel/ReservationsPanel.jsx"
    );
    const inHousePanel = readRepoFile("app/components/hotel/InHousePanel.jsx");

    assert.match(receptionUi, /reservationDates/);
    assert.match(receptionUi, /inHouseDates/);

    for (const source of [reservationsPanel, inHousePanel]) {
      assert.match(source, /ReceptionDateFilter/);
      assert.match(source, /new AbortController\(\)/);
      assert.match(source, /loadIdRef\.current/);
      assert.match(source, /isValidReceptionDateRange/);
    }
  });

  test("defines complete EN and AM translations for all Reception date presets", () => {
    for (const key of RECEPTION_DATE_PRESETS) {
      const labelKey = RECEPTION_PRESET_LABEL_KEYS[key];
      assert.ok(HOTEL_UI_TRANSLATIONS.en[labelKey], `Missing en: ${labelKey}`);
      assert.ok(HOTEL_UI_TRANSLATIONS.am[labelKey], `Missing am: ${labelKey}`);
    }
  });
});
