import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EMPTY_RECEPTION_FILTER,
  RECEPTION_DATE_PRESETS,
  RECEPTION_PRESET_LABEL_KEYS,
  getReceptionDefaultFilter,
  getReceptionPresetFilter,
  mergeReceptionFilter,
} from "../lib/hotel/receptionDatePresets.js";
import {
  RECEPTION_FILTER_ROOT_CLASS,
  RECEPTION_FILTER_ROW_CLASS,
  RECEPTION_PICKER_WRAPPER_CLASS,
  RECEPTION_PRESET_BUTTON_ACTIVE_CLASS,
  RECEPTION_PRESET_BUTTON_INACTIVE_CLASS,
  RECEPTION_PRESET_STRIP_CLASS,
  getReceptionPresetButtonClass,
} from "../lib/hotel/receptionDatePresetUi.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

const FILTER_SOURCE = readRepoFile(
  "app/components/hotel/ReceptionDateFilter.jsx"
);
const PICKER_SOURCE = readRepoFile(
  "app/components/EthiopianDateRangePicker.jsx"
);

function geometryTokens(className) {
  return className
    .split(/\s+/)
    .filter((token) =>
      /^(h-|w-|p-|px-|py-|gap-|text-(xs|sm|base|lg|xl)|font-|rounded-|border|leading-|whitespace-)/.test(
        token
      )
    )
    .sort();
}

describe("WP-RECEPTION-CALENDAR-DATE-PRESET-UI-POLISH-1", () => {
  test("renders exactly five presets, Ordered Last Week → This Week, with EN and AM labels", () => {
    assert.deepEqual([...RECEPTION_DATE_PRESETS], [
      "lastWeek",
      "yesterday",
      "today",
      "tomorrow",
      "thisWeek",
    ]);

    const expectedEn = [
      "Last Week",
      "Yesterday",
      "Today",
      "Tomorrow",
      "This Week",
    ];
    const expectedAm = [
      "ያለፈው ሳምንት",
      "ትናንት",
      "ዛሬ",
      "ነገ",
      "ይህ ሳምንት",
    ];

    assert.deepEqual(
      RECEPTION_DATE_PRESETS.map(
        (preset) => HOTEL_UI_TRANSLATIONS.en[RECEPTION_PRESET_LABEL_KEYS[preset]]
      ),
      expectedEn
    );
    assert.deepEqual(
      RECEPTION_DATE_PRESETS.map(
        (preset) => HOTEL_UI_TRANSLATIONS.am[RECEPTION_PRESET_LABEL_KEYS[preset]]
      ),
      expectedAm
    );

    // Yesterday, Today, Tomorrow are consecutive, in that exact order.
    const yesterday = RECEPTION_DATE_PRESETS.indexOf("yesterday");
    assert.equal(RECEPTION_DATE_PRESETS[yesterday + 1], "today");
    assert.equal(RECEPTION_DATE_PRESETS[yesterday + 2], "tomorrow");

    // The component maps the constant directly; it never sorts or reorders.
    assert.match(FILTER_SOURCE, /RECEPTION_DATE_PRESETS\.map/);
    assert.doesNotMatch(FILTER_SOURCE, /\.sort\(/);
    assert.doesNotMatch(FILTER_SOURCE, /reverse\(/);
  });

  test("active and inactive presets keep identical geometry and only change colour/shadow", () => {
    const active = getReceptionPresetButtonClass(true);
    const inactive = getReceptionPresetButtonClass(false);

    assert.ok(active.includes(RECEPTION_PRESET_BUTTON_ACTIVE_CLASS));
    assert.ok(inactive.includes(RECEPTION_PRESET_BUTTON_INACTIVE_CLASS));
    assert.deepEqual(geometryTokens(active), geometryTokens(inactive));

    for (const token of [
      "h-9",
      "px-3",
      "text-xs",
      "font-extrabold",
      "rounded-xl",
      "whitespace-nowrap",
      "shrink-0",
      "leading-none",
    ]) {
      assert.ok(active.includes(token), `active missing ${token}`);
      assert.ok(inactive.includes(token), `inactive missing ${token}`);
    }

    // Active/inactive extras must not change size, padding, weight, or radius.
    for (const extra of [
      RECEPTION_PRESET_BUTTON_ACTIVE_CLASS,
      RECEPTION_PRESET_BUTTON_INACTIVE_CLASS,
    ]) {
      assert.doesNotMatch(extra, /\bh-/);
      assert.doesNotMatch(extra, /\bw-/);
      assert.doesNotMatch(extra, /\bp[xy]?-/);
      assert.doesNotMatch(extra, /\btext-(xs|sm|base|lg|xl)\b/);
      assert.doesNotMatch(extra, /\bfont-/);
      assert.doesNotMatch(extra, /\brounded-/);
      assert.doesNotMatch(extra, /\bborder(?!-)/);
      assert.doesNotMatch(extra, /\b(scale|translate|rotate)-/);
    }
  });

  test("date presets are a neutral background-free group, not a panel", () => {
    for (const token of [
      RECEPTION_FILTER_ROOT_CLASS,
      RECEPTION_FILTER_ROW_CLASS,
      RECEPTION_PRESET_STRIP_CLASS,
    ]) {
      assert.doesNotMatch(token, /\bbg-\[/);
      assert.doesNotMatch(token, /\bborder\b/);
      assert.doesNotMatch(token, /\bp-1\.5\b/);
      assert.doesNotMatch(token, /\brounded-2xl\b/);
      assert.doesNotMatch(token, /min-h-\[/);
    }

    assert.match(RECEPTION_FILTER_ROW_CLASS, /\bflex\b/);
    assert.match(RECEPTION_FILTER_ROW_CLASS, /\bflex-wrap\b/);
    assert.match(RECEPTION_FILTER_ROW_CLASS, /\bxl:flex-nowrap\b/);

    // The preset strip sits beside the calendar in the same row, outside any
    // Status/View container.
    const render = FILTER_SOURCE.slice(FILTER_SOURCE.indexOf("return ("));
    const rowIndex = render.indexOf("RECEPTION_FILTER_ROW_CLASS");
    const pickerIndex = render.indexOf("RECEPTION_PICKER_WRAPPER_CLASS");
    const stripIndex = render.indexOf("RECEPTION_PRESET_STRIP_CLASS");

    assert.ok(rowIndex >= 0, "missing filter row");
    assert.ok(rowIndex < pickerIndex, "calendar must be inside the filter row");
    assert.ok(pickerIndex < stripIndex, "presets follow the calendar in the row");
    assert.match(render, /<EthiopianDateRangePicker/);

    // The old reserved "Refreshing" busy slot is gone; no extra status block
    // renders after the presets/Clear.
    assert.doesNotMatch(FILTER_SOURCE, /RECEPTION_STATUS_SLOT_CLASS/);
    assert.doesNotMatch(FILTER_SOURCE, /common\.refreshing/);
  });

  test("calendar width is reserved and narrow widths wrap deliberately", () => {
    assert.match(RECEPTION_PICKER_WRAPPER_CLASS, /\bw-full\b/);
    assert.match(RECEPTION_PICKER_WRAPPER_CLASS, /sm:w-\[17rem\]/);
    assert.match(RECEPTION_PICKER_WRAPPER_CLASS, /\bsm:shrink-0\b/);

    assert.match(RECEPTION_FILTER_ROW_CLASS, /\bflex-wrap\b/);
    assert.match(RECEPTION_PRESET_STRIP_CLASS, /\bflex-wrap\b/);

    assert.doesNotMatch(RECEPTION_FILTER_ROW_CLASS, /overflow-(hidden|x-hidden)/);
    assert.doesNotMatch(RECEPTION_PRESET_STRIP_CLASS, /overflow-(hidden|x-hidden)/);
    assert.doesNotMatch(RECEPTION_FILTER_ROW_CLASS, /\bw-\[/);
    assert.doesNotMatch(RECEPTION_PRESET_STRIP_CLASS, /\bw-\[/);
  });

  test("repeated preset selection never reorders controls or re-commits an unchanged preset", () => {
    const now = new Date("2026-12-09T10:00:00+03:00");
    const clicks = [
      "today",
      "lastWeek",
      "tomorrow",
      "today",
      "thisWeek",
      "yesterday",
      "today",
    ];

    let state = getReceptionDefaultFilter(now);
    for (const preset of clicks) {
      state = mergeReceptionFilter(state, getReceptionPresetFilter(preset, now));
    }

    assert.deepEqual(state, {
      preset: "today",
      from: "2026-12-09",
      to: "2026-12-09",
    });
    assert.deepEqual([...RECEPTION_DATE_PRESETS], [
      "lastWeek",
      "yesterday",
      "today",
      "tomorrow",
      "thisWeek",
    ]);

    const once = mergeReceptionFilter(
      EMPTY_RECEPTION_FILTER,
      getReceptionPresetFilter("today", now)
    );
    const twice = mergeReceptionFilter(
      once,
      getReceptionPresetFilter("today", now)
    );
    assert.equal(twice, once);
  });

  test("the Refreshing indicator is gone, Next Week is gone, and Clear is preset-scoped", () => {
    // No visible loading label or spinner in the preset/Clear area.
    assert.doesNotMatch(FILTER_SOURCE, /role="status"/);
    assert.doesNotMatch(FILTER_SOURCE, /aria-live="polite"/);
    assert.doesNotMatch(FILTER_SOURCE, /common\.refreshing/);
    assert.doesNotMatch(FILTER_SOURCE, /busy \? "" : "invisible"/);
    // Loading state is still exposed non-visually through aria-busy.
    assert.match(FILTER_SOURCE, /aria-busy=\{busy \|\| undefined\}/);

    // Next Week no longer exists as a preset or label.
    assert.doesNotMatch(FILTER_SOURCE, /nextWeek|presetNextWeek/);

    // Clear is rendered only alongside a committed preset and resets to the
    // original default state rather than an unrestricted query.
    assert.match(FILTER_SOURCE, /activePreset \? \(/);
    assert.match(FILTER_SOURCE, /getReceptionDefaultFilter/);
    assert.doesNotMatch(FILTER_SOURCE, /reception\.allDates/);
    assert.doesNotMatch(FILTER_SOURCE, /res\.clearDates/);
    assert.doesNotMatch(FILTER_SOURCE, /allowEmpty/);
    assert.doesNotMatch(FILTER_SOURCE, /emptyLabel/);

    // The calendar trigger keeps a compact, width-constrained, truncating label
    // so its text cannot push the preset row around.
    assert.match(PICKER_SOURCE, /compact \? "h-9" : "h-10"/);
    assert.match(PICKER_SOURCE, /min-w-0 truncate/);
    assert.match(PICKER_SOURCE, /className=\{`relative \$\{className\}`\}/);
  });

  test("long EN/AM labels cannot change button geometry", () => {
    for (const preset of RECEPTION_DATE_PRESETS) {
      const en = HOTEL_UI_TRANSLATIONS.en[RECEPTION_PRESET_LABEL_KEYS[preset]];
      const am = HOTEL_UI_TRANSLATIONS.am[RECEPTION_PRESET_LABEL_KEYS[preset]];
      assert.ok(en.trim().length > 0);
      assert.ok(am.trim().length > 0);
      assert.equal(en.includes("\n"), false);
      assert.equal(am.includes("\n"), false);
    }

    const base = getReceptionPresetButtonClass(false);
    assert.match(base, /\bwhitespace-nowrap\b/);
    assert.match(base, /\bshrink-0\b/);
    assert.doesNotMatch(base, /\bw-(?:\d|\[)/);
  });
});
