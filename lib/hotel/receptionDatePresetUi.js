// Shared presentation tokens for the Reception date filter row.
//
// The filter row is deliberately background-free: the date presets are a
// compact, neutral button group, not a panel. Status/View selects live in the
// same parent row but outside this component, so the presets never share their
// card/container.
//
// All geometry (height, padding, font size/weight, radius, nowrap) lives in the
// preset base class. Active/inactive states only change colour/shadow, so
// selecting a preset can never resize a control or move its neighbours.

export const RECEPTION_FILTER_ROOT_CLASS = "min-w-0 max-w-full flex-1";

export const RECEPTION_FILTER_ROW_CLASS =
  "flex min-w-0 flex-wrap items-center gap-2 xl:flex-nowrap";

export const RECEPTION_PRESET_STRIP_CLASS =
  "flex min-w-0 flex-wrap items-center gap-1 xl:flex-nowrap";

export const RECEPTION_PICKER_WRAPPER_CLASS =
  "w-full min-w-0 sm:w-[17rem] sm:shrink-0";

export const RECEPTION_PRESET_BUTTON_BASE_CLASS =
  "inline-flex h-9 shrink-0 select-none items-center justify-center whitespace-nowrap rounded-xl px-3 text-xs font-extrabold leading-none transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF5E00]/70 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50 dark:focus-visible:ring-[#FF5E00]/70";

export const RECEPTION_PRESET_BUTTON_ACTIVE_CLASS =
  "bg-[#FF5E00] text-white shadow-sm dark:bg-[#FF5E00] dark:text-white";

export const RECEPTION_PRESET_BUTTON_INACTIVE_CLASS =
  "text-[#667085] hover:bg-[#F8FAFC] hover:text-[#17212B] dark:text-[#94A3B8] dark:hover:bg-[#252631] dark:hover:text-white";

export function getReceptionPresetButtonClass(isActive) {
  return `${RECEPTION_PRESET_BUTTON_BASE_CLASS} ${
    isActive
      ? RECEPTION_PRESET_BUTTON_ACTIVE_CLASS
      : RECEPTION_PRESET_BUTTON_INACTIVE_CLASS
  }`;
}

// Clear sits beside the presets in the same group and shares their exact
// geometry, so it reads as one neutral control rather than a separate action.
export const RECEPTION_CLEAR_BUTTON_CLASS = `${RECEPTION_PRESET_BUTTON_BASE_CLASS} gap-1 ${RECEPTION_PRESET_BUTTON_INACTIVE_CLASS}`;
