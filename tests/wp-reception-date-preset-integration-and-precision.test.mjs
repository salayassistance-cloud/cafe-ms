import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { getAddisYMD } from "../lib/ethiopianCalendar.js";
import {
  EMPTY_RECEPTION_FILTER,
  RECEPTION_CUSTOM_PRESET,
  RECEPTION_DATE_PRESETS,
  RECEPTION_PRESET_LABEL_KEYS,
  getReceptionClearedFilter,
  getReceptionDatePresetRange,
  getReceptionManualFilter,
  getReceptionPresetFilter,
  getReceptionReservationDateParams,
  getReceptionStayDateParams,
  isSameReceptionFilter,
  isValidReceptionDateRange,
  matchesReservationDateRange,
  matchesStayDateRange,
  mergeReceptionFilter,
  normalizeReceptionFilter,
} from "../lib/hotel/receptionDatePresets.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

// Africa/Addis_Ababa is UTC+03:00 with no DST, so these instants are stable
// regardless of the machine running the test.
const WEDNESDAY = new Date("2026-12-09T10:00:00+03:00");
const SUNDAY = new Date("2026-12-13T10:00:00+03:00");
const MONDAY = new Date("2026-12-14T10:00:00+03:00");

describe("WP-RECEPTION-DATE-PRESET-INTEGRATION-AND-PRECISION", () => {
  test("maps the six presets to their exact Addis civil ranges and keeps preset + bounds together", () => {
    assert.deepEqual([...RECEPTION_DATE_PRESETS], [
      "lastWeek",
      "yesterday",
      "today",
      "tomorrow",
      "thisWeek",
      "nextWeek",
    ]);

    const expected = {
      yesterday: { from: "2026-12-08", to: "2026-12-08" },
      lastWeek: { from: "2026-11-30", to: "2026-12-06" },
      today: { from: "2026-12-09", to: "2026-12-09" },
      thisWeek: { from: "2026-12-07", to: "2026-12-13" },
      tomorrow: { from: "2026-12-10", to: "2026-12-10" },
      nextWeek: { from: "2026-12-14", to: "2026-12-20" },
    };

    for (const preset of RECEPTION_DATE_PRESETS) {
      assert.deepEqual(
        getReceptionDatePresetRange(preset, WEDNESDAY),
        expected[preset],
        `Unexpected range for ${preset}`
      );

      assert.deepEqual(
        getReceptionPresetFilter(preset, WEDNESDAY),
        { preset, from: expected[preset].from, to: expected[preset].to },
        `Preset ${preset} must carry its own identity with its bounds`
      );
    }

    assert.equal(getReceptionDatePresetRange("unknown", WEDNESDAY), null);
    assert.equal(getReceptionPresetFilter("unknown", WEDNESDAY), null);
  });

  test("uses Addis civil midnight, never UTC midnight, for today/yesterday/tomorrow boundaries", () => {
    const addisLastSecond = new Date("2026-12-09T20:59:59.999Z"); // 23:59:59.999 Addis
    const addisMidnight = new Date("2026-12-09T21:00:00.000Z"); // 00:00 Addis on 12-10
    const utcMidnight = new Date("2026-12-09T00:00:00.000Z"); // 03:00 Addis on 12-09

    assert.equal(getAddisYMD(addisLastSecond), "2026-12-09");
    assert.equal(getAddisYMD(addisMidnight), "2026-12-10");

    assert.deepEqual(getReceptionDatePresetRange("today", addisLastSecond), {
      from: "2026-12-09",
      to: "2026-12-09",
    });
    assert.deepEqual(getReceptionDatePresetRange("today", addisMidnight), {
      from: "2026-12-10",
      to: "2026-12-10",
    });
    assert.deepEqual(getReceptionDatePresetRange("yesterday", addisMidnight), {
      from: "2026-12-09",
      to: "2026-12-09",
    });
    assert.deepEqual(getReceptionDatePresetRange("tomorrow", addisMidnight), {
      from: "2026-12-11",
      to: "2026-12-11",
    });

    // UTC midnight is 03:00 Addis on the same civil day, so it must not roll
    // the day forward the way Addis midnight does.
    assert.deepEqual(getReceptionDatePresetRange("today", utcMidnight), {
      from: "2026-12-09",
      to: "2026-12-09",
    });
  });

  test("uses complete Monday–Sunday weeks for Last Week, This Week, and Next Week", () => {
    const sunday = getReceptionPresetFilter("thisWeek", SUNDAY);
    assert.deepEqual(sunday, {
      preset: "thisWeek",
      from: "2026-12-07",
      to: "2026-12-13",
    });
    assert.deepEqual(getReceptionDatePresetRange("lastWeek", SUNDAY), {
      from: "2026-11-30",
      to: "2026-12-06",
    });
    assert.deepEqual(getReceptionDatePresetRange("nextWeek", SUNDAY), {
      from: "2026-12-14",
      to: "2026-12-20",
    });

    const monday = getReceptionPresetFilter("thisWeek", MONDAY);
    assert.deepEqual(monday, {
      preset: "thisWeek",
      from: "2026-12-14",
      to: "2026-12-20",
    });
    assert.deepEqual(getReceptionDatePresetRange("lastWeek", MONDAY), {
      from: "2026-12-07",
      to: "2026-12-13",
    });
    assert.deepEqual(getReceptionDatePresetRange("nextWeek", MONDAY), {
      from: "2026-12-21",
      to: "2026-12-27",
    });

    // Last Week is a complete calendar week, not a rolling seven-day window.
    assert.notDeepEqual(getReceptionDatePresetRange("lastWeek", WEDNESDAY), {
      from: "2026-12-03",
      to: "2026-12-09",
    });
    // Next Week is a complete calendar week, not the next seven days.
    assert.notDeepEqual(getReceptionDatePresetRange("nextWeek", WEDNESDAY), {
      from: "2026-12-10",
      to: "2026-12-16",
    });
  });

  test("retains explicit preset identity even when bounds coincide", () => {
    const fakeToday = { preset: "today", from: "2026-12-09", to: "2026-12-09" };
    const fakeThisWeek = {
      preset: "thisWeek",
      from: "2026-12-09",
      to: "2026-12-09",
    };
    assert.equal(isSameReceptionFilter(fakeToday, fakeThisWeek), false);

    const switched = mergeReceptionFilter(fakeToday, fakeThisWeek);
    assert.notEqual(switched, fakeToday);
    assert.deepEqual(switched, fakeThisWeek);
    assert.notEqual(
      RECEPTION_PRESET_LABEL_KEYS[fakeToday.preset],
      RECEPTION_PRESET_LABEL_KEYS[fakeThisWeek.preset]
    );

    // An explicitly supplied preset wins even when the bounds collide.
    const explicit = normalizeReceptionFilter(fakeThisWeek);
    assert.equal(explicit.preset, "thisWeek");

    // Without an explicit preset, a manual range is custom.
    assert.equal(
      normalizeReceptionFilter({ from: "2026-12-01", to: "2026-12-05" }).preset,
      RECEPTION_CUSTOM_PRESET
    );
  });

  test("commits manual selections as custom and clearing as no restriction", () => {
    assert.deepEqual(getReceptionManualFilter("2026-12-01", "2026-12-05"), {
      preset: RECEPTION_CUSTOM_PRESET,
      from: "2026-12-01",
      to: "2026-12-05",
    });

    // A partially selected manual range is still custom.
    assert.equal(
      getReceptionManualFilter("2026-12-01", "").preset,
      RECEPTION_CUSTOM_PRESET
    );

    // Clearing both bounds removes the preset and the restriction.
    assert.deepEqual(getReceptionManualFilter("", ""), {
      preset: null,
      from: "",
      to: "",
    });
    assert.equal(getReceptionClearedFilter(), EMPTY_RECEPTION_FILTER);
    assert.deepEqual(getReceptionClearedFilter(), {
      preset: null,
      from: "",
      to: "",
    });

    // Reselecting the exact same preset/range is a no-op (same reference), so
    // the parent cannot trigger a redundant request.
    const current = getReceptionPresetFilter("today", WEDNESDAY);
    const same = mergeReceptionFilter(current, {
      preset: "today",
      from: "2026-12-09",
      to: "2026-12-09",
    });
    assert.equal(same, current);

    // A different preset with the same bounds is NOT a no-op.
    const fakeToday = fakeFilter("today");
    const different = mergeReceptionFilter(fakeToday, fakeFilter("thisWeek"));
    assert.notEqual(different, fakeToday);
    assert.equal(different.preset, "thisWeek");
  });

  test("derives API params from the committed preset range and keeps both sections aligned", () => {
    // Simulate the parent-owned authoritative state for one section.
    let state = EMPTY_RECEPTION_FILTER;
    const commitPreset = (preset, now) => {
      const next = getReceptionPresetFilter(preset, now);
      state = mergeReceptionFilter(state, {
        preset: next.preset,
        from: next.from,
        to: next.to,
      });
      return next;
    };

    commitPreset("thisWeek", WEDNESDAY);

    assert.deepEqual(getReceptionReservationDateParams(state.from, state.to), {
      arrivalFrom: "2026-12-07",
      arrivalTo: "2026-12-13",
    });
    assert.deepEqual(getReceptionStayDateParams(state.from, state.to), {
      checkedInFrom: "2026-12-07",
      checkedInTo: "2026-12-13",
    });

    // No restriction => no date params at all.
    assert.deepEqual(getReceptionReservationDateParams("", ""), {});
    assert.deepEqual(getReceptionStayDateParams("", ""), {});
    assert.deepEqual(getReceptionReservationDateParams("  ", ""), {});
    assert.deepEqual(getReceptionStayDateParams("", "  "), {});
    assert.deepEqual(getReceptionReservationDateParams("2026-12-07", ""), {
      arrivalFrom: "2026-12-07",
    });
    assert.deepEqual(getReceptionStayDateParams("", "2026-12-13"), {
      checkedInTo: "2026-12-13",
    });

    // Selected preset + computed range + request params + displayed rows agree.
    const reservations = [
      { id: "before", arrivalLocalDate: "2026-12-06" },
      { id: "start", arrivalLocalDate: "2026-12-07" },
      { id: "middle", arrivalLocalDate: "2026-12-08" },
      { id: "end", arrivalLocalDate: "2026-12-13" },
      { id: "after", arrivalLocalDate: "2026-12-14" },
    ];
    const reservationParams = getReceptionReservationDateParams(
      state.from,
      state.to
    );
    const visibleReservations = reservations.filter((reservation) =>
      matchesReservationDateRange(
        reservation,
        reservationParams.arrivalFrom,
        reservationParams.arrivalTo
      )
    );
    assert.deepEqual(
      visibleReservations.map((reservation) => reservation.id),
      ["start", "middle", "end"]
    );

    const stays = [
      { id: "before", status: "IN_HOUSE", checkedInLocalDate: "2026-12-06" },
      { id: "start", status: "IN_HOUSE", checkedInLocalDate: "2026-12-07" },
      { id: "end", status: "CHECKED_OUT", checkedInLocalDate: "2026-12-13" },
      { id: "after", status: "CHECKED_OUT", checkedInLocalDate: "2026-12-14" },
    ];
    const stayParams = getReceptionStayDateParams(state.from, state.to);
    const visibleStays = stays.filter((stay) =>
      matchesStayDateRange(stay, stayParams.checkedInFrom, stayParams.checkedInTo)
    );
    assert.deepEqual(
      visibleStays.map((stay) => stay.id),
      ["start", "end"]
    );

    // Clearing the filter shows all IN_HOUSE stays and every history row.
    assert.deepEqual(
      stays
        .filter((stay) => matchesStayDateRange(stay, "", ""))
        .map((stay) => stay.id),
      ["before", "start", "end", "after"]
    );

    // The backend contracts used by those params keep the upper bound inclusive
    // Addis civil dates: reservations use $lte on arrivalDate, stays convert
    // checkedInTo to the next-day exclusive instant.
    const reservationsService = readRepoFile("lib/hotel/services/reservations.js");
    const staysService = readRepoFile("lib/hotel/services/stays.js");
    assert.match(reservationsService, /filter\.arrivalDate\.\$gte = arrivalFrom/);
    assert.match(reservationsService, /filter\.arrivalDate\.\$lte = arrivalTo/);
    assert.match(staysService, /filter\.checkedInAt\.\$gte = checkedInFrom/);
    assert.match(
      staysService,
      /filter\.checkedInAt\.\$lt = addHotelLocalDays\(checkedInTo, 1\)/
    );
  });

  test("keeps the Reception UI controlled: the filter never infers the preset", () => {
    const dateFilter = readRepoFile(
      "app/components/hotel/ReceptionDateFilter.jsx"
    );
    const receptionUi = readRepoFile("app/components/hotel/ReceptionUI.jsx");

    assert.doesNotMatch(dateFilter, /detectActiveReceptionPreset/);
    assert.match(dateFilter, /preset = null/);
    assert.match(dateFilter, /getReceptionPresetFilter/);
    assert.match(dateFilter, /getReceptionManualFilter/);
    assert.match(dateFilter, /RECEPTION_DATE_PRESETS\.map/);
    assert.match(dateFilter, /compact/);
    assert.match(dateFilter, /buttonClassName="w-full"/);
    assert.match(dateFilter, /aria-pressed=\{isActive\}/);

    // Parent owns separate authoritative { preset, from, to } state per section,
    // initialized to today's Addis civil day with no preset highlighted.
    assert.match(receptionUi, /getReceptionDefaultFilter/);
    assert.match(receptionUi, /useState\(\s*getReceptionDefaultFilter\s*\)/);
    assert.doesNotMatch(receptionUi, /EMPTY_RECEPTION_FILTER/);
    assert.match(receptionUi, /mergeReceptionFilter/);
    assert.match(receptionUi, /reservationDates/);
    assert.match(receptionUi, /inHouseDates/);
    assert.match(receptionUi, /arrivalPreset=\{reservationDates\.preset\}/);
    assert.match(receptionUi, /preset=\{inHouseDates\.preset\}/);

    // Both panels consume the authoritative preset and emit changes upward.
    for (const relPath of [
      "app/components/hotel/ReservationsPanel.jsx",
      "app/components/hotel/InHousePanel.jsx",
    ]) {
      const panel = readRepoFile(relPath);
      assert.match(panel, /preset: controlledPreset|arrivalPreset: controlledPreset/);
      assert.match(panel, /onDatesChange/);
      assert.match(panel, /mergeReceptionFilter/);
      assert.match(panel, /ReceptionDateFilter/);
      assert.match(panel, /preset=\{/);
      assert.match(panel, /busy=\{pending\}/);
    }

    assert.match(
      readRepoFile("app/components/hotel/ReservationsPanel.jsx"),
      /getReceptionReservationDateParams/
    );
    assert.match(
      readRepoFile("app/components/hotel/InHousePanel.jsx"),
      /getReceptionStayDateParams/
    );
  });

  test("guards against stale rows, duplicate requests, and exposes loading/error/empty states", () => {
    const panels = [
      readRepoFile("app/components/hotel/ReservationsPanel.jsx"),
      readRepoFile("app/components/hotel/InHousePanel.jsx"),
    ];

    for (const panel of panels) {
      // Request identity + stale response gate.
      assert.match(panel, /const requestSignature = useMemo\(\(\) => JSON\.stringify\(query\), \[query\]\)/);
      assert.match(panel, /loadedSignature === requestSignature/);
      assert.match(panel, /const pending = loading \|\| \(!resultsCurrent && !error\)/);
      assert.match(panel, /new AbortController\(\)/);
      assert.match(panel, /abortRef\.current\?\.abort\(\)/);
      assert.match(panel, /loadIdRef\.current/);
      assert.match(panel, /isValidReceptionDateRange/);

      // Avoid a duplicate load right after a mutation in the Reception parent.
      assert.match(panel, /if \(onChanged\) onChanged\(\);\s*else load\(\);/);

      // Loading / error / empty states and accessible busy signalling.
      assert.match(panel, /<LoadingRow/);
      assert.match(panel, /<EmptyState/);
      assert.match(panel, /<Banner tone="error"/);
      assert.match(panel, /aria-busy=\{pending\}/);
      assert.match(panel, /role="group"|busy=\{pending\}/);
    }

    const dateFilter = readRepoFile(
      "app/components/hotel/ReceptionDateFilter.jsx"
    );
    assert.match(dateFilter, /role="status"/);
    assert.match(dateFilter, /aria-live="polite"/);
    assert.match(dateFilter, /aria-busy=\{busy \|\| undefined\}/);
    assert.match(dateFilter, /common\.refreshing/);
  });

  test("provides EN and AM labels for every preset and no All dates state", () => {
    for (const preset of RECEPTION_DATE_PRESETS) {
      const labelKey = RECEPTION_PRESET_LABEL_KEYS[preset];
      assert.ok(HOTEL_UI_TRANSLATIONS.en[labelKey], `Missing en: ${labelKey}`);
      assert.ok(HOTEL_UI_TRANSLATIONS.am[labelKey], `Missing am: ${labelKey}`);
    }

    // The Reception date-filter workflow no longer exposes "All dates".
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        HOTEL_UI_TRANSLATIONS.en,
        "reception.allDates"
      ),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        HOTEL_UI_TRANSLATIONS.am,
        "reception.allDates"
      ),
      false
    );
  });

  test("validates inverted/malformed ranges while allowing an empty filter", () => {
    assert.equal(isValidReceptionDateRange("", ""), true);
    assert.equal(isValidReceptionDateRange("2026-12-07", ""), true);
    assert.equal(isValidReceptionDateRange("", "2026-12-13"), true);
    assert.equal(isValidReceptionDateRange("2026-12-07", "2026-12-13"), true);
    assert.equal(isValidReceptionDateRange("2026-12-13", "2026-12-07"), false);
    assert.equal(isValidReceptionDateRange("2026-2-7", "2026-12-13"), false);
    assert.equal(isValidReceptionDateRange("not-a-date", ""), false);
  });
});

function fakeFilter(preset) {
  return { preset, from: "2026-12-09", to: "2026-12-09" };
}
