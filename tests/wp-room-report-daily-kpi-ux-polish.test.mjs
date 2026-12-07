import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import {
  filterActiveDailyRows,
  hasDailyReportActivity,
} from "../lib/hotel/reportDailyFilter.js";
import {
  detectActiveReportPreset,
  getHotelReportDatePresets,
} from "../lib/hotel/reportPresets.js";
import { renderHotelReportsSummaryCsv } from "../lib/hotel/services/reportsCsv.js";
import { renderHotelReportsSummaryPdf } from "../lib/hotel/services/reportsPdf.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

function makeBaseSummary(days) {
  return {
    range: { from: "2026-12-01", to: "2026-12-04", dayCount: days.length, maxDays: 92 },
    totals: {
      occupiedRoomNights: 2,
      availableRoomNights: 8,
      occupancyRatePct: 25,
      paymentsRecordedMinor: 150000,
      paymentsRecordedCount: 1,
      paymentsVoidedMinor: 0,
      paymentsVoidedCount: 0,
      postedRoomChargesMinor: 200000,
      postedServiceChargesMinor: 25000,
      postedOtherChargesMinor: 0,
      postedRoomServicesMinor: 25000,
      totalPostedChargesMinor: 225000,
      checkedOutOutstandingMinor: 75000,
      inHouseOutstandingMinor: 0,
      outstandingMinor: 75000,
      adrMinor: 100000,
      revparMinor: 25000,
      scheduledArrivals: 1,
      noShowArrivals: 0,
      checkIns: 1,
      departuresDue: 0,
      checkOuts: 1,
    },
    days,
    inventory: {
      roomsTotal: 2,
      roomsActive: 2,
      roomsInactive: 0,
      roomsByOperationalStatus: { AVAILABLE: 1, OCCUPIED: 1 },
      roomTypesTotal: 1,
      roomTypesActive: 1,
    },
    methodBreakdown: { CASH: 150000 },
    denominatorCoverage: { fullyCovered: true, uncoveredDates: [] },
  };
}

function emptyDay(date) {
  return {
    date,
    occupiedRoomNights: 0,
    availableRoomNights: 2,
    occupancyRatePct: 0,
    paymentsRecordedMinor: 0,
    paymentsVoidedMinor: 0,
    postedRoomChargesMinor: 0,
    postedRoomServicesMinor: 0,
    scheduledArrivals: 0,
    noShowArrivals: 0,
    checkIns: 0,
    departuresDue: 0,
    checkOuts: 0,
  };
}

describe("WP-ROOM-REPORT-DAILY-KPI-UX-POLISH-1", () => {
  test("1-8. Daily Breakdown omits inactive dates, keeps payment/charge/operational dates, preserves order and totals", async () => {
    const dayInactive = emptyDay("2026-12-01");
    const dayPaymentOnly = { ...emptyDay("2026-12-02"), paymentsRecordedMinor: 150000 };
    const dayChargesOnly = { ...emptyDay("2026-12-03"), postedRoomChargesMinor: 200000, postedRoomServicesMinor: 25000 };
    const dayOperationalOnly = { ...emptyDay("2026-12-04"), scheduledArrivals: 1 };

    assert.equal(hasDailyReportActivity(dayInactive), false);
    assert.equal(hasDailyReportActivity(dayPaymentOnly), true);
    assert.equal(hasDailyReportActivity(dayChargesOnly), true);
    assert.equal(hasDailyReportActivity(dayOperationalOnly), true);
    assert.equal(hasDailyReportActivity(null), false);

    const filtered = filterActiveDailyRows([
      dayInactive,
      dayPaymentOnly,
      dayChargesOnly,
      dayOperationalOnly,
    ]);
    assert.deepEqual(
      filtered.map((d) => d.date),
      ["2026-12-02", "2026-12-03", "2026-12-04"]
    );

    // Empty range / all inactive days -> empty array (triggers empty state in UI)
    assert.deepEqual(filterActiveDailyRows([emptyDay("2026-12-01"), emptyDay("2026-12-02")]), []);

    // CSV & PDF omit inactive date 2026-12-01 while keeping active dates and unchanged totals
    const summary = makeBaseSummary([dayInactive, dayPaymentOnly, dayChargesOnly, dayOperationalOnly]);
    const csv = renderHotelReportsSummaryCsv(summary);
    assert.ok(!csv.includes("2026-12-01,"));
    assert.ok(csv.includes("2026-12-02,"));
    assert.ok(csv.includes("2026-12-03,"));
    assert.ok(csv.includes("2026-12-04,"));
    assert.ok(csv.includes("Payments collected (ETB),1500.00"));

    const pdfBuf = await renderHotelReportsSummaryPdf(summary, {
      compress: false,
      generatedAt: new Date("2026-12-05T10:00:00.000Z"),
    });
    assert.ok(Buffer.isBuffer(pdfBuf) && pdfBuf.length > 100);
  });

  test("9-17, 19. Financial Summary icon removal, KPI simplification, smooth presets, and Ethiopian Calendar consistency", () => {
    const panelSrc = fs.readFileSync(
      new URL("../app/components/hotel/RoomReportsPanel.jsx", import.meta.url),
      "utf8"
    );

    // 9. Decorative top-right icons removed from Financial Summary cards
    const financialSectionStart = panelSrc.indexOf('aria-labelledby="reports-financial-heading"');
    const staySectionStart = panelSrc.indexOf("Activity & Payment Table");
    const financialSlice = panelSrc.slice(financialSectionStart, staySectionStart);
    assert.ok(!financialSlice.includes("Icon={"));

    // 10. Operational & Revenue KPIs section removed per WP-ROOM-REPORTS-UI-CLARITY-AND-LOADING-1
    assert.ok(!panelSrc.includes("reports.reportTotals"));
    assert.ok(!panelSrc.includes('t("reports.operationalKpisHeading")'));
    assert.ok(!panelSrc.includes('t("reports.postedRoomServices")'));

    // 6. DailyTable uses filterActiveDailyRows and daily.noActivity empty state
    assert.ok(panelSrc.includes("filterActiveDailyRows(days)"));
    assert.ok(panelSrc.includes('t("daily.noActivity")'));
    assert.ok(panelSrc.includes('t("daily.noActivityBody")'));

    // 13-17. Smooth preset interaction: immediate state update, no disabled={loading} lock, reduced-motion, no-op on same range
    const navStart = panelSrc.indexOf('aria-label={t("reports.reportDates")}');
    const navEnd = panelSrc.indexOf("EthiopianDateRangePicker", navStart);
    const presetNavSlice = panelSrc.slice(navStart, navEnd);
    assert.ok(!presetNavSlice.includes("disabled={loading}"));
    assert.ok(presetNavSlice.includes("motion-reduce:transition-none"));
    assert.ok(panelSrc.includes("if (start === from && end === to) return;"));
    assert.ok(panelSrc.includes("abortRef.current?.abort()"));
    assert.ok(panelSrc.includes("loadIdRef.current !== requestId"));
    assert.ok(panelSrc.includes("EthiopianDateRangePicker"));
  });

  test("18, 20. EN/AM empty-state translations and preset date semantics remain intact", () => {
    for (const k of ["daily.noActivity", "daily.noActivityBody", "reports.operationalKpisHeading"]) {
      assert.equal(typeof HOTEL_UI_TRANSLATIONS.en[k], "string");
      assert.ok(HOTEL_UI_TRANSLATIONS.en[k].trim().length > 0);
      assert.equal(typeof HOTEL_UI_TRANSLATIONS.am[k], "string");
      assert.ok(HOTEL_UI_TRANSLATIONS.am[k].trim().length > 0);
    }

    const fixedNow = new Date("2026-12-06T12:00:00.000+03:00");
    const presets = getHotelReportDatePresets(fixedNow);
    assert.equal(presets.length, 5);
    assert.equal(detectActiveReportPreset("2026-12-06", "2026-12-06", fixedNow), "TODAY");
    assert.equal(detectActiveReportPreset("2026-12-05", "2026-12-05", fixedNow), "YESTERDAY");
  });
});
