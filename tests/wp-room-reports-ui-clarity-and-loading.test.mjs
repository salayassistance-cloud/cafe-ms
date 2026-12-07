import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HOTEL_UI_TRANSLATIONS } from '../lib/hotel/uiTranslations.js';

const ROOT = process.cwd();
const panelSrc = fs.readFileSync(path.join(ROOT, 'app/components/hotel/RoomReportsPanel.jsx'), 'utf8');
const inventorySrc = fs.readFileSync(path.join(ROOT, 'app/components/hotel/RoomInventoryReport.jsx'), 'utf8');

test('WP-ROOM-REPORTS: date preset change immediately clears stale report data, sets loading, and guards against stale responses', () => {
  const applyStart = panelSrc.indexOf('function applyWindow(nextFrom, nextTo)');
  const applyEnd = panelSrc.indexOf('const presets = getHotelReportDatePresets()', applyStart);
  assert.ok(applyStart > 0 && applyEnd > applyStart);
  const applySlice = panelSrc.slice(applyStart, applyEnd);

  assert.ok(applySlice.includes('abortRef.current?.abort()'));
  assert.ok(applySlice.includes('loadIdRef.current += 1'));
  assert.ok(applySlice.includes('setLoading(true)'));
  assert.ok(applySlice.includes('setReport(null)'));
  assert.ok(applySlice.includes('setActivity(EMPTY_ACTIVITY)'));
  assert.ok(applySlice.includes('setLoadedAt(null)'));
  assert.ok(applySlice.includes('setDataNotice(null)'));

  // Inline loading indicator and stale-response guard + error retry path
  assert.ok(panelSrc.includes('if (loadIdRef.current !== requestId || signal.aborted) return;'));
  assert.ok(panelSrc.includes('summaryResult.reason?.name !== "AbortError"'));
  assert.ok(panelSrc.includes('onClick={load}'));
  assert.ok(panelSrc.includes('t("common.refreshing")'));
});

test('WP-ROOM-REPORTS: removes Operational & Revenue KPIs section and requested explanatory subtitles', () => {
  assert.equal(panelSrc.includes('reports-metrics-heading'), false);
  assert.equal(panelSrc.includes('t("reports.operationalKpisHeading")'), false);
  assert.equal(panelSrc.includes('t("reports.stayTableSubtitle")'), false);
  assert.equal(panelSrc.includes('t("reports.arrivalsSubtitle")'), false);
  assert.equal(panelSrc.includes('t("reports.checkInsSubtitle")'), false);
});

test('WP-ROOM-REPORTS: EN and AM translations use concise headings and preserve core report sections', () => {
  assert.equal(HOTEL_UI_TRANSLATIONS.en['reports.stayTableTitle'], 'Activity & Payment');
  assert.equal(HOTEL_UI_TRANSLATIONS.en['reports.arrivalsTitle'], 'Arrivals');
  assert.equal(HOTEL_UI_TRANSLATIONS.en['reports.checkInsTitle'], 'Check-ins');
  assert.equal(HOTEL_UI_TRANSLATIONS.en['inventory.title'], 'Room Details');

  assert.ok(HOTEL_UI_TRANSLATIONS.am['reports.stayTableTitle'].length > 0);
  assert.ok(HOTEL_UI_TRANSLATIONS.am['reports.arrivalsTitle'].length > 0);
  assert.ok(HOTEL_UI_TRANSLATIONS.am['reports.checkInsTitle'].length > 0);
  assert.ok(HOTEL_UI_TRANSLATIONS.am['inventory.title'].length > 0);

  // Core report data sections remain intact
  assert.ok(panelSrc.includes('t("reports.stayTableTitle")'));
  assert.ok(panelSrc.includes('t("reports.arrivalsTitle")'));
  assert.ok(panelSrc.includes('t("reports.checkInsTitle")'));
  assert.ok(panelSrc.includes('<DailyTable'));
  assert.ok(panelSrc.includes('<RoomInventoryReport'));
  assert.ok(inventorySrc.includes('t("inventory.title")'));
});
