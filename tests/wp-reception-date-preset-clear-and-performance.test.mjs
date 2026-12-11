import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { getAddisYMD } from "../lib/ethiopianCalendar.js";
import {
  RECEPTION_DATE_PRESETS,
  getReceptionDefaultFilter,
  getReceptionPresetFilter,
  mergeReceptionFilter,
} from "../lib/hotel/receptionDatePresets.js";
import {
  RECEPTION_CLEAR_BUTTON_CLASS,
  RECEPTION_PRESET_BUTTON_ACTIVE_CLASS,
  RECEPTION_PRESET_BUTTON_INACTIVE_CLASS,
} from "../lib/hotel/receptionDatePresetUi.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

const DATE_FILTER = readRepoFile(
  "app/components/hotel/ReceptionDateFilter.jsx"
);
const PRESET_UI = readRepoFile("lib/hotel/receptionDatePresetUi.js");
const PANELS = [
  readRepoFile("app/components/hotel/ReservationsPanel.jsx"),
  readRepoFile("app/components/hotel/InHousePanel.jsx"),
];

// 2026-12-09 is a Wednesday in Africa/Addis_Ababa.
const WEDNESDAY = new Date("2026-12-09T10:00:00+03:00");

describe("BONO-RECEPTION-DATE-PRESET-CLEAR-AND-RESPONSIVENESS-1", () => {
  test("the preset set is five, Next Week is gone, and every remaining range is correct", () => {
    assert.deepEqual([...RECEPTION_DATE_PRESETS], [
      "lastWeek",
      "yesterday",
      "today",
      "tomorrow",
      "thisWeek",
    ]);
    assert.equal(RECEPTION_DATE_PRESETS.includes("nextWeek"), false);

    const expected = {
      lastWeek: { from: "2026-11-30", to: "2026-12-06" },
      yesterday: { from: "2026-12-08", to: "2026-12-08" },
      today: { from: "2026-12-09", to: "2026-12-09" },
      tomorrow: { from: "2026-12-10", to: "2026-12-10" },
      thisWeek: { from: "2026-12-07", to: "2026-12-13" },
    };

    for (const preset of RECEPTION_DATE_PRESETS) {
      assert.deepEqual(
        getReceptionPresetFilter(preset, WEDNESDAY),
        { preset, ...expected[preset] },
        `Preset ${preset} must commit its identity and bounds together`
      );
    }

    // The removed preset cannot be selected any more.
    assert.equal(getReceptionPresetFilter("nextWeek", WEDNESDAY), null);
  });

  test("Clear restores the original default range with no preset highlighted", () => {
    const reset = getReceptionDefaultFilter(WEDNESDAY);
    assert.deepEqual(reset, {
      preset: null,
      from: "2026-12-09",
      to: "2026-12-09",
    });
    assert.equal(reset.from, getAddisYMD(WEDNESDAY));

    for (const preset of RECEPTION_DATE_PRESETS) {
      const selected = getReceptionPresetFilter(preset, WEDNESDAY);
      const cleared = mergeReceptionFilter(selected, reset);

      assert.deepEqual(cleared, {
        preset: null,
        from: "2026-12-09",
        to: "2026-12-09",
      });
      // A selected preset always yields a new state, so the parent commits the
      // reset and the panel can react to the removed highlight.
      assert.notEqual(cleared, selected);
    }

    // Clearing the already-default state is a no-op (same reference), so the
    // Clear control can never trigger a duplicate request.
    assert.equal(mergeReceptionFilter(reset, getReceptionDefaultFilter(WEDNESDAY)), reset);

    // Manual ranges clear back to the default too.
    const manual = { preset: "custom", from: "2026-12-01", to: "2026-12-05" };
    assert.deepEqual(mergeReceptionFilter(manual, reset), reset);
  });

  test("Clear is rendered only for a committed preset and uses BONO tokens", () => {
    assert.match(DATE_FILTER, /const activePreset = preset \?\? null;/);
    assert.match(DATE_FILTER, /\{activePreset \? \(/);
    assert.match(DATE_FILTER, /onClick=\{handleClear\}/);
    assert.match(DATE_FILTER, /getReceptionDefaultFilter\(\)/);
    assert.match(DATE_FILTER, /IconX/);
    assert.match(DATE_FILTER, /RECEPTION_CLEAR_BUTTON_CLASS/);

    // Clear shares the preset geometry and the neutral BONO palette.
    assert.match(RECEPTION_CLEAR_BUTTON_CLASS, /\bh-9\b/);
    assert.match(RECEPTION_CLEAR_BUTTON_CLASS, /\bpx-3\b/);
    assert.match(RECEPTION_CLEAR_BUTTON_CLASS, /text-\[#667085\]/);
    assert.doesNotMatch(RECEPTION_CLEAR_BUTTON_CLASS, /FFD600/);
  });

  test("preset styling no longer uses the old yellow accent", () => {
    assert.doesNotMatch(PRESET_UI, /FFD600/);
    assert.doesNotMatch(RECEPTION_PRESET_BUTTON_ACTIVE_CLASS, /FFD600/);
    assert.doesNotMatch(RECEPTION_PRESET_BUTTON_INACTIVE_CLASS, /FFD600/);

    // Active state reuses the reception tab accent; inactive stays neutral.
    assert.match(RECEPTION_PRESET_BUTTON_ACTIVE_CLASS, /bg-\[#FF5E00\]/);
    assert.match(RECEPTION_PRESET_BUTTON_ACTIVE_CLASS, /text-white/);
    assert.match(RECEPTION_PRESET_BUTTON_INACTIVE_CLASS, /text-\[#667085\]/);
  });

  test("panels start the fetch without a macrotask delay and keep current rows during a refetch", () => {
    for (const panel of PANELS) {
      // No deferred macrotask between the committed date change and the fetch.
      assert.doesNotMatch(panel, /setTimeout\s*\(\s*\(\s*\)\s*=>\s*\{\s*load\(\);/);
      assert.match(panel, /queueMicrotask\(\(\) => \{/);
      assert.match(panel, /useEffect\(\(\) => \{/);

      // The full loading row is limited to the first load; existing rows stay
      // visible (dimmed) so changing a preset does not flash a blank table.
      assert.match(panel, /\{pending && items\.length === 0 \? \(/);
      assert.match(panel, /pending && items\.length > 0 \? "opacity-60"/);

      // Stale-response protection remains intact.
      assert.match(panel, /new AbortController\(\)/);
      assert.match(panel, /loadIdRef\.current/);
      assert.match(panel, /const pending = loading \|\| \(!resultsCurrent && !error\)/);
    }
  });

  test("refresh is icon-only with an accessible label and keeps its behaviour", () => {
    for (const panel of PANELS) {
      assert.match(panel, /aria-label=\{t\("common\.refresh"\)\}/);
      assert.match(panel, /title=\{t\("common\.refresh"\)\}/);
      assert.match(panel, /onClick=\{load\}/);
      assert.doesNotMatch(panel, /\{t\("common\.refresh"\)\}\s*<\/button>/);
    }
  });
});
