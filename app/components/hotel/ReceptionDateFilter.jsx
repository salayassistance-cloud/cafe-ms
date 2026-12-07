"use client";

import EthiopianDateRangePicker from "@/app/components/EthiopianDateRangePicker";
import {
  RECEPTION_DATE_PRESETS,
  RECEPTION_PRESET_LABEL_KEYS,
  getReceptionManualFilter,
  getReceptionPresetFilter,
} from "@/lib/hotel/receptionDatePresets";
import {
  RECEPTION_FILTER_ROOT_CLASS,
  RECEPTION_FILTER_ROW_CLASS,
  RECEPTION_PICKER_WRAPPER_CLASS,
  RECEPTION_PRESET_STRIP_CLASS,
  RECEPTION_STATUS_SLOT_CLASS,
  getReceptionPresetButtonClass,
} from "@/lib/hotel/receptionDatePresetUi";
import { useHotelI18n } from "./HotelI18n";
import { Spinner } from "./ui";

// Reception date filter.
//
// The parent owns the authoritative `{ preset, from, to }` state. This
// component never infers the selected preset from the date values: preset
// identity and bounds are always committed together.
//
// Layout is a single horizontal, background-free row: calendar, then the six
// neutral preset buttons, then a reserved busy slot. Status/View selects live
// outside this component in the same parent row, so the presets never share
// their background card. Every control has fixed geometry, and the busy slot is
// always present (only its visibility changes), so selecting a preset cannot
// reflow the row.
export default function ReceptionDateFilter({
  label,
  from,
  to,
  preset = null,
  onChange,
  disabled = false,
  busy = false,
}) {
  const { t } = useHotelI18n();

  const cleanFrom = from || "";
  const cleanTo = to || "";
  const activePreset = preset ?? null;

  function commit(nextFrom, nextTo, nextPreset) {
    onChange?.(nextFrom || "", nextTo || "", nextPreset ?? null);
  }

  function handlePresetClick(presetKey) {
    if (disabled) return;
    const next = getReceptionPresetFilter(presetKey);
    if (!next) return;
    if (
      next.preset === activePreset &&
      next.from === cleanFrom &&
      next.to === cleanTo
    ) {
      return;
    }
    commit(next.from, next.to, next.preset);
  }

  function handlePickerChange(nextFrom, nextTo) {
    const next = getReceptionManualFilter(nextFrom, nextTo);
    if (
      next.preset === activePreset &&
      next.from === cleanFrom &&
      next.to === cleanTo
    ) {
      return;
    }
    commit(next.from, next.to, next.preset);
  }

  return (
    <div className={RECEPTION_FILTER_ROOT_CLASS}>
      <span className="mb-1 block text-[11px] font-extrabold uppercase tracking-wide text-[#64748B] dark:text-[#94A3B8]">
        {label}
      </span>
      <div
        role="group"
        aria-label={label}
        aria-busy={busy || undefined}
        className={RECEPTION_FILTER_ROW_CLASS}
      >
        <div className={RECEPTION_PICKER_WRAPPER_CLASS}>
          <EthiopianDateRangePicker
            from={cleanFrom}
            to={cleanTo}
            onChange={handlePickerChange}
            showPresets={false}
            compact
            buttonClassName="w-full"
          />
        </div>

        <div className={RECEPTION_PRESET_STRIP_CLASS}>
          {RECEPTION_DATE_PRESETS.map((presetKey) => {
            const isActive = activePreset === presetKey;
            return (
              <button
                key={presetKey}
                type="button"
                disabled={disabled}
                aria-pressed={isActive}
                onClick={() => handlePresetClick(presetKey)}
                className={getReceptionPresetButtonClass(isActive)}
              >
                {t(RECEPTION_PRESET_LABEL_KEYS[presetKey])}
              </button>
            );
          })}
        </div>

        <div
          className={RECEPTION_STATUS_SLOT_CLASS}
          role="status"
          aria-live="polite"
          title={busy ? t("common.refreshing") : undefined}
        >
          <span
            className={`inline-flex min-w-0 items-center gap-1.5 ${
              busy ? "" : "invisible"
            }`}
          >
            <Spinner className="h-3 w-3 shrink-0" />
            <span className="truncate">{t("common.refreshing")}</span>
          </span>
        </div>
      </div>
    </div>
  );
}
