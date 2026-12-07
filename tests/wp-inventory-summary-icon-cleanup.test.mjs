import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";

describe("WP-INVENTORY-SUMMARY-ICON-CLEANUP-1", () => {
  test("1-4. All 4 top summary cards render without decorative SVG/icons or empty icon containers while keeping titles, values, and descriptions", () => {
    const src = fs.readFileSync(
      new URL("../app/components/InventoryUI.jsx", import.meta.url),
      "utf8"
    );

    // Unused decorative icon imports removed
    for (const removed of ["IconArchiveFilled", "IconCoinFilled", "IconChartBar"]) {
      assert.ok(!src.includes(removed), `Expected ${removed} to be removed`);
    }

    const dashStart = src.indexOf('aria-label="Stock dashboard"');
    const alertsStart = src.indexOf('aria-label="Stock alerts"');
    assert.ok(dashStart > 0 && alertsStart > dashStart);
    const dashSlice = src.slice(dashStart, alertsStart);

    // No decorative icons, SVGs, or empty h-8 w-8 icon containers remain
    assert.ok(!dashSlice.includes("<svg"));
    assert.ok(!dashSlice.includes("IconArchiveFilled"));
    assert.ok(!dashSlice.includes("IconAlertTriangleFilled"));
    assert.ok(!dashSlice.includes("IconCoinFilled"));
    assert.ok(!dashSlice.includes("IconChartBar"));
    assert.ok(!dashSlice.includes("h-8 w-8"));

    // All 4 card titles, counts/ETB values, and descriptions remain intact
    for (const expected of [
      "t('invTotalItems')",
      "{totalItems}",
      "t('invItemsInInventory')",
      "t('invLowStock')",
      "{kpiLowStockCount}",
      "t('invOutOfStock')",
      "t('invInventoryValue')",
      "fmtCost(kpiInventoryValue)",
      "t('invValueFormula')",
      "t('invStockStatus')",
      "{kpiOutOfStockCount}",
      "{kpiInStockCount}",
      "t('invDistribution')",
    ]) {
      assert.ok(dashSlice.includes(expected), `Expected ${expected} in Stock dashboard`);
    }
  });

  test("5-6. Responsive grid, theme variables, KPI calculations, and EN/AM translation keys remain intact", () => {
    const src = fs.readFileSync(
      new URL("../app/components/InventoryUI.jsx", import.meta.url),
      "utf8"
    );
    const trSrc = fs.readFileSync(
      new URL("../lib/translations.js", import.meta.url),
      "utf8"
    );

    assert.ok(src.includes('aria-label="Stock dashboard" className="grid grid-cols-2 lg:grid-cols-4 gap-4"'));
    assert.ok(src.includes("var(--c-card)"));
    assert.ok(src.includes("var(--c-text)"));
    assert.ok(src.includes("/api/manager/inventory-dashboard"));

    for (const key of ["invTotalItems:", "invLowStock:", "invInventoryValue:", "invStockStatus:", "invValueFormula:"]) {
      const first = trSrc.indexOf(key);
      const second = first >= 0 ? trSrc.indexOf(key, first + 1) : -1;
      assert.ok(first > 0 && second > first, `Expected both AM and EN entries for ${key}`);
    }
  });
});
