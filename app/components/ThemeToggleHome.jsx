"use client";

// Shared Dark/Light toggle (identical shape/icon used on / and /manager/reports).
//
// Performance note: this control deliberately does NOT subscribe to the React
// ThemeContext. Toggling mutates the `.dark` class on <html> directly (plus
// localStorage) so the visual switch is instantaneous and — critically — does
// NOT trigger a React re-render of any consuming component (e.g. the reports
// dashboard and its memoized charts). A MutationObserver keeps the icon in sync
// only if some *other* code flips the class, with no global state listeners.

import { useState, useEffect } from "react";

const STORAGE_KEY = "hotel_theme";

function currentIsDark() {
  if (typeof document === "undefined") return true;
  return document.documentElement.classList.contains("dark");
}

export default function ThemeToggleHome() {
  // Hydration-safe: server and first client render both assume dark (matching
  // ThemeProvider + THEME_INIT_SCRIPT default). Real preference is reconciled
  // from the DOM after mount — never synchronously during render.
  const [isDark, setIsDark] = useState(true);

  useEffect(() => {
    let active = true;
    // Defer so setState isn't synchronous within the effect body.
    const t = setTimeout(() => {
      if (active) setIsDark(currentIsDark());
    }, 0);
    const observer = new MutationObserver(() => setIsDark(currentIsDark()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => {
      active = false;
      clearTimeout(t);
      observer.disconnect();
    };
  }, []);

  const toggle = () => {
    const next = !currentIsDark();
    document.documentElement.classList.toggle("dark", next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? "dark" : "light");
    } catch {
      /* storage unavailable — ignore */
    }
    setIsDark(next);
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      aria-pressed={!isDark}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#E5E9EF]/60 dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] text-[#FF5E00] dark:text-[#FF5E00] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.05),0_8px_10px_-6px_rgba(0,0,0,0.01)] dark:shadow-[0_12px_30px_rgba(0,0,0,0.45)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FF5E00]/50"
    >
      {isDark ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden>
          <circle cx="12" cy="12" r="4" fill="currentColor" stroke="none" />
          <line x1="12" y1="2" x2="12" y2="4" />
          <line x1="12" y1="20" x2="12" y2="22" />
          <line x1="4.93" y1="4.93" x2="6.34" y2="6.34" />
          <line x1="17.66" y1="17.66" x2="19.07" y2="19.07" />
          <line x1="2" y1="12" x2="4" y2="12" />
          <line x1="20" y1="12" x2="22" y2="12" />
          <line x1="4.93" y1="19.07" x2="6.34" y2="17.66" />
          <line x1="17.66" y1="6.34" x2="19.07" y2="4.93" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4" aria-hidden>
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
        </svg>
      )}
    </button>
  );
}
