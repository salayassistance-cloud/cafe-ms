"use client";

// Reception — in-house stays, check-out, folios, and payment records.
//
// Payment support is record-only: no gateway and no card data. Recording
// requires a CHECKED_OUT stay with finalized charges. Corrections use an
// explicit, confirmed append-only refund/reversal; the original payment is
// never mutated.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  IconCalendarEvent,
  IconCash,
  IconDoorExit,
  IconReceipt,
  IconRefresh,
  IconX,
} from "@tabler/icons-react";
import EthiopianDatePicker from "@/app/components/EthiopianDatePicker";
import {
  HOTEL_FOLIO_CHARGE_CATEGORIES,
  HOTEL_PAYMENT_METHODS,
} from "@/lib/hotel/constants";
import {
  getReceptionStayDateParams,
  isValidReceptionDateRange,
  mergeReceptionFilter,
} from "@/lib/hotel/receptionDatePresets";
import {
  addHotelLocalDays,
  formatHotelLocalDate,
  getHotelStayNights,
  parseHotelLocalDate,
} from "@/lib/hotel/dates";
import { hotelUrl, humanHotelError } from "./hotelApi";
import { useHotelI18n } from "./HotelI18n";
import ReceptionDateFilter from "./ReceptionDateFilter";
import {
  Banner,
  BTN_DANGER,
  BTN_PRIMARY,
  BTN_SECONDARY,
  Card,
  EmptyState,
  Field,
  INPUT,
  LoadingRow,
  Modal,
  Pagination,
  SectionHeader,
  Spinner,
  StatusBadge,
  formatDateTime,
  formatEthiopianLocalDate,
  formatMoney,
  humanizeStatus,
} from "./ui";

const PAGE_SIZE = 20;

const VIEW_OPTIONS = [
  { value: "IN_HOUSE", labelKey: "inhouse.viewInHouse" },
  { value: "CHECKED_OUT", labelKey: "inhouse.viewCheckedOut" },
  { value: "all", labelKey: "inhouse.viewAll" },
];

function makeIdempotencyKey(stayId) {
  const suffix = String(stayId || "stay").slice(-8);
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replaceAll("-", "")
      : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return `rec-${suffix}-${Date.now().toString(36)}-${random.slice(0, 24)}`;
}

export default function InHousePanel({
  request,
  refreshToken,
  onChanged,
  notify,
  from: controlledFrom,
  to: controlledTo,
  preset: controlledPreset,
  onDatesChange,
}) {
  const { t, lang } = useHotelI18n();
  const [view, setView] = useState("IN_HOUSE");
  const [localFilter, setLocalFilter] = useState({
    preset: null,
    from: "",
    to: "",
  });
  const from = controlledFrom !== undefined ? controlledFrom : localFilter.from;
  const to = controlledTo !== undefined ? controlledTo : localFilter.to;
  const preset =
    controlledPreset !== undefined ? controlledPreset : localFilter.preset;
  const updateDates = useCallback(
    (nextFrom, nextTo, nextPreset) => {
      if (onDatesChange) {
        onDatesChange(nextFrom || "", nextTo || "", nextPreset ?? null);
      } else {
        setLocalFilter((previous) =>
          mergeReceptionFilter(previous, {
            preset: nextPreset,
            from: nextFrom,
            to: nextTo,
          })
        );
      }
    },
    [onDatesChange]
  );
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [loadedSignature, setLoadedSignature] = useState(null);
  const [checkoutTarget, setCheckoutTarget] = useState(null);
  const [extendTarget, setExtendTarget] = useState(null);
  const [folioTarget, setFolioTarget] = useState(null);
  const loadIdRef = useRef(0);
  const abortRef = useRef(null);

  const query = useMemo(() => {
    const params = { limit: PAGE_SIZE, offset };
    if (view !== "all") params.status = view;
    Object.assign(params, getReceptionStayDateParams(from, to));
    return params;
  }, [view, from, to, offset]);

  const requestSignature = useMemo(() => JSON.stringify(query), [query]);

  const load = useCallback(async () => {
    if (!isValidReceptionDateRange(from, to)) {
      abortRef.current?.abort();
      loadIdRef.current += 1;
      setLoading(false);
      setError(t("reports.rangeInvalid"));
      setItems([]);
      setTotal(0);
      setLoadedSignature(null);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++loadIdRef.current;

    setLoading(true);
    setError("");
    try {
      const data = await request(hotelUrl("/api/hotel/stays", query), {
        signal: controller.signal,
      });
      if (requestId !== loadIdRef.current) return;
      setItems(Array.isArray(data?.items) ? data.items : []);
      setTotal(Number(data?.total) || 0);
      setLoadedSignature(requestSignature);
    } catch (loadError) {
      if (loadError?.name === "AbortError" || requestId !== loadIdRef.current) {
        return;
      }
      if (loadError?.status !== 401) {
        setError(humanHotelError(loadError, t("inhouse.loadError")));
      }
      setItems([]);
      setTotal(0);
      setLoadedSignature(null);
    } finally {
      if (requestId === loadIdRef.current) {
        setLoading(false);
      }
    }
  }, [request, query, requestSignature, from, to, t]);

  useEffect(() => {
    // Kick the request off in a microtask: this runs before the browser paints
    // (no 0 ms macrotask delay) and keeps setState out of the effect body. The
    // cleanup aborts the previous controller, so rapid preset clicks never
    // leave two requests racing.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) load();
    });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [load, refreshToken]);

  const resultsCurrent = loadedSignature === requestSignature;
  const pending = loading || (!resultsCurrent && !error);

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <SectionHeader
          title={t("inhouse.title")}
          action={
            <button
              type="button"
              className={`${BTN_SECONDARY} !px-2.5`}
              onClick={load}
              disabled={pending}
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
            >
              <IconRefresh className={`h-4 w-4 ${pending ? "animate-spin" : ""}`} aria-hidden="true" />
            </button>
          }
        />

        <div className="mt-4 flex flex-wrap items-end gap-3 xl:flex-nowrap">
          <div className="w-full shrink-0 sm:w-52">
            <label htmlFor="stay-view" className="mb-1 block text-[11px] font-extrabold uppercase tracking-wide text-[#667085] dark:text-[#94A3B8]">
              {t("inhouse.view")}
            </label>
            <select
              id="stay-view"
              className={INPUT}
              value={view}
              onChange={(event) => {
                setView(event.target.value);
                setOffset(0);
              }}
            >
              {VIEW_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {t(option.labelKey)}
                </option>
              ))}
            </select>
          </div>

          <ReceptionDateFilter
            label={t("inhouse.checkedInWindow")}
            from={from}
            to={to}
            preset={preset}
            busy={pending}
            onChange={(nextFrom, nextTo, nextPreset) => {
              updateDates(nextFrom, nextTo, nextPreset);
              setOffset(0);
            }}
          />
        </div>

        {error ? (
          <Banner tone="error" className="mt-4" onDismiss={() => setError("")}>
            {error}
          </Banner>
        ) : null}
      </Card>

      <Card className="p-4 sm:p-5">
        <div className="overflow-x-auto rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36]">
          <table
            className="w-full min-w-[900px] text-left text-sm"
            aria-busy={pending}
          >
            <caption className="sr-only">{t("inhouse.caption")}</caption>
            <thead className="bg-[#F3F5F7] text-[11px] uppercase tracking-wide text-[#667085] dark:bg-[#252631] dark:text-[#94A3B8]">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-extrabold">{t("common.guest")}</th>
                <th scope="col" className="px-4 py-2.5 font-extrabold">{t("common.room")}</th>
                <th scope="col" className="px-4 py-2.5 font-extrabold">{t("inhouse.colCheckedIn")}</th>
                <th scope="col" className="px-4 py-2.5 font-extrabold">{t("inhouse.colExpectedOut")}</th>
                <th scope="col" className="px-4 py-2.5 font-extrabold">{t("common.status")}</th>
                <th scope="col" className="px-4 py-2.5 text-right font-extrabold">{t("common.actions")}</th>
              </tr>
            </thead>
            <tbody
              className={`divide-y divide-[#E5E9EF] transition-opacity dark:divide-[#2A2B36] ${
                pending && items.length > 0 ? "opacity-60" : ""
              }`}
            >
              {pending && items.length === 0 ? (
                <LoadingRow label={t("common.loadingStays")} colSpan={6} />
              ) : items.length === 0 ? (
                <EmptyState
                  colSpan={6}
                  title={t("inhouse.noMatch")}
                  description={t("inhouse.noMatchHint")}
                />
              ) : (
                items.map((stay) => (
                  <tr key={stay.id} className="align-top hover:bg-[#F8FAFC] dark:hover:bg-[#252631]/60">
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#17212B] dark:text-white">
                        {stay.guest?.fullName || stay.guestSnapshot?.fullName || t("common.guestDetailsUnavailable")}
                      </p>
                      <p className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                        {stay.guest?.phone || stay.guestSnapshot?.phone || t("common.noPhone")}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#17212B] dark:text-white">
                        {stay.room?.roomNumber ? t("res.roomNumber", { number: stay.room.roomNumber }) : "—"}
                      </p>
                      <p className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                        {stay.roomType?.name || stay.roomTypeSnapshot?.name || "—"}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#17212B] dark:text-white">
                        {formatEthiopianLocalDate(stay.checkedInLocalDate, lang) || "—"}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#17212B] dark:text-white">
                        {formatEthiopianLocalDate(stay.departureLocalDate, lang) || "—"}
                      </p>
                      <p className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                        {t("res.nightsAdults", {
                          nights: stay.reservationNights,
                          nightLabel:
                            stay.reservationNights === 1
                              ? t("common.nightUnit")
                              : t("common.nightsUnit"),
                          adults: stay.adults,
                          adultLabel:
                            stay.adults === 1
                              ? t("common.adultUnit")
                              : t("common.adultsUnit"),
                          children: stay.children
                            ? t("res.childrenPart", { count: stay.children })
                            : "",
                        })}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={stay.status} />
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        {stay.status === "IN_HOUSE" ? (
                          <>
                            <button
                              type="button"
                              className={BTN_SECONDARY}
                              onClick={() => setExtendTarget(stay)}
                            >
                              <IconCalendarEvent className="h-3.5 w-3.5" aria-hidden="true" />
                              {t("inhouse.extendStay")}
                            </button>
                            <button
                              type="button"
                              className={BTN_SECONDARY}
                              onClick={() => setCheckoutTarget(stay)}
                            >
                              <IconDoorExit className="h-3.5 w-3.5" aria-hidden="true" />
                              {t("inhouse.checkOut")}
                            </button>
                          </>
                        ) : null}
                        <button
                          type="button"
                          className={BTN_SECONDARY}
                          onClick={() => setFolioTarget(stay)}
                        >
                          <IconReceipt className="h-3.5 w-3.5" aria-hidden="true" />
                          {t("inhouse.folio")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {!error && items.length > 0 ? (
          <Pagination
            total={total}
            limit={PAGE_SIZE}
            offset={offset}
            busy={pending}
            onPrev={() => setOffset((value) => Math.max(0, value - PAGE_SIZE))}
            onNext={() => setOffset((value) => value + PAGE_SIZE)}
          />
        ) : null}
      </Card>

      {extendTarget ? (
        <ExtendStayModal
          request={request}
          stay={extendTarget}
          onClose={() => setExtendTarget(null)}
          onExtended={(result) => {
            const extendedStay = result?.stay || extendTarget;
            setExtendTarget(null);
            notify?.({
              tone: "success",
              message: t("inhouse.extendedMessage", {
                number: extendedStay.reservationNumber,
                date:
                  formatEthiopianLocalDate(extendedStay.departureLocalDate, lang) ||
                  extendedStay.departureLocalDate ||
                  "—",
              }),
            });
            // The Reception parent bumps refreshToken; calling load() too would
            // issue the same request twice. Standalone use still reloads.
            if (onChanged) onChanged();
            else load();
          }}
        />
      ) : null}

      {checkoutTarget ? (
        <CheckOutModal
          request={request}
          stay={checkoutTarget}
          onClose={() => setCheckoutTarget(null)}
          onOpenFolio={() => {
            const target = checkoutTarget;
            setCheckoutTarget(null);
            setFolioTarget(target);
          }}
          onCheckedOut={(result) => {
            setCheckoutTarget(null);
            notify?.({
              tone: "success",
              message: t("inhouse.checkedOutMessage", {
                number: checkoutTarget.reservationNumber,
                status: t(
                  `status.${result?.roomStatus}`,
                  undefined,
                  humanizeStatus(result?.roomStatus)
                ),
              }),
            });
            if (onChanged) onChanged();
            else load();
            if (result?.stay) setFolioTarget(result.stay);
          }}
        />
      ) : null}

      {folioTarget ? (
        <FolioModal
          request={request}
          stay={folioTarget}
          onClose={() => setFolioTarget(null)}
          notify={notify}
          onChanged={() => {
            if (onChanged) onChanged();
            else load();
          }}
        />
      ) : null}
    </div>
  );
}

function CheckOutModal({ request, stay, onClose, onOpenFolio, onCheckedOut }) {
  const { t } = useHotelI18n();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [folio, setFolio] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(true);
  const [previewNonce, setPreviewNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    async function loadPreview() {
      setPreviewBusy(true);
      try {
        const data = await request(
          `/api/hotel/stays/${encodeURIComponent(stay.id)}/folio`
        );
        if (!cancelled) setFolio(data?.folio || null);
      } catch (loadError) {
        if (!cancelled && loadError?.status !== 401) {
          setError(humanHotelError(loadError, t("folio.loadError")));
        }
      } finally {
        if (!cancelled) setPreviewBusy(false);
      }
    }
    loadPreview();
    return () => {
      cancelled = true;
    };
  }, [request, stay.id, previewNonce, t]);

  const currency = folio?.currency || "ETB";
  const previewRoomCharges = folio?.finalized
    ? folio?.roomCharges
    : folio?.provisionalRoomCharges;
  const previewPayable = folio?.finalized
    ? folio?.totalCharges
    : folio?.payableCap;
  const outstandingVal =
    folio?.outstandingBalance == null ? null : Number(folio.outstandingBalance);
  const overpaymentVal =
    folio?.overpayment == null ? 0 : Number(folio.overpayment);
  const isSettled =
    folio?.available === true &&
    outstandingVal === 0 &&
    overpaymentVal === 0;

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy || previewBusy || !isSettled) return;
    setBusy(true);
    setError("");
    try {
      const data = await request(`/api/hotel/stays/${encodeURIComponent(stay.id)}/check-out`, {
        method: "POST",
        body: { note: note.trim() },
      });
      onCheckedOut(data);
    } catch (submitError) {
      if (submitError?.status !== 401) {
        if (submitError?.code === "STAY_NOT_SETTLED") {
          setError(
            t("checkout.errNotSettled", {
              amount: formatMoney(
                submitError?.details?.outstandingBalanceMinor != null
                  ? submitError.details.outstandingBalanceMinor / 100
                  : outstandingVal,
                currency
              ),
            })
          );
          setPreviewNonce((n) => n + 1);
        } else if (submitError?.code === "STAY_OVERPAID") {
          setError(
            t("checkout.errOverpaid", {
              amount: formatMoney(
                submitError?.details?.overpaymentMinor != null
                  ? submitError.details.overpaymentMinor / 100
                  : overpaymentVal,
                currency
              ),
            })
          );
          setPreviewNonce((n) => n + 1);
        } else {
          setError(humanHotelError(submitError, t("checkout.error")));
          if (submitError?.status === 409) setPreviewNonce((n) => n + 1);
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={t("checkout.title", { number: stay.reservationNumber })}
      description={t("checkout.description", {
        room: stay.room?.roomNumber || "—",
        guest: stay.guest?.fullName || stay.guestSnapshot?.fullName || t("common.guest"),
      })}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className={BTN_SECONDARY} onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          {folio && !isSettled && onOpenFolio ? (
            <button type="button" className={BTN_SECONDARY} onClick={onOpenFolio} disabled={busy}>
              {t("checkout.openFolio")}
            </button>
          ) : null}
          <button
            type="submit"
            form="hotel-check-out"
            className={BTN_PRIMARY}
            disabled={busy || previewBusy || !isSettled}
          >
            {busy ? <Spinner /> : <IconDoorExit className="h-4 w-4" aria-hidden="true" />}
            {busy ? t("checkout.busy") : t("checkout.submit")}
          </button>
        </>
      }
    >
      {error ? (
        <Banner tone="error" className="mb-3" onDismiss={() => setError("")}>
          {error}
        </Banner>
      ) : null}
      <Banner tone="warning" className="mb-3">
        {t("checkout.info")}
      </Banner>

      <div className="mb-3 rounded-2xl border border-[#E5E9EF] p-3 space-y-2 dark:border-[#2A2B36]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-extrabold text-[#17212B] dark:text-white">
            {t("checkout.previewTitle")}
          </span>
          <button
            type="button"
            className="text-xs font-bold text-[#667085] hover:text-[#17212B] dark:text-[#94A3B8] dark:hover:text-white"
            onClick={() => setPreviewNonce((n) => n + 1)}
            disabled={previewBusy || busy}
          >
            {t("checkout.refreshPreview")}
          </button>
        </div>

        {previewBusy ? (
          <div className="flex items-center gap-2 py-2 text-xs font-semibold text-[#667085] dark:text-[#94A3B8]">
            <Spinner />
            {t("checkout.previewLoading")}
          </div>
        ) : !folio || !folio.available ? (
          <Banner tone="error">{t("checkout.previewUnavailable")}</Banner>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <SummaryTile
                label={folio.finalized ? t("folio.roomCharges") : t("folio.provisionalRoomCharges")}
                value={formatMoney(previewRoomCharges, currency)}
              />
              <SummaryTile label={t("folio.roomServices")} value={formatMoney(folio.roomServicesTotal, currency)} />
              <SummaryTile
                label={folio.finalized ? t("folio.totalCharges") : t("folio.payableCap")}
                value={formatMoney(previewPayable, currency)}
              />
              <SummaryTile label={t("folio.totalPaid")} value={formatMoney(folio.totalPaid, currency)} />
              <SummaryTile label={t("folio.outstanding")} value={formatMoney(folio.outstandingBalance, currency)} />
              {overpaymentVal > 0 ? (
                <SummaryTile label={t("folio.overpayment")} value={formatMoney(folio.overpayment, currency)} />
              ) : null}
            </div>
            {overpaymentVal > 0 ? (
              <Banner tone="error">
                {t("checkout.previewOverpaid", {
                  amount: formatMoney(folio.overpayment, currency),
                })}
              </Banner>
            ) : outstandingVal > 0 ? (
              <Banner tone="warning">
                {t("checkout.previewUnsettled", {
                  amount: formatMoney(folio.outstandingBalance, currency),
                })}
              </Banner>
            ) : (
              <Banner tone="success">{t("checkout.previewReady")}</Banner>
            )}
          </>
        )}
      </div>

      <form id="hotel-check-out" onSubmit={handleSubmit}>
        <Field label={t("checkout.note")} htmlFor="check-out-note" hint={t("common.optional500")}>
          <textarea
            id="check-out-note"
            rows={3}
            className="w-full rounded-xl border border-[#E5E9EF] bg-white px-3 py-2 text-sm font-medium text-[#17212B] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:border-[#2A2B36] dark:bg-[#12131A] dark:text-white dark:focus:ring-[#FF5E00]/60"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            disabled={busy}
            maxLength={500}
          />
        </Field>
      </form>
    </Modal>
  );
}

function FolioModal({ request, stay, onClose, notify, onChanged }) {
  const { t, lang } = useHotelI18n();
  const [folio, setFolio] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);

  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState(HOTEL_PAYMENT_METHODS[0]);
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState("");
  const keyRef = useRef("");

  const [voidTarget, setVoidTarget] = useState(null);

  const [chargeCategory, setChargeCategory] = useState(
    HOTEL_FOLIO_CHARGE_CATEGORIES[0]
  );
  const [chargeDescription, setChargeDescription] = useState("");
  const [chargeQty, setChargeQty] = useState("1");
  const [chargeUnit, setChargeUnit] = useState("item");
  const [chargeUnitAmount, setChargeUnitAmount] = useState("");
  const [chargeSettlementMode, setChargeSettlementMode] = useState("PAY_NOW");
  const [chargePaymentMethod, setChargePaymentMethod] = useState(HOTEL_PAYMENT_METHODS[0]);
  const [chargeDeferredReason, setChargeDeferredReason] = useState("");
  const [chargeBusy, setChargeBusy] = useState(false);
  const [chargeError, setChargeError] = useState("");
  const chargeKeyRef = useRef("");
  const [voidChargeTarget, setVoidChargeTarget] = useState(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError("");
      try {
        const data = await request(`/api/hotel/stays/${encodeURIComponent(stay.id)}/folio`);
        if (!cancelled) setFolio(data?.folio || null);
      } catch (loadError) {
        if (!cancelled && loadError?.status !== 401) {
          setError(humanHotelError(loadError, t("folio.loadError")));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
    // Reload only when the stay or reload token changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, stay.id, reloadToken]);

  const currency = folio?.currency || "ETB";
  const canRecord =
    folio?.canRecordPayment === true &&
    Number(folio?.outstandingBalance) > 0;
  const payments = useMemo(
    () => (Array.isArray(folio?.payments) ? folio.payments : []),
    [folio]
  );
  const charges = useMemo(
    () => (Array.isArray(folio?.charges) ? folio.charges : []),
    [folio]
  );
  const canPostCharge =
    stay.status === "IN_HOUSE" && folio?.canPostCharge === true;

  function resetChargeIdempotencyKey() {
    chargeKeyRef.current = "";
  }

  async function handlePostCharge(event) {
    event.preventDefault();
    if (chargeBusy) return;
    setChargeError("");

    const desc = chargeDescription.trim();
    if (!desc) {
      setChargeError(t("folio.chargeErrDesc"));
      return;
    }
    const qty = Number(chargeQty.trim());
    if (!Number.isSafeInteger(qty) || qty < 1) {
      setChargeError(t("folio.chargeErrQty"));
      return;
    }
    const unitText = chargeUnit.trim();
    if (!unitText) {
      setChargeError(t("folio.chargeErrUnit"));
      return;
    }
    const rawPrice = chargeUnitAmount.trim();
    if (!/^(?:0|[1-9]\d{0,12})(?:\.\d{1,2})?$/.test(rawPrice) || Number(rawPrice) <= 0) {
      setChargeError(t("folio.chargeErrAmount"));
      return;
    }
    const reason = chargeDeferredReason.trim();
    if (chargeSettlementMode === "PAY_AT_CHECKOUT" && !reason) {
      setChargeError(t("settlement.errReason"));
      return;
    }

    if (!chargeKeyRef.current) {
      chargeKeyRef.current = makeIdempotencyKey(`chg-${stay.id}`);
    }
    setChargeBusy(true);
    try {
      const payload = {
        category: chargeCategory,
        description: desc,
        quantity: qty,
        unit: unitText,
        unitAmount: rawPrice,
        settlementMode: chargeSettlementMode,
        idempotencyKey: chargeKeyRef.current,
      };
      if (chargeSettlementMode === "PAY_NOW") {
        payload.paymentMethod = chargePaymentMethod;
      } else {
        payload.deferredReason = reason;
      }
      const data = await request(
        `/api/hotel/stays/${encodeURIComponent(stay.id)}/charges`,
        {
          method: "POST",
          body: payload,
        }
      );
      setChargeDescription("");
      setChargeQty("1");
      setChargeUnitAmount("");
      setChargeDeferredReason("");
      setChargeSettlementMode("PAY_NOW");
      resetChargeIdempotencyKey();
      setReloadToken((n) => n + 1);
      notify?.({
        tone: "success",
        message: data?.replayed
          ? t("folio.chargeReplayed")
          : chargeSettlementMode === "PAY_NOW" && data?.payment
            ? t("folio.chargePaidNow", {
                number: data?.charge?.chargeNumber || "",
              }).trim()
            : t("folio.chargePosted", {
                number: data?.charge?.chargeNumber || "",
              }).trim(),
      });
      onChanged?.();
    } catch (submitError) {
      if (submitError?.status !== 401) {
        setChargeError(humanHotelError(submitError, t("folio.chargeErrPost")));
        if (submitError?.status === 0 || (submitError?.status || 0) >= 500) {
          // retain key for ambiguous transport/server failure
        } else {
          resetChargeIdempotencyKey();
        }
      }
    } finally {
      setChargeBusy(false);
    }
  }

  function resetIdempotencyKey() {
    keyRef.current = "";
  }

  async function handleRecordPayment(event) {
    event.preventDefault();
    if (payBusy) return;
    setPayError("");

    const raw = amount.trim();
    if (!/^(?:0|[1-9]\d{0,12})(?:\.\d{1,2})?$/.test(raw)) {
      setPayError(t("folio.errPositive"));
      return;
    }
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      setPayError(t("folio.errGreaterThanZero"));
      return;
    }
    if (folio?.outstandingBalance != null && numeric > Number(folio.outstandingBalance)) {
      setPayError(
        t("folio.errExceeds", {
          amount: formatMoney(folio.outstandingBalance, currency),
        })
      );
      return;
    }

    if (!keyRef.current) keyRef.current = makeIdempotencyKey(stay.id);
    setPayBusy(true);
    try {
      const data = await request(`/api/hotel/stays/${encodeURIComponent(stay.id)}/payments`, {
        method: "POST",
        body: {
          amount: raw,
          method,
          idempotencyKey: keyRef.current,
        },
      });
      setFolio(data?.folio || folio);
      setAmount("");
      resetIdempotencyKey();
      notify?.({
        tone: "success",
        message: data?.replayed
          ? t("folio.replayed")
          : t("folio.recorded", { number: data?.payment?.paymentNumber || "" }).trim(),
      });
      onChanged?.();
    } catch (submitError) {
      if (submitError?.status !== 401) {
        setPayError(humanHotelError(submitError, t("folio.errRecord")));
        // Retain the key only for ambiguous transport/server failures so a
        // retry cannot create a second payment.
        if (submitError?.status === 0 || (submitError?.status || 0) >= 500) {
          // keep keyRef.current
        } else {
          resetIdempotencyKey();
          if (submitError?.status === 409) {
            setReloadToken((n) => n + 1);
          }
        }
      }
    } finally {
      setPayBusy(false);
    }
  }

  return (
    <Modal
      title={t("folio.title", { number: stay.reservationNumber })}
      description={t("folio.description", {
        room: stay.room?.roomNumber || "—",
        guest: stay.guest?.fullName || stay.guestSnapshot?.fullName || t("common.guest"),
        arrival: formatEthiopianLocalDate(stay.arrivalLocalDate, lang),
        departure: formatEthiopianLocalDate(stay.departureLocalDate, lang),
      })}
      onClose={voidTarget || voidChargeTarget ? () => {} : onClose}
      wide
      footer={
        <button type="button" className={BTN_SECONDARY} onClick={onClose}>
          {t("common.close")}
        </button>
      }
    >
      {error ? (
        <Banner tone="error" className="mb-3" onDismiss={() => setError("")}>
          {error}
        </Banner>
      ) : null}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-xs font-bold text-[#667085] dark:text-[#94A3B8]">
          <Spinner />
          {t("common.loadingFolio")}
        </div>
      ) : !folio ? (
        <Banner tone="warning">{t("folio.noFolio")}</Banner>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={folio.settlementStatus} />
            <StatusBadge status={stay.status} />
          </div>

          {!folio.available ? (
            <Banner tone="warning">
              {t("folio.unavailable", {
                reason: folio.reason
                  ? t("folio.unavailableReason", {
                      reason: humanizeStatus(folio.reason),
                    })
                  : "",
              })}{" "}
              {t("folio.unavailableNote")}
            </Banner>
          ) : null}
          {folio.available && !folio.finalized ? (
            <Banner tone="info">
              {t("folio.notFinalized")}
            </Banner>
          ) : null}

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <SummaryTile
              label={folio.finalized ? t("folio.billableNights") : t("folio.provisionalNights")}
              value={(folio.finalized ? folio.billableNights : folio.provisionalBillableNights) ?? "—"}
            />
            <SummaryTile label={t("folio.nightlyRate")} value={formatMoney(folio.nightlyRate, currency)} />
            <SummaryTile
              label={folio.finalized ? t("folio.roomCharges") : t("folio.provisionalRoomCharges")}
              value={formatMoney(folio.finalized ? folio.roomCharges : folio.provisionalRoomCharges, currency)}
            />
            <SummaryTile label={t("folio.roomServices")} value={formatMoney(folio.roomServicesTotal, currency)} />
            <SummaryTile
              label={folio.finalized ? t("folio.totalCharges") : t("folio.payableCap")}
              value={formatMoney(folio.finalized ? folio.totalCharges : folio.payableCap, currency)}
            />
            <SummaryTile label={t("folio.totalPaid")} value={formatMoney(folio.totalPaid, currency)} />
            <SummaryTile label={t("folio.outstanding")} value={formatMoney(folio.outstandingBalance, currency)} />
            <SummaryTile
              label={t("folio.overpayment")}
              value={folio.overpayment == null ? "—" : formatMoney(folio.overpayment, currency)}
            />
            <SummaryTile label={t("folio.paymentsCount")} value={folio.paymentCount == null ? "—" : String(folio.paymentCount)} />
          </div>

          <section aria-labelledby="folio-charges-heading">
            <h3 id="folio-charges-heading" className="text-sm font-extrabold text-[#17212B] dark:text-white">
              {t("folio.chargesHeading")}
            </h3>
            <div className="mt-2 overflow-x-auto rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36]">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead className="bg-[#F3F5F7] text-[10px] uppercase tracking-wide text-[#667085] dark:bg-[#252631] dark:text-[#94A3B8]">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colCategory")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colDescription")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colQtyUnit")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colAmount")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("common.status")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colPosted")}</th>
                    <th scope="col" className="px-3 py-2 text-right font-extrabold">{t("folio.colAction")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E9EF] dark:divide-[#2A2B36]">
                  {charges.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-3 py-5 text-center text-xs font-semibold text-[#667085] dark:text-[#94A3B8]">
                        {t("folio.noCharges")}
                      </td>
                    </tr>
                  ) : (
                    charges.map((charge) => (
                      <tr key={charge.id} className={charge.status === "VOIDED" ? "opacity-60" : ""}>
                        <td className="px-3 py-2 text-xs font-bold text-[#17212B] dark:text-white">
                          {humanizeStatus(charge.category)}
                        </td>
                        <td className="px-3 py-2 font-medium">
                          <div>{charge.description}</div>
                          {charge.status === "VOIDED" && charge.voidReason ? (
                            <div className="text-[11px] text-[#667085] dark:text-[#94A3B8]">
                              {charge.voidReason}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3 py-2 text-xs font-medium">
                          {charge.quantity} {charge.unit}
                        </td>
                        <td className="px-3 py-2 font-semibold">
                          {formatMoney(charge.amount, charge.currency || currency)}
                        </td>
                        <td className="px-3 py-2">
                          <StatusBadge status={charge.status} />
                        </td>
                        <td className="px-3 py-2 text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                          {formatDateTime(charge.postedAt)}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {charge.status === "POSTED" && folio.canVoidCharge ? (
                            <button
                              type="button"
                              className={BTN_DANGER}
                              onClick={() => setVoidChargeTarget(charge)}
                            >
                              {t("folio.chargeVoid")}
                            </button>
                          ) : (
                            <span className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">—</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {canPostCharge ? (
              <form onSubmit={handlePostCharge} className="mt-3 rounded-2xl border border-[#E5E9EF] p-3 space-y-3 dark:border-[#2A2B36]" noValidate>
                <p className="text-xs font-extrabold text-[#17212B] dark:text-white">
                  {t("folio.addCharge")}
                </p>
                {chargeError ? (
                  <Banner tone="error" onDismiss={() => setChargeError("")}>
                    {chargeError}
                  </Banner>
                ) : null}
                <div className="grid gap-2 sm:grid-cols-5">
                  <Field label={t("folio.chargeCategory")} htmlFor="charge-category" required>
                    <select
                      id="charge-category"
                      className={INPUT}
                      value={chargeCategory}
                      onChange={(e) => {
                        setChargeCategory(e.target.value);
                        resetChargeIdempotencyKey();
                      }}
                      disabled={chargeBusy}
                    >
                      {HOTEL_FOLIO_CHARGE_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {humanizeStatus(cat)}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label={t("folio.chargeDescription")} htmlFor="charge-description" required className="sm:col-span-2">
                    <input
                      id="charge-description"
                      type="text"
                      className={INPUT}
                      value={chargeDescription}
                      onChange={(e) => {
                        setChargeDescription(e.target.value);
                        resetChargeIdempotencyKey();
                      }}
                      maxLength={200}
                      disabled={chargeBusy}
                    />
                  </Field>
                  <Field label={t("folio.chargeQty")} htmlFor="charge-qty" required>
                    <input
                      id="charge-qty"
                      type="number"
                      min={1}
                      step={1}
                      className={INPUT}
                      value={chargeQty}
                      onChange={(e) => {
                        setChargeQty(e.target.value);
                        resetChargeIdempotencyKey();
                      }}
                      disabled={chargeBusy}
                    />
                  </Field>
                  <Field label={t("folio.chargeUnit")} htmlFor="charge-unit" required>
                    <input
                      id="charge-unit"
                      type="text"
                      className={INPUT}
                      value={chargeUnit}
                      onChange={(e) => {
                        setChargeUnit(e.target.value);
                        resetChargeIdempotencyKey();
                      }}
                      maxLength={30}
                      disabled={chargeBusy}
                    />
                  </Field>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <Field label={t("folio.chargeUnitAmount", { currency })} htmlFor="charge-unit-amount" required>
                    <input
                      id="charge-unit-amount"
                      type="text"
                      inputMode="decimal"
                      className={INPUT}
                      value={chargeUnitAmount}
                      onChange={(e) => {
                        setChargeUnitAmount(e.target.value);
                        resetChargeIdempotencyKey();
                      }}
                      placeholder="0.00"
                      disabled={chargeBusy}
                    />
                  </Field>
                  <Field label={t("settlement.modeLabel")} htmlFor="charge-settlement-mode" required>
                    <select
                      id="charge-settlement-mode"
                      className={INPUT}
                      value={chargeSettlementMode}
                      onChange={(e) => {
                        setChargeSettlementMode(e.target.value);
                        resetChargeIdempotencyKey();
                      }}
                      disabled={chargeBusy}
                    >
                      <option value="PAY_NOW">{t("settlement.payNow")}</option>
                      <option value="PAY_AT_CHECKOUT">{t("settlement.payAtCheckout")}</option>
                    </select>
                  </Field>
                  {chargeSettlementMode === "PAY_NOW" ? (
                    <Field label={t("settlement.paymentMethod")} htmlFor="charge-payment-method" required>
                      <select
                        id="charge-payment-method"
                        className={INPUT}
                        value={chargePaymentMethod}
                        onChange={(e) => {
                          setChargePaymentMethod(e.target.value);
                          resetChargeIdempotencyKey();
                        }}
                        disabled={chargeBusy}
                      >
                        {HOTEL_PAYMENT_METHODS.map((pm) => (
                          <option key={pm} value={pm}>
                            {t(`method.${pm}`, undefined, humanizeStatus(pm))}
                          </option>
                        ))}
                      </select>
                    </Field>
                  ) : (
                    <Field label={t("settlement.deferredReason")} htmlFor="charge-deferred-reason" required>
                      <input
                        id="charge-deferred-reason"
                        type="text"
                        className={INPUT}
                        value={chargeDeferredReason}
                        onChange={(e) => {
                          setChargeDeferredReason(e.target.value);
                          resetChargeIdempotencyKey();
                        }}
                        placeholder={t("settlement.deferredReasonPlaceholder")}
                        maxLength={300}
                        disabled={chargeBusy}
                      />
                    </Field>
                  )}
                </div>
                <div className="flex justify-end">
                  <button type="submit" className={BTN_PRIMARY} disabled={chargeBusy}>
                    {chargeBusy ? <Spinner /> : null}
                    {chargeBusy ? t("folio.chargePosting") : t("folio.chargePost")}
                  </button>
                </div>
              </form>
            ) : null}
          </section>

          <section aria-labelledby="folio-payments-heading">
            <h3 id="folio-payments-heading" className="text-sm font-extrabold text-[#17212B] dark:text-white">
              {t("folio.recordedPayments")}
            </h3>
            <div className="mt-2 overflow-x-auto rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36]">
              <table className="w-full min-w-[620px] text-left text-sm">
                <thead className="bg-[#F3F5F7] text-[10px] uppercase tracking-wide text-[#667085] dark:bg-[#252631] dark:text-[#94A3B8]">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colPayment")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colAmount")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colMethod")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("common.status")}</th>
                    <th scope="col" className="px-3 py-2 font-extrabold">{t("folio.colRecorded")}</th>
                    <th scope="col" className="px-3 py-2 text-right font-extrabold">{t("folio.colAction")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E9EF] dark:divide-[#2A2B36]">
                  {payments.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-xs font-semibold text-[#667085] dark:text-[#94A3B8]">
                        {t("folio.noPayments")}
                      </td>
                    </tr>
                  ) : (
                    payments.map((payment) => (
                      <tr key={payment.id}>
                        <td className="px-3 py-2 font-bold text-[#17212B] dark:text-white">
                          {payment.paymentNumber || "—"}
                        </td>
                        <td className="px-3 py-2 font-semibold">
                          {formatMoney(payment.amount, payment.currency || currency)}
                        </td>
                        <td className="px-3 py-2 font-medium">
                          {payment.method
                            ? t(`pay.${payment.method}`, undefined, payment.method)
                            : "—"}
                        </td>
                        <td className="px-3 py-2">
                          <StatusBadge status={payment.reversed ? "REFUNDED" : payment.status} />
                        </td>
                        <td className="px-3 py-2 text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                          {formatDateTime(payment.recordedAt)}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {payment.status === "RECORDED" && !payment.reversed && folio.canVoidPayment ? (
                            <button
                              type="button"
                              className={BTN_DANGER}
                              onClick={() => setVoidTarget(payment)}
                            >
                              {t("folio.refund")}
                            </button>
                          ) : (
                            <span className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">—</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section aria-labelledby="folio-record-heading" className="rounded-2xl border border-[#E5E9EF] p-3 dark:border-[#2A2B36]">
            <h3 id="folio-record-heading" className="text-sm font-extrabold text-[#17212B] dark:text-white">
              {t("folio.recordPayment")}
            </h3>
            {!canRecord ? (
              <p className="mt-1 text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                {folio.available === false
                  ? t("folio.recordDisabledUnavailable")
                  : t("folio.recordDisabledSettled")}
              </p>
            ) : (
              <form onSubmit={handleRecordPayment} className="mt-3 space-y-3" noValidate>
                {payError ? (
                  <Banner tone="error" onDismiss={() => setPayError("")}>
                    {payError}
                  </Banner>
                ) : null}
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field
                    label={t("folio.amount", { currency })}
                    htmlFor="payment-amount"
                    required
                    hint={t("folio.outstandingHint", {
                      amount: formatMoney(folio.outstandingBalance, currency),
                    })}
                  >
                    <input
                      id="payment-amount"
                      type="text"
                      inputMode="decimal"
                      className={INPUT}
                      value={amount}
                      onChange={(event) => {
                        setAmount(event.target.value);
                        resetIdempotencyKey();
                      }}
                      placeholder="0.00"
                      disabled={payBusy}
                    />
                  </Field>
                  <Field label={t("folio.method")} htmlFor="payment-method" required>
                    <select
                      id="payment-method"
                      className={INPUT}
                      value={method}
                      onChange={(event) => {
                        setMethod(event.target.value);
                        resetIdempotencyKey();
                      }}
                      disabled={payBusy}
                    >
                      {HOTEL_PAYMENT_METHODS.map((value) => (
                        <option key={value} value={value}>
                          {t(`pay.${value}`, undefined, value)}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <div className="flex items-end">
                    <button type="submit" className={`${BTN_PRIMARY} w-full`} disabled={payBusy || !amount.trim()}>
                      {payBusy ? <Spinner /> : <IconCash className="h-4 w-4" aria-hidden="true" />}
                      {payBusy ? t("folio.recording") : t("folio.record")}
                    </button>
                  </div>
                </div>
                <p className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                  {t("folio.recordNote")}
                </p>
              </form>
            )}
          </section>
        </div>
      )}

      {voidTarget ? (
        <VoidPaymentModal
          request={request}
          payment={voidTarget}
          onClose={() => setVoidTarget(null)}
          onVoided={(data) => {
            setVoidTarget(null);
            if (data?.folio) setFolio(data.folio);
            notify?.({
              tone: "success",
              message: data?.replayed ? t("void.already") : t("void.done"),
            });
            onChanged?.();
          }}
        />
      ) : null}

      {voidChargeTarget ? (
        <VoidChargeModal
          request={request}
          charge={voidChargeTarget}
          onClose={() => setVoidChargeTarget(null)}
          onVoided={(data) => {
            setVoidChargeTarget(null);
            setReloadToken((n) => n + 1);
            notify?.({
              tone: "success",
              message: data?.replayed
                ? t("folio.chargeVoidReplayed")
                : t("folio.chargeVoided"),
            });
            onChanged?.();
          }}
        />
      ) : null}
    </Modal>
  );
}

function SummaryTile({ label, value }) {
  return (
    <div className="rounded-xl bg-[#F3F5F7] px-3 py-2 dark:bg-[#252631]">
      <p className="text-[10px] font-extrabold uppercase tracking-wide text-[#667085] dark:text-[#94A3B8]">
        {label}
      </p>
      <p className="mt-0.5 text-sm font-black text-[#17212B] dark:text-white">{value}</p>
    </div>
  );
}

function VoidPaymentModal({ request, payment, onClose, onVoided }) {
  const { t } = useHotelI18n();
  const [reason, setReason] = useState("");
  const [refundReference, setRefundReference] = useState("");
  const [refundDetails, setRefundDetails] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [idempotencyKey] = useState(() => makeIdempotencyKey(`refund-${payment.id}`));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;
    if (!confirmed) {
      setError(t("void.confirmHint"));
      return;
    }
    if (!reason.trim() || !refundReference.trim()) {
      setError(t("void.reasonHint"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const data = await request(`/api/hotel/payments/${encodeURIComponent(payment.id)}/refund`, {
        method: "POST",
        body: {
          refundConfirmed: true,
          paymentReference: payment.paymentNumber || payment.id,
          refundReference: refundReference.trim(),
          refundDetails: refundDetails.trim(),
          reason: reason.trim(),
          idempotencyKey,
        },
      });
      onVoided(data);
    } catch (submitError) {
      if (submitError?.status !== 401) {
        setError(humanHotelError(submitError, t("void.error")));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={t("void.title", { number: payment.paymentNumber || "" })}
      description={t("void.description", {
        amount: formatMoney(payment.amount, payment.currency || "ETB"),
        method: payment.method
          ? t(`pay.${payment.method}`, undefined, payment.method)
          : "—",
      })}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className={BTN_SECONDARY} onClick={onClose} disabled={busy}>
            {t("void.keep")}
          </button>
          <button type="submit" form="hotel-void-payment" className={BTN_DANGER} disabled={busy}>
            {busy ? <Spinner /> : null}
            {busy ? t("void.busy") : t("void.submit")}
          </button>
        </>
      }
    >
      {error ? (
        <Banner tone="error" className="mb-3" onDismiss={() => setError("")}>
          {error}
        </Banner>
      ) : null}
      <form id="hotel-void-payment" onSubmit={handleSubmit} className="space-y-3">
        <p className="text-[11px] font-semibold text-[#667085] dark:text-[#94A3B8]">
          {t("void.paymentReference")}: {payment.paymentNumber || payment.id}
        </p>
        <Field
          label={t("void.reason")}
          htmlFor="void-reason"
          hint={t("void.reasonHint")}
          required
        >
          <textarea
            id="void-reason"
            rows={3}
            className="w-full rounded-xl border border-[#E5E9EF] bg-white px-3 py-2 text-sm font-medium text-[#17212B] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:border-[#2A2B36] dark:bg-[#12131A] dark:text-white dark:focus:ring-[#FF5E00]/60"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            disabled={busy}
            maxLength={500}
          />
        </Field>
        <Field
          label={t("void.reference")}
          htmlFor="void-refund-reference"
          hint={t("void.referenceHint")}
          required
        >
          <input
            id="void-refund-reference"
            type="text"
            className={INPUT}
            value={refundReference}
            onChange={(event) => setRefundReference(event.target.value)}
            disabled={busy}
            maxLength={128}
          />
        </Field>
        <Field
          label={t("void.details")}
          htmlFor="void-refund-details"
          hint={t("void.detailsHint")}
        >
          <textarea
            id="void-refund-details"
            rows={2}
            className="w-full rounded-xl border border-[#E5E9EF] bg-white px-3 py-2 text-sm font-medium text-[#17212B] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:border-[#2A2B36] dark:bg-[#12131A] dark:text-white dark:focus:ring-[#FF5E00]/60"
            value={refundDetails}
            onChange={(event) => setRefundDetails(event.target.value)}
            disabled={busy}
            maxLength={500}
          />
        </Field>
        <label className="flex items-start gap-2 text-[11px] font-semibold text-[#334155] dark:text-[#CBD5E1]">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            disabled={busy}
          />
          <span>
            {t("void.confirm")}
            <span className="mt-0.5 block font-medium text-[#667085] dark:text-[#94A3B8]">
              {t("void.confirmHint")}
            </span>
          </span>
        </label>
      </form>
    </Modal>
  );
}

function VoidChargeModal({ request, charge, onClose, onVoided }) {
  const { t } = useHotelI18n();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;
    const trimmed = reason.trim();
    if (!trimmed) {
      setError(t("folio.chargeVoidReasonRequired"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const data = await request(
        `/api/hotel/charges/${encodeURIComponent(charge.id)}/void`,
        {
          method: "POST",
          body: { reason: trimmed },
        }
      );
      onVoided(data);
    } catch (submitError) {
      if (submitError?.status !== 401) {
        setError(humanHotelError(submitError, t("folio.chargeVoidError")));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={t("folio.chargeVoidTitle", { number: charge.chargeNumber || "" })}
      description={t("folio.chargeVoidDescription", {
        amount: formatMoney(charge.amount, charge.currency || "ETB"),
        description: charge.description || "—",
      })}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className={BTN_SECONDARY} onClick={onClose} disabled={busy}>
            {t("void.keep")}
          </button>
          <button
            type="submit"
            form="hotel-void-charge"
            className={BTN_DANGER}
            disabled={busy || !reason.trim()}
          >
            {busy ? <Spinner /> : null}
            {busy ? t("void.busy") : t("folio.chargeVoid")}
          </button>
        </>
      }
    >
      {error ? (
        <Banner tone="error" className="mb-3" onDismiss={() => setError("")}>
          {error}
        </Banner>
      ) : null}
      <form id="hotel-void-charge" onSubmit={handleSubmit}>
        <Field label={t("void.reason")} htmlFor="void-charge-reason" required>
          <textarea
            id="void-charge-reason"
            rows={3}
            className="w-full rounded-xl border border-[#E5E9EF] bg-white px-3 py-2 text-sm font-medium text-[#17212B] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:border-[#2A2B36] dark:bg-[#12131A] dark:text-white dark:focus:ring-[#FF5E00]/60"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            disabled={busy}
            maxLength={500}
            required
          />
        </Field>
      </form>
    </Modal>
  );
}

function ExtendStayModal({ request, stay, onClose, onExtended }) {
  const { lang, t } = useHotelI18n();
  const currentDepartureYmd = stay.departureLocalDate || "";
  const defaultNewYmd = useMemo(() => {
    try {
      if (!currentDepartureYmd) return "";
      const next = addHotelLocalDays(parseHotelLocalDate(currentDepartureYmd), 1);
      return formatHotelLocalDate(next);
    } catch {
      return "";
    }
  }, [currentDepartureYmd]);

  const [newDepartureDate, setNewDepartureDate] = useState(defaultNewYmd);
  const [settlementMode, setSettlementMode] = useState("PAY_NOW");
  const [paymentMethod, setPaymentMethod] = useState(HOTEL_PAYMENT_METHODS[0]);
  const [deferredReason, setDeferredReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const keyRef = useRef("");

  const additionalNights = useMemo(() => {
    try {
      if (!currentDepartureYmd || !newDepartureDate) return 0;
      if (newDepartureDate <= currentDepartureYmd) return 0;
      return getHotelStayNights(
        parseHotelLocalDate(currentDepartureYmd),
        parseHotelLocalDate(newDepartureDate)
      );
    } catch {
      return 0;
    }
  }, [currentDepartureYmd, newDepartureDate]);

  const nightlyRate = Number(stay.nightlyRate ?? 0);
  const additionalAmount = additionalNights > 0 ? additionalNights * nightlyRate : 0;

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;
    setError("");

    if (!newDepartureDate) {
      setError(t("extend.errDate"));
      return;
    }
    if (currentDepartureYmd && newDepartureDate <= currentDepartureYmd) {
      setError(t("extend.errDateAfter"));
      return;
    }
    const reason = deferredReason.trim();
    if (settlementMode === "PAY_AT_CHECKOUT" && !reason) {
      setError(t("settlement.errReason"));
      return;
    }

    if (!keyRef.current) {
      keyRef.current = makeIdempotencyKey(`ext-${stay.id}`);
    }
    setBusy(true);
    try {
      const body = {
        departureDate: newDepartureDate,
        settlementMode,
        idempotencyKey: keyRef.current,
      };
      if (settlementMode === "PAY_NOW") {
        body.paymentMethod = paymentMethod;
      } else {
        body.deferredReason = reason;
      }
      const data = await request(
        `/api/hotel/stays/${encodeURIComponent(stay.id)}/extend`,
        {
          method: "POST",
          body,
        }
      );
      keyRef.current = "";
      onExtended(data);
    } catch (submitError) {
      if (submitError?.status !== 401) {
        setError(humanHotelError(submitError, t("extend.errSubmit")));
        if (submitError?.status === 0 || (submitError?.status || 0) >= 500) {
          // retain key for ambiguous transport/server failure
        } else {
          keyRef.current = "";
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={t("extend.title", { number: stay.reservationNumber })}
      description={t("extend.description", {
        room: stay.roomSnapshot?.roomNumber || "—",
        guest: stay.guestSnapshot?.fullName || "—",
        departure: formatEthiopianLocalDate(currentDepartureYmd, lang) || "—",
      })}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className={BTN_SECONDARY} onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            form="hotel-extend-stay"
            className={BTN_PRIMARY}
            disabled={busy || additionalNights <= 0}
          >
            {busy ? <Spinner /> : <IconCalendarEvent className="h-4 w-4" aria-hidden="true" />}
            {busy ? t("extend.busy") : t("extend.submit")}
          </button>
        </>
      }
    >
      {error ? (
        <Banner tone="error" className="mb-3" onDismiss={() => setError("")}>
          {error}
        </Banner>
      ) : null}

      <form id="hotel-extend-stay" onSubmit={handleSubmit} className="space-y-3" noValidate>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("extend.currentDeparture")} htmlFor="extend-current-departure">
            <div
              id="extend-current-departure"
              className="flex h-9 items-center rounded-xl border border-[#E5E9EF] bg-[#F8FAFC] px-3 text-sm font-semibold text-[#667085] dark:border-[#2A2B36] dark:bg-[#252631] dark:text-[#94A3B8]"
            >
              {formatEthiopianLocalDate(currentDepartureYmd, lang) || "—"}
            </div>
          </Field>
          <Field label={t("extend.newDeparture")} htmlFor="extend-new-departure" required>
            <EthiopianDatePicker
              id="extend-new-departure"
              value={newDepartureDate}
              onChange={(ymd) => {
                setNewDepartureDate(ymd);
                keyRef.current = "";
              }}
              disabled={busy}
            />
          </Field>
        </div>

        <div className="grid grid-cols-3 gap-2 rounded-2xl bg-[#F8FAFC] p-3 text-xs dark:bg-[#252631]">
          <div>
            <p className="text-[10px] font-bold uppercase text-[#667085] dark:text-[#94A3B8]">
              {t("extend.additionalNights")}
            </p>
            <p className="mt-0.5 font-black text-[#17212B] dark:text-white">
              {additionalNights}
            </p>
          </div>
          <div>
            <p className="text-[10px] font-bold uppercase text-[#667085] dark:text-[#94A3B8]">
              {t("extend.nightlyRate")}
            </p>
            <p className="mt-0.5 font-bold tabular-nums text-[#17212B] dark:text-white">
              {formatMoney(nightlyRate)}
            </p>
          </div>
          <div>
            <p className="text-[10px] font-bold uppercase text-[#667085] dark:text-[#94A3B8]">
              {t("extend.additionalAmount")}
            </p>
            <p className="mt-0.5 font-black tabular-nums text-[#17212B] dark:text-white">
              {formatMoney(additionalAmount)}
            </p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("settlement.modeLabel")} htmlFor="extend-settlement-mode" required>
            <select
              id="extend-settlement-mode"
              className={INPUT}
              value={settlementMode}
              onChange={(e) => {
                setSettlementMode(e.target.value);
                keyRef.current = "";
              }}
              disabled={busy}
            >
              <option value="PAY_NOW">{t("settlement.payNow")}</option>
              <option value="PAY_AT_CHECKOUT">{t("settlement.payAtCheckout")}</option>
            </select>
          </Field>

          {settlementMode === "PAY_NOW" ? (
            <Field label={t("settlement.paymentMethod")} htmlFor="extend-payment-method" required>
              <select
                id="extend-payment-method"
                className={INPUT}
                value={paymentMethod}
                onChange={(e) => {
                  setPaymentMethod(e.target.value);
                  keyRef.current = "";
                }}
                disabled={busy}
              >
                {HOTEL_PAYMENT_METHODS.map((pm) => (
                  <option key={pm} value={pm}>
                    {t(`method.${pm}`, undefined, humanizeStatus(pm))}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <Field label={t("settlement.deferredReason")} htmlFor="extend-deferred-reason" required>
              <input
                id="extend-deferred-reason"
                type="text"
                className={INPUT}
                value={deferredReason}
                onChange={(e) => {
                  setDeferredReason(e.target.value);
                  keyRef.current = "";
                }}
                placeholder={t("settlement.deferredReasonPlaceholder")}
                maxLength={300}
                disabled={busy}
              />
            </Field>
          )}
        </div>
      </form>
    </Modal>
  );
}
