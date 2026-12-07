"use client";

// Manager Room Reports — read-only data sections.
//
// API sources:
// - GET /api/hotel/reports/summary   -> the backend aggregate for the selected
//   Addis-Ababa civil-date window: occupancy room-nights and rate, payments
//   (recorded date), voids (void date), posted charges (checkout date),
//   outstanding, ADR, RevPAR, arrivals/check-ins/departures/check-outs, and a
//   live Room/RoomType inventory snapshot. Report copy is business-facing; the
//   backend metric definitions are not rendered in the UI.
// - GET /api/hotel/stays             -> live in-house count and check-in details
// - GET /api/hotel/reservations      -> confirmed arrival details
// - GET /api/hotel/reports/summary/export -> the same aggregation rendered as
//   RFC-4180 CSV (server-side; the browser only opens the download URL)
// - GET /api/hotel/reports/summary/export/pdf -> the same aggregation rendered
//   as an A4 PDF through the Hotel session transport
//
// "Payments collected" is net recorded money, labelled with the recorded-date
// basis. It is never presented as accounting revenue. Occupancy rates stay
// null (shown as —) wherever the room status history cannot establish the
// denominator — never a guessed zero.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  IconBedFilled,
  IconCalendarEvent,
  IconDoorEnter,
  IconFileDownload,
  IconFileTypePdf,
  IconRefresh,
  IconUsers,
} from "@tabler/icons-react";
import EthiopianDateRangePicker from "@/app/components/EthiopianDateRangePicker";
import { filterActiveDailyRows } from "@/lib/hotel/reportDailyFilter";
import {
  detectActiveReportPreset,
  getHotelReportDatePresets,
} from "@/lib/hotel/reportPresets";
import { hotelDownload, hotelUrl, humanHotelError } from "./hotelApi";
import { useHotelI18n } from "./HotelI18n";
import RoomInventoryReport from "./RoomInventoryReport";
import {
  Banner,
  BTN_SECONDARY,
  Card,
  EmptyState,
  SectionHeader,
  SkeletonRows,
  Spinner,
  StatusBadge,
  formatDateTime,
  formatEthiopianLocalDate,
  humanizeStatus,
  statusTone,
} from "./ui";

// Mirrors HOTEL_ROOM_OPERATIONAL_STATUSES. OCCUPIED and RESERVED are owned by
// the reservation/check-in flow; they are still valid current status filters.
const ROOM_STATUSES = [
  "AVAILABLE",
  "OCCUPIED",
  "RESERVED",
  "CLEANING",
  "MAINTENANCE",
  "OUT_OF_SERVICE",
];

const DAILY_COLUMN_KEYS = [
  "daily.colDate",
  "daily.colOccupied",
  "daily.colAvailable",
  "daily.colOccupancy",
  "daily.colPayments",
  "daily.colVoids",
  "daily.colCharges",
  "daily.colServices",
  "daily.colArrivals",
  "daily.colNoShows",
  "daily.colCheckIns",
  "daily.colDepartures",
  "daily.colCheckOuts",
];

const BAR_TONES = {
  green: "bg-[#16A34A] dark:bg-[#4ADE80]",
  blue: "bg-[#2563EB] dark:bg-[#60A5FA]",
  amber: "bg-[#D97706] dark:bg-[#FBBF24]",
  red: "bg-[#DC2626] dark:bg-[#F87171]",
  purple: "bg-[#7C3AED] dark:bg-[#A78BFA]",
  slate: "bg-[#64748B] dark:bg-[#94A3B8]",
};

const COUNT_FORMAT = new Intl.NumberFormat("en-US");

const EMPTY_ACTIVITY = {
  arrivals: null,
  checkIns: null,
};

function formatCount(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  return COUNT_FORMAT.format(Number(value));
}

// Payments live in integer minor units (santim); display uses exact ETB 2dp.
function formatMoney(minor) {
  if (minor === null || minor === undefined || Number.isNaN(Number(minor))) {
    return "—";
  }
  return (Number(minor) / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

// Null rates render as —, never as a fabricated 0%.
function formatPct(pct) {
  if (pct === null || pct === undefined || Number.isNaN(Number(pct))) {
    return "—";
  }
  return `${COUNT_FORMAT.format(Number(pct))}%`;
}

function guestNameOf(record, t) {
  return (
    record?.guest?.fullName ||
    record?.guestSnapshot?.fullName ||
    t("common.guestDetailsUnavailable")
  );
}

function reservationRoomOf(reservation, t) {
  return (
    reservation?.room?.roomNumber ||
    reservation?.roomSnapshot?.roomNumber ||
    t("common.unassigned")
  );
}

function stayRoomOf(stay) {
  return stay?.room?.roomNumber || stay?.roomSnapshot?.roomNumber || "—";
}

function statusLabel(status, t) {
  if (!status) return "—";
  return t(`status.${status}`, undefined, humanizeStatus(status));
}

function LocalDateCell({ ymd }) {
  const { lang } = useHotelI18n();
  return (
    <span className="block">{formatEthiopianLocalDate(ymd, lang) || "—"}</span>
  );
}

const STAY_TABLE_PAGE_SIZE = 10;

const NAV_PILL_ACTIVE =
  "bg-[#FFD600] dark:bg-[#FF5500] text-[#1E293B] dark:text-white border border-[#E2E8F0]/60 dark:border-[#2A2B36] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.05),0_8px_10px_-6px_rgba(0,0,0,0.01)] dark:shadow-[0_12px_30px_rgba(0,0,0,0.45)]";
const NAV_PILL_INACTIVE =
  "bg-white dark:bg-[#1C1D24] text-[#1E293B] dark:text-white border border-[#E2E8F0]/60 dark:border-[#2A2B36] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.05),0_8px_10px_-6px_rgba(0,0,0,0.01)] dark:shadow-[0_12px_30px_rgba(0,0,0,0.45)] hover:bg-[#F8FAFC] dark:hover:bg-[#252631]";

const PRESET_LABEL_KEYS = Object.freeze({
  TODAY: "reports.presetToday",
  YESTERDAY: "reports.presetYesterday",
  THIS_WEEK: "reports.presetThisWeek",
  THIS_MONTH: "reports.presetThisMonth",
  LAST_7_DAYS: "reports.presetLast7",
});

function StayLocalDate({ iso }) {
  const { lang } = useHotelI18n();
  if (!iso) return <span>—</span>;
  const formatted = formatEthiopianLocalDate(iso, lang);
  return <span>{formatted || "—"}</span>;
}

export default function RoomReportsPanel({ request, today, onExportReady }) {
  const { t, lang } = useHotelI18n();
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [staySort, setStaySort] = useState("CHECKED_IN_DESC");
  const [stayPage, setStayPage] = useState(1);
  const [report, setReport] = useState(null);
  const [summary, setSummary] = useState({
    totalRooms: null,
    activeRooms: null,
    inactiveRooms: null,
    statuses: null,
  });
  const [inHouse, setInHouse] = useState(null);
  const [activity, setActivity] = useState(EMPTY_ACTIVITY);
  const [loading, setLoading] = useState(true);
  const [dataNotice, setDataNotice] = useState(null);
  const [loadedAt, setLoadedAt] = useState(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState(null);

  const summaryFailed = report === null && loadedAt !== null;
  const loadIdRef = useRef(0);
  const abortRef = useRef(null);
  const rangeInvalid = Boolean(from && to && from > to);

  const load = useCallback(async () => {
    if (!from || !to || from > to) {
      setLoading(false);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++loadIdRef.current;

    setLoading(true);
    setDataNotice(null);

    const signal = controller.signal;
    const [summaryResult, inHouseResult, arrivalsResult, checkInsResult] =
      await Promise.allSettled([
        request(hotelUrl("/api/hotel/reports/summary", { from, to }), { signal }),
        request(
          hotelUrl("/api/hotel/stays", { status: "IN_HOUSE", limit: 1, offset: 0 }),
          { signal }
        ),
        request(
          hotelUrl("/api/hotel/reservations", {
            status: "CONFIRMED",
            arrivalFrom: from,
            arrivalTo: to,
            limit: 8,
            offset: 0,
          }),
          { signal }
        ),
        request(
          hotelUrl("/api/hotel/stays", {
            checkedInFrom: from,
            checkedInTo: to,
            limit: 8,
            offset: 0,
          }),
          { signal }
        ),
      ]);

    if (loadIdRef.current !== requestId || signal.aborted) return;

    const totalOf = (result) =>
      result.status === "fulfilled" && typeof result.value?.total === "number"
        ? result.value.total
        : null;
    const itemsOf = (result) =>
      result.status === "fulfilled" && Array.isArray(result.value?.items)
        ? result.value.items
        : [];

    if (summaryResult.status === "fulfilled") {
      const data = summaryResult.value ?? {};
      setReport(data);
      const inventory = data.inventory ?? {};
      setSummary({
        totalRooms: inventory.roomsTotal ?? null,
        activeRooms: inventory.roomsActive ?? null,
        inactiveRooms: inventory.roomsInactive ?? null,
        statuses: ROOM_STATUSES.map((status) => ({
          status,
          total: inventory.roomsByOperationalStatus?.[status] ?? null,
        })),
      });
    } else {
      setReport(null);
      setSummary({ totalRooms: null, activeRooms: null, inactiveRooms: null, statuses: null });
    }

    setInHouse(totalOf(inHouseResult));
    setActivity({
      arrivals: {
        total: totalOf(arrivalsResult),
        items: itemsOf(arrivalsResult),
      },
      checkIns: {
        total: totalOf(checkInsResult),
        items: itemsOf(checkInsResult),
      },
    });

    if (
      summaryResult.status === "rejected" &&
      summaryResult.reason?.name !== "AbortError" &&
      summaryResult.reason?.status !== 401
    ) {
      setDataNotice({
        tone: "error",
        message: t("reports.loadError", {
          detail: humanHotelError(summaryResult.reason, t("common.connectionRetry")),
        }),
      });
    } else {
      const failures = [inHouseResult, arrivalsResult, checkInsResult].filter(
        (result) =>
          result.status === "rejected" &&
          result.reason?.name !== "AbortError" &&
          result.reason?.status !== 401
      );
      if (failures.length > 0) {
        setDataNotice({
          tone: "warning",
          message: t("reports.partialError", { count: failures.length }),
        });
      }
    }

    setLoadedAt(new Date().toISOString());
    setLoading(false);
  }, [from, request, to, t]);

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      load();
    }, 0);
    return () => {
      clearTimeout(timeoutId);
      loadIdRef.current += 1;
      abortRef.current?.abort();
    };
  }, [load]);

  function applyWindow(nextFrom, nextTo) {
    const start = nextFrom || today;
    const end = nextTo || start;
    if (start === from && end === to) return;
    abortRef.current?.abort();
    loadIdRef.current += 1;
    setLoading(true);
    setDataNotice(null);
    setReport(null);
    setActivity(EMPTY_ACTIVITY);
    setLoadedAt(null);
    setFrom(start);
    setTo(end);
    setStayPage(1);
    setPdfError(null);
  }

  const presets = getHotelReportDatePresets();
  const activePreset = detectActiveReportPreset(from, to);

  const downloadCsv = useCallback(() => {
    if (!from || !to || from > to) return;
    const link = document.createElement("a");
    link.href = `/api/hotel/reports/summary/export?from=${encodeURIComponent(
      from
    )}&to=${encodeURIComponent(to)}`;
    link.download = `hotel-report-${from}-to-${to}.csv`;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [from, to]);

  const downloadPdf = useCallback(async () => {
    if (pdfBusy || !from || !to || from > to) return;
    setPdfBusy(true);
    setPdfError(null);
    try {
      const { blob } = await hotelDownload(
        hotelUrl("/api/hotel/reports/summary/export/pdf", { from, to })
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `hotel-report-${from}-to-${to}.pdf`;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (error?.name === "AbortError") return;
      setPdfError(humanHotelError(error, t("reports.pdfError")));
    } finally {
      setPdfBusy(false);
    }
  }, [pdfBusy, from, to, t]);

  const resetDisabled = from === today && to === today;
  const exportHref = `/api/hotel/reports/summary/export?from=${encodeURIComponent(
    from
  )}&to=${encodeURIComponent(to)}`;
  const showsReport = report !== null;
  const totals = showsReport ? report.totals ?? {} : {};
  const days = showsReport && Array.isArray(report.days) ? report.days : [];
  const stayRowsRaw = showsReport && Array.isArray(report.stayRows) ? report.stayRows : [];
  const totalPostedChargesMinor =
    totals.totalPostedChargesMinor ??
    (totals.postedRoomChargesMinor !== undefined && totals.postedRoomServicesMinor !== undefined
      ? Number(totals.postedRoomChargesMinor) +
        Number(totals.postedServiceChargesMinor ?? totals.postedRoomServicesMinor) +
        Number(totals.postedOtherChargesMinor ?? 0)
      : null);

  const sortedStayRows = [...stayRowsRaw].sort((a, b) => {
    if (staySort === "ROOM_ASC") {
      return String(a.roomNumber || "").localeCompare(String(b.roomNumber || ""), undefined, { numeric: true });
    }
    if (staySort === "TOTAL_CHARGES_DESC") {
      return (b.totalChargesMinor ?? -1) - (a.totalChargesMinor ?? -1);
    }
    if (staySort === "OUTSTANDING_DESC") {
      return (b.outstandingMinor ?? -1) - (a.outstandingMinor ?? -1);
    }
    const ta = a.checkedInAt ? new Date(a.checkedInAt).getTime() : 0;
    const tb = b.checkedInAt ? new Date(b.checkedInAt).getTime() : 0;
    return tb - ta;
  });
  const stayTotalPages = Math.max(1, Math.ceil(sortedStayRows.length / STAY_TABLE_PAGE_SIZE));
  const safeStayPage = Math.min(stayPage, stayTotalPages);
  const pagedStayRows = sortedStayRows.slice(
    (safeStayPage - 1) * STAY_TABLE_PAGE_SIZE,
    safeStayPage * STAY_TABLE_PAGE_SIZE
  );

  const coverage = showsReport ? report.denominatorCoverage ?? null : null;
  const inventory = showsReport ? report.inventory ?? {} : {};

  const uncoveredCount = coverage?.uncoveredDates?.length ?? 0;
  const coverageMessage =
    coverage && !coverage.fullyCovered
      ? t("reports.coverageGap", {
          count: formatCount(uncoveredCount),
          starting: uncoveredCount
            ? t("reports.coverageStarting", {
                date: formatEthiopianLocalDate(coverage.uncoveredDates[0], lang),
              })
            : t("reports.coverageEnd"),
        })
      : null;

  useEffect(() => {
    if (typeof onExportReady === "function") {
      onExportReady({
        exportCsv: downloadCsv,
        exportPdf: downloadPdf,
        ready: showsReport && !rangeInvalid && !loading,
      });
    }
  }, [onExportReady, downloadCsv, downloadPdf, showsReport, rangeInvalid, loading]);

  return (
    <div className="space-y-4">
      {dataNotice ? (
        <Banner
          tone={dataNotice.tone}
          onDismiss={() => setDataNotice(null)}
          className="mb-0"
        >
          {dataNotice.message}{" "}
          <button
            type="button"
            className="ml-1 underline underline-offset-2 hover:no-underline"
            onClick={load}
          >
            {t("common.tryAgain")}
          </button>
        </Banner>
      ) : null}

      <section aria-labelledby="reports-range-heading">
        <h2 id="reports-range-heading" className="sr-only">
          {t("reports.reportDates")}
        </h2>
        <nav
          aria-label={t("reports.reportDates")}
          className="rounded-2xl bg-white dark:bg-[#1C1D24] px-4 py-3 border border-[#E2E8F0]/60 dark:border-[#2A2B36] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.05),0_8px_10px_-6px_rgba(0,0,0,0.01)] dark:shadow-[0_12px_30px_rgba(0,0,0,0.45)] transition-all duration-150 ease-out sm:px-6"
        >
          <div className="flex flex-wrap items-center gap-3">
            {/* Quick range presets in main navbar (matching Manager Reports) */}
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("reports.reportDates")}>
              {presets.map((preset) => {
                const isActive = activePreset === preset.key;
                return (
                  <button
                    key={preset.key}
                    type="button"
                    onClick={() => applyWindow(preset.from, preset.to)}
                    aria-pressed={isActive}
                    className={`flex h-10 items-center rounded-full px-3.5 text-[11px] font-bold uppercase tracking-wide transition-colors duration-150 ease-out motion-reduce:transition-none ${
                      isActive ? NAV_PILL_ACTIVE : NAV_PILL_INACTIVE
                    }`}
                  >
                    {t(PRESET_LABEL_KEYS[preset.key])}
                  </button>
                );
              })}
            </div>

            {/* Divider */}
            <div className="hidden h-6 w-px bg-[#E2E8F0] dark:bg-[#2A2B36] sm:block" />

            {/* Custom Ethiopian Calendar range picker (presets disabled inside popup) */}
            <div className="flex flex-wrap items-center gap-2">
              <EthiopianDateRangePicker
                from={from}
                to={to}
                onChange={applyWindow}
                showPresets={false}
              />
              <button
                type="button"
                className={BTN_SECONDARY}
                onClick={load}
                disabled={loading || rangeInvalid}
              >
                <IconRefresh
                  className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                {t("common.refresh")}
              </button>
            </div>
          </div>
          {rangeInvalid ? (
            <Banner tone="error" className="mt-3">
              {t("reports.rangeInvalid")}
            </Banner>
          ) : null}
          {pdfError ? (
            <Banner
              tone="error"
              className="mt-3"
              onDismiss={() => setPdfError(null)}
            >
              {pdfError}{" "}
              <button
                type="button"
                className="ml-1 underline underline-offset-2 hover:no-underline"
                onClick={downloadPdf}
              >
                {t("common.tryAgain")}
              </button>
            </Banner>
          ) : null}
        </nav>
      </section>

      {/* 1. Manager-Focused Top Financial Summary */}
      <section aria-labelledby="reports-financial-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            id="reports-financial-heading"
            className="text-[11px] font-extrabold uppercase tracking-widest text-[#64748B] dark:text-[#94A3B8]"
          >
            {t("reports.financialSummaryHeading")}
          </h2>
          {loading ? (
            <span
              role="status"
              aria-live="polite"
              className="flex items-center gap-1.5 text-[10px] font-bold text-[#64748B] dark:text-[#94A3B8]"
            >
              <Spinner className="h-3 w-3" />
              {t("common.refreshing")}
            </span>
          ) : null}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <ReportCard
            label={t("reports.paymentsCollected")}
            value={formatMoney(totals.paymentsRecordedMinor)}
            sublabel={
              totals.paymentsRecordedCount !== undefined
                ? t("reports.paymentsCountNote", { count: formatCount(totals.paymentsRecordedCount) })
                : null
            }
            busy={loading && !showsReport}
          />
          <ReportCard
            label={t("reports.postedCharges")}
            value={formatMoney(totals.postedRoomChargesMinor)}
            busy={loading && !showsReport}
          />
          <ReportCard
            label={t("reports.serviceCharges")}
            value={formatMoney(totals.postedServiceChargesMinor ?? totals.postedRoomServicesMinor)}
            busy={loading && !showsReport}
          />
          <ReportCard
            label={t("reports.otherCharges")}
            value={formatMoney(totals.postedOtherChargesMinor ?? (showsReport ? 0 : null))}
            busy={loading && !showsReport}
          />
          <ReportCard
            label={t("reports.totalCharges")}
            value={formatMoney(totalPostedChargesMinor)}
            sublabel={t("reports.chargesBreakdownNote")}
            busy={loading && !showsReport}
          />
        </div>
      </section>

      {/* 2. Activity & Payment Table */}
      <Card className="p-4 sm:p-5">
        <SectionHeader
          title={t("reports.stayTableTitle")}
          action={
            <label className="flex items-center gap-2 text-xs">
              <span className="font-bold text-[#64748B] dark:text-[#94A3B8]">{t("reports.sortLabel")}</span>
              <select
                value={staySort}
                onChange={(e) => {
                  setStaySort(e.target.value);
                  setStayPage(1);
                }}
                aria-label={t("reports.sortLabel")}
                className="h-8 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] px-2.5 text-xs font-semibold text-[#1E293B] dark:border-[#2A2B36] dark:bg-[#252631] dark:text-white"
              >
                <option value="CHECKED_IN_DESC">{t("reports.sortCheckedInDesc")}</option>
                <option value="TOTAL_CHARGES_DESC">{t("reports.sortTotalChargesDesc")}</option>
                <option value="OUTSTANDING_DESC">{t("reports.sortOutstandingDesc")}</option>
                <option value="ROOM_ASC">{t("reports.sortRoomAsc")}</option>
              </select>
            </label>
          }
        />

        {summaryFailed && !loading ? (
          <EmptyState
            title={t("reports.summaryUnavailable")}
            description={t("reports.summaryUnavailableBody")}
            action={
              <button type="button" className={BTN_SECONDARY} onClick={load}>
                {t("common.tryAgain")}
              </button>
            }
          />
        ) : (
          <>
            {/* Desktop Table */}
            <div className="mt-3 hidden md:block overflow-x-auto">
              <table
                className="w-full min-w-[68rem] text-left text-xs"
                aria-label={t("reports.stayTableTitle")}
                aria-busy={loading}
              >
                <caption className="sr-only">{t("reports.stayTableTitle")}</caption>
                <thead>
                  <tr className="text-[10px] font-extrabold uppercase tracking-wide text-[#64748B] dark:text-[#94A3B8]">
                    <th scope="col" className="px-3 pb-2">{t("reports.stayColRoom")}</th>
                    <th scope="col" className="px-3 pb-2">{t("reports.stayColGuest")}</th>
                    <th scope="col" className="px-3 pb-2">{t("reports.stayColArrival")}</th>
                    <th scope="col" className="px-3 pb-2">{t("reports.stayColDeparture")}</th>
                    <th scope="col" className="px-3 pb-2">{t("reports.stayColCheckedIn")}</th>
                    <th scope="col" className="px-3 pb-2">{t("reports.stayColCheckedOut")}</th>
                    <th scope="col" className="px-3 pb-2 text-right">{t("reports.stayColRoomCharge")}</th>
                    <th scope="col" className="px-3 pb-2 text-right">{t("reports.stayColServiceCharge")}</th>
                    <th scope="col" className="px-3 pb-2 text-right">{t("reports.stayColOtherCharge")}</th>
                    <th scope="col" className="px-3 pb-2 text-right">{t("reports.stayColTotalCharges")}</th>
                    <th scope="col" className="px-3 pb-2 text-right">{t("reports.stayColPaymentsReceived")}</th>
                    <th scope="col" className="px-3 pb-2 text-right">{t("reports.stayColOutstanding")}</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && pagedStayRows.length === 0 ? (
                    <SkeletonRows rows={3} cols={12} />
                  ) : pagedStayRows.length > 0 ? (
                    pagedStayRows.map((row) => (
                      <tr key={row.stayId} className="border-t border-[#E2E8F0] dark:border-[#2A2B36]">
                        <td className="px-3 py-2.5 font-extrabold text-[#1E293B] dark:text-white whitespace-nowrap">
                          {row.roomNumber || "—"}
                        </td>
                        <td className="px-3 py-2.5 font-semibold">
                          {row.guestName || t("common.guestDetailsUnavailable")}
                        </td>
                        <td className="px-3 py-2.5 font-medium whitespace-nowrap">
                          <StayLocalDate iso={row.arrivalDate} />
                        </td>
                        <td className="px-3 py-2.5 font-medium whitespace-nowrap">
                          <StayLocalDate iso={row.departureDate} />
                        </td>
                        <td className="px-3 py-2.5 font-medium whitespace-nowrap">
                          {row.checkedInAt ? formatDateTime(row.checkedInAt, lang) : t("reports.notCheckedIn")}
                        </td>
                        <td className="px-3 py-2.5 font-medium whitespace-nowrap">
                          {row.checkedOutAt ? formatDateTime(row.checkedOutAt, lang) : t("reports.notCheckedOut")}
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold tabular-nums">
                          {formatMoney(row.roomChargesMinor)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-medium tabular-nums">
                          {formatMoney(row.serviceChargesMinor)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-medium tabular-nums">
                          {formatMoney(row.otherChargesMinor)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-extrabold tabular-nums text-[#1E293B] dark:text-white">
                          {formatMoney(row.totalChargesMinor)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-[#16A34A] dark:text-[#4ADE80]">
                          {formatMoney(row.paymentsReceivedMinor)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-extrabold tabular-nums text-[#D97706] dark:text-[#FBBF24]">
                          {formatMoney(row.outstandingMinor)}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={12}>
                        <EmptyState
                          title={t("reports.stayTableEmpty")}
                          description={t("reports.stayTableEmptyBody")}
                        />
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="mt-3 space-y-3 md:hidden">
              {loading && pagedStayRows.length === 0 ? (
                <div className="py-6 text-center text-xs text-[#64748B]">{t("common.refreshing")}</div>
              ) : pagedStayRows.length > 0 ? (
                pagedStayRows.map((row) => (
                  <div
                    key={row.stayId}
                    className="rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] p-3 text-xs space-y-2 dark:border-[#2A2B36] dark:bg-[#252631]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-extrabold text-[#1E293B] dark:text-white">
                        {t("reports.stayColRoom")}: {row.roomNumber || "—"}
                      </span>
                      <span className="font-semibold text-[#475569] dark:text-[#CBD5E1]">
                        {row.guestName || t("common.guestDetailsUnavailable")}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                      <div>{t("reports.stayColArrival")}: <StayLocalDate iso={row.arrivalDate} /></div>
                      <div>{t("reports.stayColDeparture")}: <StayLocalDate iso={row.departureDate} /></div>
                      <div>{t("reports.stayColCheckedIn")}: {row.checkedInAt ? formatDateTime(row.checkedInAt, lang) : t("reports.notCheckedIn")}</div>
                      <div>{t("reports.stayColCheckedOut")}: {row.checkedOutAt ? formatDateTime(row.checkedOutAt, lang) : t("reports.notCheckedOut")}</div>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 border-t border-[#E2E8F0] pt-2 text-[11px] dark:border-[#2A2B36]">
                      <div>{t("reports.stayColRoomCharge")}: <strong className="tabular-nums">{formatMoney(row.roomChargesMinor)}</strong></div>
                      <div>{t("reports.stayColServiceCharge")}: <strong className="tabular-nums">{formatMoney(row.serviceChargesMinor)}</strong></div>
                      <div>{t("reports.stayColOtherCharge")}: <strong className="tabular-nums">{formatMoney(row.otherChargesMinor)}</strong></div>
                      <div>{t("reports.stayColTotalCharges")}: <strong className="tabular-nums">{formatMoney(row.totalChargesMinor)}</strong></div>
                      <div>{t("reports.stayColPaymentsReceived")}: <strong className="tabular-nums text-[#16A34A] dark:text-[#4ADE80]">{formatMoney(row.paymentsReceivedMinor)}</strong></div>
                      <div className="col-span-2">{t("reports.stayColOutstanding")}: <strong className="tabular-nums text-[#D97706] dark:text-[#FBBF24]">{formatMoney(row.outstandingMinor)}</strong></div>
                    </div>
                  </div>
                ))
              ) : (
                <EmptyState
                  title={t("reports.stayTableEmpty")}
                  description={t("reports.stayTableEmptyBody")}
                />
              )}
            </div>

            {sortedStayRows.length > STAY_TABLE_PAGE_SIZE ? (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#E2E8F0] pt-3 text-xs text-[#64748B] dark:border-[#2A2B36] dark:text-[#94A3B8]">
                <span>
                  {t("reports.pageOf", {
                    page: safeStayPage,
                    totalPages: stayTotalPages,
                    total: sortedStayRows.length,
                  })}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className={BTN_SECONDARY}
                    disabled={safeStayPage <= 1}
                    onClick={() => setStayPage((p) => Math.max(1, p - 1))}
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    className={BTN_SECONDARY}
                    disabled={safeStayPage >= stayTotalPages}
                    onClick={() => setStayPage((p) => Math.min(stayTotalPages, p + 1))}
                  >
                    ›
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </Card>

      <Card className="p-4 sm:p-5">
        <SectionHeader title={t("reports.dailyTitle")} />
        <DailyTable days={days} loading={loading} summaryLoaded={showsReport} />
      </Card>

      <section aria-labelledby="reports-live-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2
              id="reports-live-heading"
              className="text-[11px] font-extrabold uppercase tracking-widest text-[#64748B] dark:text-[#94A3B8]"
            >
              {t("reports.liveSnapshot")}
            </h2>
            <p className="mt-0.5 text-[11px] font-medium text-[#94A3B8] dark:text-[#64748B]">
              {loadedAt
                ? t("reports.updated", { time: formatDateTime(loadedAt, lang) })
                : t("reports.notLoaded")}
            </p>
          </div>
          {loading ? (
            <span
              role="status"
              aria-live="polite"
              className="flex items-center gap-1.5 text-[10px] font-bold text-[#64748B] dark:text-[#94A3B8]"
            >
              <Spinner className="h-3 w-3" />
              {t("common.refreshing")}
            </span>
          ) : null}
        </div>

        <div className="mt-2 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <ReportCard
            label={t("reports.totalRooms")}
            value={formatCount(summary.totalRooms)}
            busy={loading && summary.totalRooms === null}
            Icon={IconBedFilled}
          />
          <ReportCard
            label={t("reports.activeRooms")}
            value={formatCount(summary.activeRooms)}
            busy={loading && summary.activeRooms === null}
            Icon={IconBedFilled}
          />
          <ReportCard
            label={t("reports.inactiveRooms")}
            value={formatCount(summary.inactiveRooms)}
            busy={loading && summary.inactiveRooms === null}
            Icon={IconBedFilled}
          />
          <ReportCard
            label={t("reports.inHouseNow")}
            value={formatCount(inHouse)}
            busy={loading && inHouse === null}
            Icon={IconUsers}
          />
        </div>
      </section>

      <Card className="p-4 sm:p-5">
        <SectionHeader title={t("reports.currentStatus")} />
        <div className="mt-4">
          <StatusBars statuses={summary.statuses} loading={loading} />
        </div>
        <p className="mt-3 text-[11px] font-medium text-[#94A3B8] dark:text-[#64748B]">
          {t("reports.roomTypesSummary", {
            total: formatCount(inventory.roomTypesTotal),
            active: formatCount(inventory.roomTypesActive),
          })}
        </p>
      </Card>

      <section aria-labelledby="reports-activity-heading" className="space-y-4">
        <div>
          <h2
            id="reports-activity-heading"
            className="text-[11px] font-extrabold uppercase tracking-widest text-[#64748B] dark:text-[#94A3B8]"
          >
            {t("reports.activityTitle")}
          </h2>
        </div>

        <ActivityTable
          title={t("reports.arrivalsTitle")}
          data={activity.arrivals}
          loading={loading}
          columnKeys={[
            "res.colReservation",
            "common.guest",
            "resDetail.arrival",
            "resDetail.departure",
            "common.room",
            "common.status",
          ]}
          minWidthClass="min-w-[48rem]"
          onRetry={load}
          ariaLabel={t("reports.arrivalsAria")}
          emptyTitle={t("reports.arrivalsEmpty")}
          emptyDescription={t("reports.arrivalsEmptyBody")}
          renderRow={(reservation) => (
            <tr
              key={reservation.id}
              className="border-t border-[#E2E8F0] dark:border-[#2A2B36]"
            >
              <td className="px-3 py-2.5 font-extrabold text-[#1E293B] dark:text-white">
                {reservation.reservationNumber || "—"}
              </td>
              <td className="px-3 py-2.5 font-semibold">{guestNameOf(reservation, t)}</td>
              <td className="px-3 py-2.5 font-medium">
                <LocalDateCell ymd={reservation.arrivalLocalDate} />
              </td>
              <td className="px-3 py-2.5 font-medium">
                <LocalDateCell ymd={reservation.departureLocalDate} />
              </td>
              <td className="px-3 py-2.5 font-medium">
                {reservationRoomOf(reservation, t)}
              </td>
              <td className="px-3 py-2.5">
                <StatusBadge status={reservation.status} />
              </td>
            </tr>
          )}
        />

        <ActivityTable
          title={t("reports.checkInsTitle")}
          data={activity.checkIns}
          loading={loading}
          columnKeys={[
            "res.colReservation",
            "common.guest",
            "common.room",
            "inhouse.colCheckedIn",
            "common.status",
          ]}
          minWidthClass="min-w-[40rem]"
          onRetry={load}
          ariaLabel={t("reports.checkInsAria")}
          emptyTitle={t("reports.checkInsEmpty")}
          emptyDescription={t("reports.checkInsEmptyBody")}
          renderRow={(stay) => (
            <tr key={stay.id} className="border-t border-[#E2E8F0] dark:border-[#2A2B36]">
              <td className="px-3 py-2.5 font-extrabold text-[#1E293B] dark:text-white">
                {stay.reservationNumber || "—"}
              </td>
              <td className="px-3 py-2.5 font-semibold">{guestNameOf(stay, t)}</td>
              <td className="px-3 py-2.5 font-medium">{stayRoomOf(stay)}</td>
              <td className="px-3 py-2.5 font-medium">
                <LocalDateCell ymd={stay.checkedInLocalDate} />
              </td>
              <td className="px-3 py-2.5">
                <StatusBadge status={stay.status} />
              </td>
            </tr>
          )}
        />
      </section>

      <RoomInventoryReport request={request} />
    </div>
  );
}

function ReportCard({ label, value, sublabel = null, busy, Icon = null }) {
  return (
    <Card className="p-3.5 sm:p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#64748B] dark:text-[#94A3B8]">
            {label}
          </p>
          {busy ? (
            <div className="mt-2 h-7 w-12 animate-pulse rounded bg-[#E2E8F0] dark:bg-[#2A2B36]" />
          ) : (
            <>
              <p className="mt-0.5 text-2xl font-black tabular-nums text-[#1E293B] dark:text-white">
                {value}
              </p>
              {sublabel ? (
                <p className="mt-0.5 text-[11px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                  {sublabel}
                </p>
              ) : null}
            </>
          )}
        </div>
        {Icon ? (
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FEF9C3] text-[#A16207] dark:bg-[#2A2110] dark:text-[#FCD34D]">
            <Icon className="h-4 w-4" aria-hidden="true" />
          </span>
        ) : null}
      </div>
    </Card>
  );
}

function DailyTable({ days, loading, summaryLoaded }) {
  const { t } = useHotelI18n();
  const columns = DAILY_COLUMN_KEYS.map((key) => t(key));
  const tableLabel = t("daily.label");
  const activeDays = filterActiveDailyRows(days);

  if (!loading && !summaryLoaded) {
    return (
      <EmptyState
        title={t("daily.unavailable")}
        description={t("daily.unavailableBody")}
      />
    );
  }

  return (
    <div className="mt-3 overflow-x-auto">
      <table
        className="w-full min-w-[72rem] text-left text-xs"
        aria-label={tableLabel}
        aria-busy={loading}
      >
        <caption className="sr-only">{tableLabel}</caption>
        <thead>
          <tr className="text-[10px] font-extrabold uppercase tracking-wide text-[#64748B] dark:text-[#94A3B8]">
            {columns.map((column, index) => (
              <th key={DAILY_COLUMN_KEYS[index]} scope="col" className="px-3 pb-2">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading && activeDays.length === 0 ? (
            <SkeletonRows rows={3} cols={columns.length} />
          ) : activeDays.length > 0 ? (
            activeDays.map((day) => (
              <tr
                key={day.date}
                className="border-t border-[#E2E8F0] dark:border-[#2A2B36]"
              >
                <td className="px-3 py-2.5 font-extrabold text-[#1E293B] dark:text-white">
                  <LocalDateCell ymd={day.date} />
                </td>
                <td className="px-3 py-2.5 font-semibold tabular-nums">
                  {formatCount(day.occupiedRoomNights)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatCount(day.availableRoomNights)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatPct(day.occupancyRatePct)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatMoney(day.paymentsRecordedMinor)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatMoney(day.paymentsVoidedMinor)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatMoney(day.postedRoomChargesMinor)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatMoney(day.postedRoomServicesMinor)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatCount(day.scheduledArrivals)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatCount(day.noShowArrivals)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatCount(day.checkIns)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatCount(day.departuresDue)}
                </td>
                <td className="px-3 py-2.5 font-medium tabular-nums">
                  {formatCount(day.checkOuts)}
                </td>
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={columns.length}>
                <EmptyState
                  title={days.length > 0 ? t("daily.noActivity") : t("daily.noDays")}
                  description={days.length > 0 ? t("daily.noActivityBody") : t("daily.noDaysBody")}
                />
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function StatusBars({ statuses, loading }) {
  const { t } = useHotelI18n();
  if (loading && !statuses) {
    return (
      <div className="space-y-3" role="status" aria-live="polite">
        <span className="sr-only">{t("status.loadingCounts")}</span>
        {ROOM_STATUSES.map((status) => (
          <div key={status} className="space-y-1.5">
            <div className="h-3 w-32 animate-pulse rounded bg-[#E2E8F0] dark:bg-[#2A2B36]" />
            <div className="h-2.5 w-full animate-pulse rounded-full bg-[#F1F5F9] dark:bg-[#252631]" />
          </div>
        ))}
      </div>
    );
  }

  if (!statuses) {
    return (
      <EmptyState
        title={t("status.unavailableTitle")}
        description={t("status.unavailableBody")}
      />
    );
  }

  const allUnavailable = statuses.every((entry) => entry.total === null);
  if (allUnavailable) {
    return (
      <EmptyState
        title={t("status.unavailableTitle")}
        description={t("status.unavailableBody")}
      />
    );
  }

  const allZero = statuses.every((entry) => entry.total === 0);
  if (allZero) {
    return (
      <EmptyState
        title={t("status.noRoomsTitle")}
        description={t("status.noRoomsBody")}
      />
    );
  }

  const maxCount = Math.max(
    ...statuses.map((entry) => (typeof entry.total === "number" ? entry.total : 0)),
    0
  );

  return (
    <ul className="space-y-3" aria-label={t("status.countsAria")}>
      {statuses.map(({ status, total }) => {
        const width =
          typeof total === "number" && total > 0 && maxCount > 0
            ? Math.max(2, (total / maxCount) * 100)
            : 0;
        return (
          <li key={status}>
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-bold text-[#1E293B] dark:text-white">
                {statusLabel(status, t)}
              </span>
              <span className="text-xs font-black tabular-nums text-[#1E293B] dark:text-white">
                {formatCount(total)}
              </span>
            </div>
            <div
              className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-[#F1F5F9] dark:bg-[#252631]"
              aria-hidden="true"
            >
              <div
                className={`h-full rounded-full ${BAR_TONES[statusTone(status)] || BAR_TONES.slate}`}
                style={{ width: `${width}%` }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function ActivityTable({
  title,
  subtitle,
  data,
  loading,
  columnKeys,
  minWidthClass,
  onRetry,
  ariaLabel,
  emptyTitle,
  emptyDescription,
  renderRow,
}) {
  const { t } = useHotelI18n();
  const columns = columnKeys.map((key) => t(key));
  const items = Array.isArray(data?.items) ? data.items : [];
  const unavailable = !loading && (!data || data.total === null);

  return (
    <Card className="p-4 sm:p-5">
      <SectionHeader
        title={title}
        subtitle={subtitle}
        action={
          data && data.total !== null ? (
            <span className="text-[10px] font-bold text-[#64748B] dark:text-[#94A3B8]">
              {t("reports.showingOf", {
                count: items.length,
                total: formatCount(data.total),
              })}
            </span>
          ) : null
        }
      />

      {unavailable ? (
        <EmptyState
          title={t("reports.unavailableSuffix", { title })}
          description={t("reports.queryFailed")}
          action={
            <button type="button" className={BTN_SECONDARY} onClick={onRetry}>
              {t("common.tryAgain")}
            </button>
          }
        />
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table
            className={`w-full ${minWidthClass} text-left text-xs`}
            aria-label={ariaLabel}
            aria-busy={loading}
          >
            <caption className="sr-only">{ariaLabel}</caption>
            <thead>
              <tr className="text-[10px] font-extrabold uppercase tracking-wide text-[#64748B] dark:text-[#94A3B8]">
                {columns.map((column, index) => (
                  <th key={columnKeys[index]} scope="col" className="px-3 pb-2">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading && items.length === 0 ? (
                <SkeletonRows rows={3} cols={columns.length} />
              ) : items.length > 0 ? (
                items.map(renderRow)
              ) : (
                <tr>
                  <td colSpan={columns.length}>
                    <EmptyState title={emptyTitle} description={emptyDescription} />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
