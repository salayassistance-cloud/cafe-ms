import localFont from "next/font/local";
import "./globals.css";
import { LanguageProvider } from "./components/LanguageProvider";
import { ThemeProvider } from "./components/ThemeProvider";
import BottomNav from "./components/BottomNav";
import PwaRouteTracker from "./components/PwaRouteTracker";
import { SITE_CONFIG } from "@/lib/constants";

// Runs before first paint to apply the persisted theme class to <html>, so the
// styled UI never flashes the wrong mode. Kept inline + synchronous; the html
// element also carries suppressHydrationWarning because React does not manage
// this class attribute (it is set here, pre-hydration).
const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('hotel_theme');if(t!=='light'&&t!=='dark'){t='dark';}var d=document.documentElement;if(t==='dark'){d.classList.add('dark');}else{d.classList.remove('dark');}}catch(e){document.documentElement.classList.add('dark');}})();`;
const LANG_INIT_SCRIPT = `(function(){try{var l=localStorage.getItem('hms_lang');if(l!=='am'&&l!=='en'&&l!=='om'){l='am';}document.documentElement.lang=l;}catch(e){document.documentElement.lang='am';}})();`;

const notoSansEthiopic = localFont({
  src: [
    {
      path: "./fonts/noto-sans-ethiopic-ethiopic-wght-normal.woff2",
      weight: "100 900",
      style: "normal",
    },
    {
      path: "./fonts/noto-sans-ethiopic-latin-wght-normal.woff2",
      weight: "100 900",
      style: "normal",
    },
  ],
  variable: "--font-ethiopic",
  display: "swap",
});

const barlowSemiCondensed = localFont({
  src: [
    {
      path: "./fonts/barlow-semi-condensed-latin-400-normal.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "./fonts/barlow-semi-condensed-latin-500-normal.woff2",
      weight: "500",
      style: "normal",
    },
    {
      path: "./fonts/barlow-semi-condensed-latin-600-normal.woff2",
      weight: "600",
      style: "normal",
    },
  ],
  variable: "--font-barlow-semi-condensed",
  display: "swap",
});

export const metadata = {
  title: SITE_CONFIG.name,
  description: SITE_CONFIG.description,
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: SITE_CONFIG.shortName,
  },
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F3F5F7" },
    { media: "(prefers-color-scheme: dark)", color: "#12131A" },
  ],
};

export default function RootLayout({ children }) {
  return (
    <html
      lang="am"
      className={`${notoSansEthiopic.variable} ${barlowSemiCondensed.variable} h-full antialiased`}
      data-scroll-behavior="smooth"
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: LANG_INIT_SCRIPT }} />
      </head>
      <body className="bg-[var(--c-bg)] text-[var(--c-text)] antialiased min-h-screen selection:bg-[var(--c-accent)] selection:text-white dark:text-white dark:selection:text-[#17212B] dark:text-white">
        <ThemeProvider>
          <LanguageProvider>
            {children}
            <PwaRouteTracker />
            <BottomNav />
            {/* Phase 5: ServiceWorker disabled — offline POS state must not be served stale. See public/sw.js unregister handler. */}
          </LanguageProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
