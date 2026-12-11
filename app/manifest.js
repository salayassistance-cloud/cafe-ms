import { SITE_CONFIG } from "@/lib/constants";

export default function manifest() {
  return {
    name: SITE_CONFIG.name,
    short_name: SITE_CONFIG.shortName,
    description:
      "የአስተናጋጅ ትዕዛዝ ማስገቢያ — Waiter order entry for Hotel Management System",
    id: "/",
    start_url: "/launch",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#F3F5F7",
    theme_color: "#FF5E00",
    categories: ["food", "business"],
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
