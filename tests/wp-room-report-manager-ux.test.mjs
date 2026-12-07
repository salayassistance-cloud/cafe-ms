import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import {
  getHotelReportDatePresets,
  detectActiveReportPreset,
  HOTEL_REPORT_PRESET_KEYS,
} from "../lib/hotel/reportPresets.js";
import { buildHotelReportsSummary } from "../lib/hotel/services/reports.js";
import { renderHotelReportsSummaryCsv } from "../lib/hotel/services/reportsCsv.js";
import { renderHotelReportsSummaryPdf } from "../lib/hotel/services/reportsPdf.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

function makeFakeQuery(rows) {
  return {
    select() {
      return this;
    },
    lean: async () => rows,
  };
}

function makeFakeConn({
  stays = [],
  payments = [],
  voidedPayments = [],
  stayPayments = [],
  reservations = [],
  rooms = [],
  roomTypes = [],
  postedChargesWindow = [],
  stayCharges = [],
} = {}) {
  const models = {
    Stay: { find: () => makeFakeQuery(stays) },
    HotelPayment: {
      find: (filter = {}) => {
        if (filter.stayId) return makeFakeQuery(stayPayments);
        if (filter.status === "VOIDED") return makeFakeQuery(voidedPayments);
        return makeFakeQuery(payments);
      },
    },
    Reservation: { find: () => makeFakeQuery(reservations) },
    Room: { find: () => makeFakeQuery(rooms) },
    RoomType: { find: () => makeFakeQuery(roomTypes) },
    HotelFolioCharge: {
      find: (filter = {}) => {
        if (filter.stayId) return makeFakeQuery(stayCharges);
        return makeFakeQuery(postedChargesWindow);
      },
    },
  };
  return { models };
}

describe("WP-ROOM-REPORT-MANAGER-UX-1: Presets, Canonical Summary, Table & EN/AM Localization", () => {
  test("1-3. Date presets use Addis civil dates, Monday-first week boundary, and inclusive 7-day LAST_7_DAYS", () => {
    // 2026-12-06 is Sunday in Addis Ababa (UTC+03:00). Monday of that week is 2026-11-30.
    const fixedNow = new Date("2026-12-06T12:00:00.000+03:00");
    const presets = getHotelReportDatePresets(fixedNow);
    assert.deepEqual(
      presets.map((p) => p.key),
      HOTEL_REPORT_PRESET_KEYS
    );

    const byKey = Object.fromEntries(presets.map((p) => [p.key, p]));
    assert.deepEqual(byKey.TODAY, { key: "TODAY", from: "2026-12-06", to: "2026-12-06" });
    assert.deepEqual(byKey.YESTERDAY, { key: "YESTERDAY", from: "2026-12-05", to: "2026-12-05" });
    assert.deepEqual(byKey.THIS_WEEK, { key: "THIS_WEEK", from: "2026-11-30", to: "2026-12-06" });
    assert.deepEqual(byKey.LAST_7_DAYS, { key: "LAST_7_DAYS", from: "2026-11-30", to: "2026-12-06" });
    assert.equal(byKey.THIS_MONTH.to, "2026-12-06");
    assert.ok(byKey.THIS_MONTH.from <= "2026-12-06");

    assert.equal(detectActiveReportPreset("2026-12-06", "2026-12-06", fixedNow), "TODAY");
    assert.equal(detectActiveReportPreset("2026-12-05", "2026-12-05", fixedNow), "YESTERDAY");
    assert.equal(detectActiveReportPreset("2026-12-01", "2026-12-04", fixedNow), "CUSTOM");
  });

  test("4-15. Single canonical buildHotelReportsSummary reconciles totals, stayRows, CSV, and PDF without double counting or null fabrication", async () => {
    const fixedNow = new Date("2026-12-06T12:00:00.000+03:00").getTime();
    const stayOutId = "650000000000000000000001";
    const stayInId = "650000000000000000000002";
    const room1Id = "650000000000000000000011";
    const room2Id = "650000000000000000000012";

    const conn = makeFakeConn({
      stays: [
        {
          _id: stayOutId,
          roomId: room1Id,
          reservationNumber: "RES-101",
          guestSnapshot: { fullName: "Abebe Bikila" },
          roomSnapshot: { roomNumber: "101" },
          arrivalDate: new Date("2026-12-04T00:00:00.000+03:00"),
          departureDate: new Date("2026-12-06T00:00:00.000+03:00"),
          checkedInAt: new Date("2026-12-04T14:00:00.000+03:00"),
          checkedOutAt: new Date("2026-12-06T10:00:00.000+03:00"),
          status: "CHECKED_OUT",
          nightlyRate: 2000,
          billableNights: 2,
          roomCharges: 4000,
          totalCharges: 4500,
          chargeRule: "CALENDAR_NIGHTS_MIN_ONE",
        },
        {
          _id: stayInId,
          roomId: room2Id,
          reservationNumber: "RES-102",
          guestSnapshot: { fullName: "Tirunesh Dibaba" },
          roomSnapshot: { roomNumber: "102" },
          arrivalDate: new Date("2026-12-05T00:00:00.000+03:00"),
          departureDate: new Date("2026-12-07T00:00:00.000+03:00"),
          checkedInAt: new Date("2026-12-05T15:00:00.000+03:00"),
          checkedOutAt: null,
          status: "IN_HOUSE",
          nightlyRate: 1500,
          billableNights: null,
          roomCharges: null,
          totalCharges: null,
          chargeRule: "CALENDAR_NIGHTS_MIN_ONE",
        },
      ],
      payments: [
        { amountMinor: 300000, method: "CASH", recordedAt: new Date("2026-12-06T09:00:00.000+03:00") },
      ],
      stayPayments: [
        { stayId: stayOutId, amountMinor: 300000 },
        { stayId: stayInId, amountMinor: 50000 },
      ],
      postedChargesWindow: [
        { category: "ROOM_SERVICE", status: "POSTED", amountMinor: 20000, postedAt: new Date("2026-12-05T18:00:00.000+03:00") },
        { category: "MINIBAR", status: "POSTED", amountMinor: 5000, postedAt: new Date("2026-12-05T18:05:00.000+03:00") },
        { category: "LAUNDRY", status: "POSTED", amountMinor: 5000, postedAt: new Date("2026-12-05T18:10:00.000+03:00") },
        { category: "SPA", status: "POSTED", amountMinor: 5000, postedAt: new Date("2026-12-05T18:15:00.000+03:00") },
        { category: "TRANSPORT", status: "POSTED", amountMinor: 5000, postedAt: new Date("2026-12-05T18:20:00.000+03:00") },
        { category: "DAMAGE", status: "POSTED", amountMinor: 10000, postedAt: new Date("2026-12-05T18:25:00.000+03:00") },
        { category: "OTHER", status: "POSTED", amountMinor: 15000, postedAt: new Date("2026-12-05T18:30:00.000+03:00") },
        // VOIDED charges must never count
        { category: "ROOM_SERVICE", status: "VOIDED", amountMinor: 99900, postedAt: new Date("2026-12-05T19:00:00.000+03:00") },
        { category: "OTHER", status: "VOIDED", amountMinor: 88800, postedAt: new Date("2026-12-05T19:05:00.000+03:00") },
      ],
      stayCharges: [
        { stayId: stayOutId, category: "ROOM_SERVICE", status: "POSTED", amountMinor: 50000 },
        { stayId: stayInId, category: "LAUNDRY", status: "POSTED", amountMinor: 25000 },
        { stayId: stayInId, category: "OTHER", status: "POSTED", amountMinor: 15000 },
        { stayId: stayInId, category: "OTHER", status: "VOIDED", amountMinor: 99900 },
      ],
      rooms: [
        { _id: room1Id, isActive: true, operationalStatus: "AVAILABLE", statusHistory: [{ status: "AVAILABLE", changedAt: new Date("2026-12-01T00:00:00.000+03:00") }] },
        { _id: room2Id, isActive: true, operationalStatus: "OCCUPIED", statusHistory: [{ status: "AVAILABLE", changedAt: new Date("2026-12-01T00:00:00.000+03:00") }] },
      ],
    });

    const summary = await buildHotelReportsSummary({
      connection: conn,
      from: "2026-12-05",
      to: "2026-12-06",
      now: fixedNow,
    });

    // Total Payments Received != Total Charges; Service vs Other partitioned cleanly
    assert.equal(summary.totals.paymentsRecordedMinor, 300000);
    assert.equal(summary.totals.postedRoomChargesMinor, 400000);
    assert.equal(summary.totals.postedServiceChargesMinor, 50000);
    assert.equal(summary.totals.postedOtherChargesMinor, 15000);
    assert.equal(summary.totals.postedRoomServicesMinor, 65000);
    assert.equal(
      summary.totals.totalPostedChargesMinor,
      summary.totals.postedRoomChargesMinor +
        summary.totals.postedServiceChargesMinor +
        summary.totals.postedOtherChargesMinor
    );
    assert.equal(summary.totals.totalPostedChargesMinor, 465000);

    // IN_HOUSE and CHECKED_OUT outstanding remain separated
    assert.equal(summary.totals.checkedOutOutstandingMinor, 150000);
    // IN_HOUSE: 1 night (Dec 5 -> Dec 6 = 1500 ETB = 150000) + 25000 service + 15000 other - 50000 paid = 140000
    assert.equal(summary.totals.inHouseOutstandingMinor, 140000);

    // ADR & RevPAR formulas preserved
    assert.equal(summary.totals.occupiedRoomNights, 4); // 2 rooms * 2 days
    assert.equal(summary.totals.availableRoomNights, 4);
    assert.equal(summary.totals.adrMinor, 100000);
    assert.equal(summary.totals.revparMinor, 100000);

    // Stay activity rows reconcile with canonical stay records
    assert.equal(summary.stayRows.length, 2);
    const inRow = summary.stayRows.find((r) => r.stayId === stayInId);
    const outRow = summary.stayRows.find((r) => r.stayId === stayOutId);
    assert.equal(inRow.checkedOutAt, null);
    assert.equal(inRow.roomChargesMinor, 150000);
    assert.equal(inRow.serviceChargesMinor, 25000);
    assert.equal(inRow.otherChargesMinor, 15000);
    assert.equal(inRow.totalChargesMinor, 190000);
    assert.equal(inRow.paymentsReceivedMinor, 50000);
    assert.equal(inRow.outstandingMinor, 140000);

    assert.equal(outRow.roomChargesMinor, 400000);
    assert.equal(outRow.serviceChargesMinor, 50000);
    assert.equal(outRow.otherChargesMinor, 0);
    assert.equal(outRow.totalChargesMinor, 450000);
    assert.equal(outRow.paymentsReceivedMinor, 300000);
    assert.equal(outRow.outstandingMinor, 150000);

    // CSV & PDF include reconciled Service, Other, and Total posted charges
    const csv = renderHotelReportsSummaryCsv(summary);
    assert.ok(csv.includes("Service charges (ETB),500.00"));
    assert.ok(csv.includes("Other charges (ETB),150.00"));
    assert.ok(csv.includes("Total posted charges (ETB),4650.00"));
    const pdfBuf = await renderHotelReportsSummaryPdf(summary, { generatedAt: fixedNow });
    assert.ok(Buffer.isBuffer(pdfBuf) && pdfBuf.length > 100);
  });

  test("13, 14, 16. RoomReportsPanel ordering, Scheduled arrivals preservation, and complete EN/AM translations", () => {
    const src = fs.readFileSync("app/components/hotel/RoomReportsPanel.jsx", "utf8");

    // Top financial summary appears before Activity & Payment table, and Operational KPIs section is removed
    const finIdx = src.indexOf("reports-financial-heading");
    const tableIdx = src.indexOf("reports.stayTableTitle");
    const lowerIdx = src.indexOf("reports-metrics-heading");
    assert.ok(finIdx > 0 && tableIdx > finIdx && lowerIdx === -1);

    // Arrivals section preserved
    assert.ok(src.includes("reports.arrivalsTitle"));

    // All new EN & AM translation keys exist and are non-empty
    const newKeys = [
      "reports.presetToday",
      "reports.presetYesterday",
      "reports.presetThisWeek",
      "reports.presetThisMonth",
      "reports.presetLast7",
      "reports.financialSummaryHeading",
      "reports.totalPaymentsReceived",
      "reports.roomCharges",
      "reports.serviceCharges",
      "reports.otherCharges",
      "reports.totalCharges",
      "reports.chargesBreakdownNote",
      "reports.paymentsCountNote",
      "reports.stayTableTitle",
      "reports.stayTableSubtitle",
      "reports.stayTableEmpty",
      "reports.stayTableEmptyBody",
      "reports.stayColRoom",
      "reports.stayColGuest",
      "reports.stayColArrival",
      "reports.stayColDeparture",
      "reports.stayColCheckedIn",
      "reports.stayColCheckedOut",
      "reports.stayColRoomCharge",
      "reports.stayColServiceCharge",
      "reports.stayColOtherCharge",
      "reports.stayColTotalCharges",
      "reports.stayColPaymentsReceived",
      "reports.stayColOutstanding",
      "reports.notCheckedIn",
      "reports.notCheckedOut",
      "reports.scheduledPrefix",
      "reports.sortLabel",
      "reports.sortCheckedInDesc",
      "reports.sortTotalChargesDesc",
      "reports.sortOutstandingDesc",
      "reports.sortRoomAsc",
      "reports.pageOf",
      "reports.operationalKpisHeading",
    ];
    for (const k of newKeys) {
      assert.equal(typeof HOTEL_UI_TRANSLATIONS.en[k], "string", `Missing EN key: ${k}`);
      assert.ok(HOTEL_UI_TRANSLATIONS.en[k].trim().length > 0, `Empty EN key: ${k}`);
      assert.equal(typeof HOTEL_UI_TRANSLATIONS.am[k], "string", `Missing AM key: ${k}`);
      assert.ok(HOTEL_UI_TRANSLATIONS.am[k].trim().length > 0, `Empty AM key: ${k}`);
    }
  });

  test("WP-ROOM-REPORT-PRESET-NAVBAR-1: presets render in main Room Report navbar and are disabled inside EthiopianDateRangePicker", () => {
    const panelPath = new URL("../app/components/hotel/RoomReportsPanel.jsx", import.meta.url);
    const pickerPath = new URL("../app/components/EthiopianDateRangePicker.jsx", import.meta.url);
    const panelSrc = fs.readFileSync(panelPath, "utf8");
    const pickerSrc = fs.readFileSync(pickerPath, "utf8");

    // Main navbar hosts the 5 presets with Manager Report pill styling and active state
    assert.ok(panelSrc.includes('<nav\n          aria-label={t("reports.reportDates")}') || panelSrc.includes('<nav\r\n          aria-label={t("reports.reportDates")}'));
    assert.ok(panelSrc.includes("presets.map((preset) =>"));
    assert.ok(panelSrc.includes("NAV_PILL_ACTIVE"));
    assert.ok(panelSrc.includes("NAV_PILL_INACTIVE"));
    assert.ok(panelSrc.includes("h-10 items-center rounded-full px-3.5 text-[11px] font-bold uppercase tracking-wide"));
    assert.ok(panelSrc.includes("aria-pressed={isActive}"));
    assert.ok(panelSrc.includes("applyWindow(preset.from, preset.to)"));

    // Duplicate standalone Today button next to picker removed
    assert.ok(!panelSrc.includes('t("reports.today")'));

    // RoomReportsPanel disables internal calendar popup presets
    assert.ok(panelSrc.includes("showPresets={false}"));

    // EthiopianDateRangePicker defaults showPresets = true (preserving Manager Reports) and gates popup presets
    assert.ok(pickerSrc.includes("showPresets = true"));
    assert.ok(pickerSrc.includes("{showPresets && ("));
  });
});
