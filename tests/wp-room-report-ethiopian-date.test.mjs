import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import {
  formatEthiopianDisplayDate,
  formatEthiopianDisplayDateTime,
} from "../lib/hotel/reportDateDisplay.js";
import { getHotelReportDatePresets } from "../lib/hotel/reportPresets.js";
import { renderHotelReportsSummaryCsv } from "../lib/hotel/services/reportsCsv.js";
import { renderHotelReportsSummaryPdf } from "../lib/hotel/services/reportsPdf.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

function decodePdfHex(hex) {
  let text = "";
  for (let index = 0; index < hex.length; index += 2) {
    text += String.fromCharCode(parseInt(hex.slice(index, index + 2), 16));
  }
  return text;
}

function unescapePdfLiteral(text) {
  const escapes = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
  return text.replace(/\\([nrtbf()\\])/g, (_, character) => escapes[character]);
}

function extractPdfText(buffer) {
  const source = buffer.toString("latin1");
  const blocks = [...source.matchAll(/BT([\s\S]*?)ET/g)];
  const lines = [];
  for (const block of blocks) {
    const tokens = [...block[1].matchAll(/<([0-9a-fA-F]+)>|\(((?:\\.|[^\\()])*)\)/g)];
    let line = "";
    for (const token of tokens) {
      line += token[1] !== undefined ? decodePdfHex(token[1]) : unescapePdfLiteral(token[2]);
    }
    if (line.trim()) lines.push(line);
  }
  return lines.join(" ");
}

describe("WP-ROOM-REPORT-ETHIOPIAN-DATE-CONSISTENCY-1", () => {
  test("1 & 6. RoomReportsPanel removes Scheduled prefix and uses consistent Ethiopian date/time formatters on desktop & mobile", () => {
    const panelSrc = fs.readFileSync(
      new URL("../app/components/hotel/RoomReportsPanel.jsx", import.meta.url),
      "utf8"
    );
    const uiSrc = fs.readFileSync(
      new URL("../app/components/hotel/ui.jsx", import.meta.url),
      "utf8"
    );

    // 1. No Scheduled prefix in RoomReportsPanel
    assert.ok(!panelSrc.includes("reports.scheduledPrefix"));

    // 4 & 6. StayLocalDate does not slice UTC ISO string and delegates to formatEthiopianLocalDate
    assert.ok(!panelSrc.includes("iso.slice(0, 10)"));
    assert.ok(panelSrc.includes("formatEthiopianLocalDate(iso, lang)"));

    // 2, 3, 6. Desktop and mobile both use formatDateTime(..., lang) for checkedInAt & checkedOutAt
    const checkedInMatches = panelSrc.match(/formatDateTime\(row\.checkedInAt,\s*lang\)/g) || [];
    const checkedOutMatches = panelSrc.match(/formatDateTime\(row\.checkedOutAt,\s*lang\)/g) || [];
    assert.equal(checkedInMatches.length, 2);
    assert.equal(checkedOutMatches.length, 2);
    assert.ok(panelSrc.includes("formatDateTime(loadedAt, lang)"));

    // Root cause fixed in ui.jsx: formatDateTime delegates to Ethiopian Calendar formatter, not en-GB Gregorian
    assert.ok(uiSrc.includes("formatEthiopianDisplayDateTime"));
    assert.ok(!uiSrc.includes('Intl.DateTimeFormat("en-GB"'));
  });

  test("2, 3, 4, 5, 8, 9, 10, 12. Ethiopian date & datetime formatting handles Addis boundaries, Pagume/Meskerem transitions, nulls, and EN/AM", () => {
    // Date-only values must not shift due to UTC parsing
    assert.equal(formatEthiopianDisplayDate("2026-12-05", "en"), "Hidar 26, 2019 E.C.");
    assert.equal(formatEthiopianDisplayDate("2026-12-05", "am"), "ኅዳር 26, 2019 ዓ.ም.");

    // Ethiopian year transition: 2026-09-10 is Pagume 5, 2018 E.C.; 2026-09-11 is Meskerem 1, 2019 E.C.
    assert.equal(formatEthiopianDisplayDate("2026-09-10", "en"), "Pagume 5, 2018 E.C.");
    assert.equal(formatEthiopianDisplayDate("2026-09-11", "en"), "Meskerem 1, 2019 E.C.");

    // UTC midnight vs Addis Ababa midnight: 2026-09-10T21:00:00.000Z is 2026-09-11 00:00 in Addis
    assert.equal(formatEthiopianDisplayDate("2026-09-10T21:00:00.000Z", "en"), "Meskerem 1, 2019 E.C.");
    assert.equal(formatEthiopianDisplayDate("2026-12-05T21:00:00.000Z", "en"), "Hidar 27, 2019 E.C.");

    // Checked In / Checked Out timestamps format in Ethiopian Calendar + Ethiopian Clock (EN & AM)
    const checkInIso = "2026-12-05T21:30:00.000Z"; // 2026-12-06 00:30 Addis = Hidar 27, 2019 E.C. 6:30 PM (night)
    const enCheckIn = formatEthiopianDisplayDateTime(checkInIso, "en");
    const amCheckIn = formatEthiopianDisplayDateTime(checkInIso, "am");
    assert.match(enCheckIn, /^Hidar 27, 2019 E\.C\. /);
    assert.match(amCheckIn, /^ኅዳር 27, 2019 ዓ\.ም\. /);
    assert.ok(!enCheckIn.includes("Dec"));

    // Ethiopian month transition: Hidar 30 -> Tahsas 1 (2026-12-09 -> 2026-12-10)
    assert.equal(formatEthiopianDisplayDate("2026-12-09", "en"), "Hidar 30, 2019 E.C.");
    assert.equal(formatEthiopianDisplayDate("2026-12-10", "en"), "Tahsas 1, 2019 E.C.");

    // Null, empty, or invalid dates remain null (never invented)
    assert.equal(formatEthiopianDisplayDate(null, "en"), null);
    assert.equal(formatEthiopianDisplayDate(undefined, "en"), null);
    assert.equal(formatEthiopianDisplayDate("", "en"), null);
    assert.equal(formatEthiopianDisplayDate("not-a-date", "en"), null);
    assert.equal(formatEthiopianDisplayDateTime(null, "en"), null);
    assert.equal(formatEthiopianDisplayDateTime("", "am"), null);
  });

  test("7. CSV and PDF human-readable daily date columns render Ethiopian Calendar dates", async () => {
    const summary = {
      range: { from: "2026-09-10", to: "2026-09-11", dayCount: 2, maxDays: 92 },
      totals: {
        occupiedRoomNights: 2,
        availableRoomNights: 4,
        occupancyRatePct: 50,
        paymentsRecordedMinor: 100000,
        paymentsRecordedCount: 1,
        paymentsVoidedMinor: 0,
        paymentsVoidedCount: 0,
        postedRoomChargesMinor: 100000,
        postedServiceChargesMinor: 0,
        postedOtherChargesMinor: 0,
        postedRoomServicesMinor: 0,
        totalPostedChargesMinor: 100000,
        checkedOutOutstandingMinor: 0,
        inHouseOutstandingMinor: 0,
        outstandingMinor: 0,
        adrMinor: 50000,
        revparMinor: 25000,
        scheduledArrivals: 1,
        noShowArrivals: 0,
        checkIns: 1,
        departuresDue: 0,
        checkOuts: 0,
      },
      days: [
        {
          date: "2026-09-10",
          occupiedRoomNights: 1,
          availableRoomNights: 2,
          occupancyRatePct: 50,
          paymentsRecordedMinor: 100000,
          paymentsVoidedMinor: 0,
          postedRoomChargesMinor: 100000,
          postedRoomServicesMinor: 0,
          scheduledArrivals: 1,
          noShowArrivals: 0,
          checkIns: 1,
          departuresDue: 0,
          checkOuts: 0,
        },
        {
          date: "2026-09-11",
          occupiedRoomNights: 1,
          availableRoomNights: 2,
          occupancyRatePct: 50,
          paymentsRecordedMinor: 0,
          paymentsVoidedMinor: 0,
          postedRoomChargesMinor: 0,
          postedRoomServicesMinor: 0,
          scheduledArrivals: 0,
          noShowArrivals: 0,
          checkIns: 0,
          departuresDue: 0,
          checkOuts: 0,
        },
      ],
      inventory: {
        roomsTotal: 2,
        roomsActive: 2,
        roomsInactive: 0,
        roomsByOperationalStatus: { AVAILABLE: 1, OCCUPIED: 1 },
        roomTypesTotal: 1,
        roomTypesActive: 1,
      },
      methodBreakdown: { CASH: 100000 },
      denominatorCoverage: { fullyCovered: true, uncoveredDates: [] },
    };

    const csv = renderHotelReportsSummaryCsv(summary);
    assert.ok(csv.includes("Pagume 5, 2018 E.C."));
    assert.ok(csv.includes("Meskerem 1, 2019 E.C."));

    const pdfBuf = await renderHotelReportsSummaryPdf(summary, {
      compress: false,
      generatedAt: new Date("2026-09-11T10:00:00.000Z"),
    });
    const pdfText = extractPdfText(pdfBuf).replace(/\s+/g, " ");
    assert.ok(pdfText.includes("Pagume 5, 2018"));
    assert.ok(pdfText.includes("Meskerem 1, 2019"));
  });

  test("11 & 12. Existing date presets and EN/AM report translations remain intact", () => {
    const presets = getHotelReportDatePresets(new Date("2026-12-05T21:30:00.000Z"));
    assert.equal(presets.find((p) => p.key === "TODAY")?.from, "2026-12-06");
    assert.equal(presets.find((p) => p.key === "YESTERDAY")?.from, "2026-12-05");
    assert.ok(HOTEL_UI_TRANSLATIONS.en["reports.stayColCheckedIn"]);
    assert.ok(HOTEL_UI_TRANSLATIONS.am["reports.stayColCheckedIn"]);
    assert.ok(HOTEL_UI_TRANSLATIONS.en["reports.stayColCheckedOut"]);
    assert.ok(HOTEL_UI_TRANSLATIONS.am["reports.stayColCheckedOut"]);
  });
});
