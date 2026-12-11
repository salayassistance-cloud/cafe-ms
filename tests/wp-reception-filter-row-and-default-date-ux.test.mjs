import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { getAddisYMD } from "../lib/ethiopianCalendar.js";
import {
  RECEPTION_CUSTOM_PRESET,
  RECEPTION_DATE_PRESETS,
  RECEPTION_PRESET_LABEL_KEYS,
  getReceptionDatePresetRange,
  getReceptionDefaultFilter,
  getReceptionManualFilter,
  getReceptionPresetFilter,
  getReceptionReservationDateParams,
  getReceptionStayDateParams,
  mergeReceptionFilter,
  normalizeReceptionFilter,
} from "../lib/hotel/receptionDatePresets.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

const RESERVATIONS_PANEL = readRepoFile(
  "app/components/hotel/ReservationsPanel.jsx"
);
const IN_HOUSE_PANEL = readRepoFile("app/components/hotel/InHousePanel.jsx");
const RECEPTION_UI = readRepoFile("app/components/hotel/ReceptionUI.jsx");
const DATE_FILTER = readRepoFile(
  "app/components/hotel/ReceptionDateFilter.jsx"
);

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start >= 0, `missing start marker: ${startNeedle}`);
  const end = source.indexOf(endNeedle, start);
  assert.ok(end > start, `missing end marker after ${startNeedle}: ${endNeedle}`);
  return source.slice(start, end);
}

describe("WP-RECEPTION-FILTER-ROW-AND-DEFAULT-DATE-UX-CORRECTION-1", () => {
  test("initial Reception date state is today's Addis civil day with no preset highlighted", () => {
    // Both exact Addis boundaries, independent of the machine timezone.
    const lateAddis = new Date("2026-12-09T20:59:59.999Z"); // 23:59:59 Addis 12-09
    const addisMidnight = new Date("2026-12-09T21:00:00.000Z"); // 00:00 Addis 12-10

    assert.equal(getAddisYMD(lateAddis), "2026-12-09");
    assert.equal(getAddisYMD(addisMidnight), "2026-12-10");

    assert.deepEqual(getReceptionDefaultFilter(lateAddis), {
      preset: null,
      from: "2026-12-09",
      to: "2026-12-09",
    });
    assert.deepEqual(getReceptionDefaultFilter(addisMidnight), {
      preset: null,
      from: "2026-12-10",
      to: "2026-12-10",
    });

    // The default bounds are today's bounds, but the preset identity is null.
    const todayRange = getReceptionDatePresetRange("today", addisMidnight);
    assert.equal(getReceptionDefaultFilter(addisMidnight).from, todayRange.from);
    assert.equal(getReceptionDefaultFilter(addisMidnight).to, todayRange.to);
    assert.equal(getReceptionDefaultFilter(addisMidnight).preset, null);

    // An explicit null preset is preserved, while an omitted preset key still
    // means a manual/custom range.
    assert.equal(
      normalizeReceptionFilter({ preset: null, from: "2026-12-09", to: "2026-12-09" })
        .preset,
      null
    );
    assert.equal(
      normalizeReceptionFilter({ from: "2026-12-09", to: "2026-12-09" }).preset,
      RECEPTION_CUSTOM_PRESET
    );

    // Re-committing the same default state is a no-op.
    const once = getReceptionDefaultFilter(addisMidnight);
    assert.equal(mergeReceptionFilter(once, { ...once }), once);
  });

  test("the initial query is restricted to today, never an unrestricted/all-dates query", () => {
    const today = getReceptionDefaultFilter(new Date("2026-12-09T10:00:00+03:00"));

    assert.deepEqual(getReceptionReservationDateParams(today.from, today.to), {
      arrivalFrom: "2026-12-09",
      arrivalTo: "2026-12-09",
    });
    assert.deepEqual(getReceptionStayDateParams(today.from, today.to), {
      checkedInFrom: "2026-12-09",
      checkedInTo: "2026-12-09",
    });

    // The parent feeds the default bounds and preset into both panels.
    assert.match(
      RECEPTION_UI,
      /arrivalFrom=\{reservationDates\.from\}/
    );
    assert.match(RECEPTION_UI, /arrivalTo=\{reservationDates\.to\}/);
    assert.match(
      RECEPTION_UI,
      /arrivalPreset=\{reservationDates\.preset\}/
    );
    assert.match(RECEPTION_UI, /from=\{inHouseDates\.from\}/);
    assert.match(RECEPTION_UI, /to=\{inHouseDates\.to\}/);
    assert.match(RECEPTION_UI, /preset=\{inHouseDates\.preset\}/);

    // Panels derive API params from the committed bounds, not from the preset.
    assert.match(RESERVATIONS_PANEL, /getReceptionReservationDateParams\(arrivalFrom, arrivalTo\)/);
    assert.match(IN_HOUSE_PANEL, /getReceptionStayDateParams\(from, to\)/);
  });

  test("selecting Today highlights it explicitly; manual selection becomes custom", () => {
    const now = new Date("2026-12-09T10:00:00+03:00");
    const initial = getReceptionDefaultFilter(now);
    assert.equal(initial.preset, null);

    const today = getReceptionPresetFilter("today", now);
    assert.deepEqual(today, {
      preset: "today",
      from: "2026-12-09",
      to: "2026-12-09",
    });

    const afterToday = mergeReceptionFilter(initial, today);
    assert.equal(afterToday.preset, "today");
    // Same bounds and a different preset identity must not be deduplicated.
    assert.notEqual(afterToday, initial);

    const manual = getReceptionManualFilter("2026-12-01", "2026-12-05");
    assert.equal(manual.preset, RECEPTION_CUSTOM_PRESET);
    assert.deepEqual(mergeReceptionFilter(afterToday, manual), manual);
  });

  test("presets keep the exact order with Yesterday/Today/Tomorrow consecutive", () => {
    assert.deepEqual([...RECEPTION_DATE_PRESETS], [
      "lastWeek",
      "yesterday",
      "today",
      "tomorrow",
      "thisWeek",
    ]);

    const indexOf = (key) => RECEPTION_DATE_PRESETS.indexOf(key);
    assert.equal(indexOf("today"), indexOf("yesterday") + 1);
    assert.equal(indexOf("tomorrow"), indexOf("today") + 1);

    // EN and AM labels exist for every preset in the same fixed order.
    for (const preset of RECEPTION_DATE_PRESETS) {
      const key = RECEPTION_PRESET_LABEL_KEYS[preset];
      assert.ok(HOTEL_UI_TRANSLATIONS.en[key]);
      assert.ok(HOTEL_UI_TRANSLATIONS.am[key]);
    }
  });

  test("Status/View and the date filter share one desktop horizontal row, outside the preset group", () => {
    // The parent row aligns both the Status/View select and the date filter.
    for (const [panel, selectId] of [
      [RESERVATIONS_PANEL, "reservation-view"],
      [IN_HOUSE_PANEL, "stay-view"],
    ]) {
      const row = sliceBetween(
        panel,
        'className="mt-4 flex flex-wrap items-end gap-3 xl:flex-nowrap"',
        "{error ? ("
      );
      assert.match(row, /\bflex-wrap\b/);
      assert.match(row, /\bxl:flex-nowrap\b/);
      assert.match(row, new RegExp(`id="${selectId}"`));
      assert.match(row, /<ReceptionDateFilter/);
      assert.ok(
        row.indexOf(selectId) < row.indexOf("<ReceptionDateFilter"),
        "select and date filter must be siblings in the same row"
      );
    }

    // The date filter row is background-free: presets never share the
    // Status/View card or a panel of their own.
    assert.doesNotMatch(DATE_FILTER, /\bbg-\[#F8FAFC\]/);
    assert.doesNotMatch(DATE_FILTER, /rounded-2xl border/);
    assert.match(DATE_FILTER, /RECEPTION_PRESET_STRIP_CLASS/);
    assert.match(DATE_FILTER, /RECEPTION_PICKER_WRAPPER_CLASS/);

    // Status/View controls remain functional and independent of the preset
    // group: their <select> handlers only touch view + pagination.
    for (const [panel, selectId] of [
      [RESERVATIONS_PANEL, "reservation-view"],
      [IN_HOUSE_PANEL, "stay-view"],
    ]) {
      const handler = sliceBetween(
        panel,
        `id="${selectId}"`,
        "</select>"
      );
      assert.match(handler, /setView\(/);
      assert.match(handler, /setOffset\(0\)/);
      assert.doesNotMatch(handler, /updateDates|setLocalFilter|onDatesChange/);
    }

    // Date changes never reset Status/View.
    for (const panel of [RESERVATIONS_PANEL, IN_HOUSE_PANEL]) {
      assert.match(panel, /updateDates\(nextFrom, nextTo, nextPreset\);\s*setOffset\(0\);/);
      const dateHandler = sliceBetween(
        panel,
        "onChange={(nextFrom, nextTo, nextPreset)",
        "busy={pending}"
      );
      assert.doesNotMatch(dateHandler, /setView/);
    }
  });

  test("no Refreshing indicator is rendered in the preset/Clear area", () => {
    // The visible loading label, spinner and live-region slot are gone; the
    // group still carries aria-busy for loading-state semantics.
    assert.doesNotMatch(DATE_FILTER, /role="status"/);
    assert.doesNotMatch(DATE_FILTER, /aria-live="polite"/);
    assert.doesNotMatch(DATE_FILTER, /common\.refreshing/);
    assert.doesNotMatch(DATE_FILTER, /RECEPTION_STATUS_SLOT_CLASS/);
    assert.match(DATE_FILTER, /aria-busy=\{busy \|\| undefined\}/);
    // Clear is offered only while a preset (or custom range) is committed, and
    // its action is the original default state — never an all-dates query.
    assert.match(DATE_FILTER, /activePreset \? \(/);
    assert.match(DATE_FILTER, /getReceptionDefaultFilter/);
    assert.doesNotMatch(DATE_FILTER, /reception\.allDates|res\.clearDates|allowEmpty/);
  });

  test("the explanatory sentence is gone in EN and AM while functional content remains", () => {
    const sentence = "Active stays, check-out, finalized folios, and payment records.";
    const amharicSentence =
      "ንቁ ቆይታዎች፣ መውጣት፣ የተጠናቀቁ ሂሳቦች እና የክፍያ መዝገቦች።";

    assert.equal(HOTEL_UI_TRANSLATIONS.en["inhouse.subtitle"], undefined);
    assert.equal(HOTEL_UI_TRANSLATIONS.am["inhouse.subtitle"], undefined);
    assert.doesNotMatch(readRepoFile("lib/hotel/uiTranslations.js"), /inhouse\.subtitle/);
    assert.equal(
      Object.values(HOTEL_UI_TRANSLATIONS.en).includes(sentence),
      false
    );
    assert.equal(
      Object.values(HOTEL_UI_TRANSLATIONS.am).includes(amharicSentence),
      false
    );

    // The panel still renders its section title, refresh action, table, and
    // payment/check-out controls.
    assert.doesNotMatch(IN_HOUSE_PANEL, /inhouse\.subtitle/);
    assert.match(IN_HOUSE_PANEL, /title=\{t\("inhouse\.title"\)\}/);
    assert.match(IN_HOUSE_PANEL, /t\("common\.refresh"\)/);
    assert.match(IN_HOUSE_PANEL, /checkout|checkOut|folio|payment/i);
  });
});
