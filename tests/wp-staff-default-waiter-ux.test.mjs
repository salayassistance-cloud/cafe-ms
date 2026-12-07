import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import {
  DEFAULT_STAFF_ROLE_FILTER,
  filterStaffAccounts,
} from "../lib/staffFilter.js";

const SAMPLE_STAFF = [
  { id: "1", name: "Abel Waiter", username: "abel.w", role: "WAITER", isActive: true },
  { id: "2", name: "Biniyam Waiter", username: "bini.w", role: "WAITER", isActive: false },
  { id: "3", name: "Chaltu Cashier", username: "chaltu.c", role: "CASHIER", isActive: true },
  { id: "4", name: "Dawit Reception", username: "dawit.r", role: "RECEPTION", isActive: true },
  { id: "5", name: "Eleni Manager", username: "eleni.m", role: "MANAGER", isActive: true },
];

describe("WP-STAFF-DEFAULT-WAITER-UX-1", () => {
  test("1. Total Staff summary card no longer renders a decorative top-right icon", () => {
    const src = fs.readFileSync(
      new URL("../app/components/StaffManagement.jsx", import.meta.url),
      "utf8"
    );

    const totalStart = src.indexOf("{t('staffTotalStaff')}");
    const activeStart = src.indexOf("{t('staffActive')}");
    assert.ok(totalStart > 0 && activeStart > totalStart);
    const totalCardSlice = src.slice(totalStart, activeStart);

    assert.ok(!totalCardSlice.includes("IconUsers"));
    assert.ok(totalCardSlice.includes("{totalStaff}"));
    assert.ok(!totalCardSlice.includes("t('staffAllRoles')"));
  });

  test("WP-STAFF-SUMMARY-ICON-CLEANUP-1: all 5 summary cards render without decorative icons or empty icon containers", () => {
    const src = fs.readFileSync(
      new URL("../app/components/StaffManagement.jsx", import.meta.url),
      "utf8"
    );

    // Unused decorative icon imports removed
    for (const removed of ["IconUserCheck", "IconUserX", "IconShieldCheck", "IconCalendar"]) {
      assert.ok(!src.includes(removed), `Expected ${removed} to be removed`);
    }

    // Overview (Total Staff, Active, Disabled) + Waiter Performance card section
    const overviewStart = src.indexOf('aria-label="Staff overview"');
    const perfEnd = src.indexOf("t('staffRefresh')", overviewStart);
    assert.ok(overviewStart > 0 && perfEnd > overviewStart);
    const summarySlice = src.slice(overviewStart, perfEnd);

    // No decorative icon spans (h-8 w-8 rounded-xl) or decorative icons remain in any card
    assert.ok(!summarySlice.includes("h-8 w-8"));
    assert.ok(!summarySlice.includes("IconUsers"));

    // All remaining titles & values remain present, plus interactive IconRefresh on the Refresh button
    for (const key of [
      "t('staffTotalStaff')",
      "t('staffActive')",
      "t('staffDisabled')",
      "t('waiterPerf')",
      "{totalStaff}",
      "{activeStaff}",
      "{disabledStaff}",
      "IconRefresh",
    ]) {
      assert.ok(summarySlice.includes(key), `Expected ${key} in summary cards`);
    }

    // Responsive grid preserved (3 overview cards after By Role removal)
    assert.ok(summarySlice.includes("grid-cols-1 sm:grid-cols-3"));
  });

  test("2-4. Initial roleFilter defaults to WAITER and initial list shows WAITER staff only", () => {
    const src = fs.readFileSync(
      new URL("../app/components/StaffManagement.jsx", import.meta.url),
      "utf8"
    );

    assert.equal(DEFAULT_STAFF_ROLE_FILTER, "WAITER");
    assert.ok(src.includes("useState(DEFAULT_STAFF_ROLE_FILTER)"));
    assert.ok(!src.includes("const [roleFilter, setRoleFilter] = useState('all')"));

    const initialList = filterStaffAccounts(SAMPLE_STAFF);
    assert.equal(initialList.length, 2);
    assert.ok(initialList.every((s) => s.role === "WAITER"));
    assert.ok(!initialList.some((s) => s.role !== "WAITER"));
  });

  test("5-8, 10. Role switching, search within role, refresh preservation, and CRUD flows remain intact", () => {
    const src = fs.readFileSync(
      new URL("../app/components/StaffManagement.jsx", import.meta.url),
      "utf8"
    );

    // 5. Manager can select other roles or 'all'
    assert.deepEqual(
      filterStaffAccounts(SAMPLE_STAFF, { roleFilter: "CASHIER" }).map((s) => s.id),
      ["3"]
    );
    assert.equal(filterStaffAccounts(SAMPLE_STAFF, { roleFilter: "all" }).length, 5);

    // 6. Search works within selected role
    assert.deepEqual(
      filterStaffAccounts(SAMPLE_STAFF, { roleFilter: "WAITER", search: "abel" }).map((s) => s.id),
      ["1"]
    );
    assert.deepEqual(
      filterStaffAccounts(SAMPLE_STAFF, { roleFilter: "WAITER", search: "chaltu" }),
      []
    );

    // 7-8. fetchStaff (initial load / refresh / post-CRUD reload) does not reset roleFilter
    const fetchStart = src.indexOf("const fetchStaff = useCallback");
    const fetchEnd = src.indexOf("useEffect(() => {\n    const t = setTimeout(() => fetchStaff()", fetchStart);
    assert.ok(fetchStart > 0 && fetchEnd > fetchStart);
    const fetchSlice = src.slice(fetchStart, fetchEnd);
    assert.ok(!fetchSlice.includes("setRoleFilter"));

    // 10. Existing CRUD endpoints & role options preserved
    assert.ok(src.includes("/api/manager/waiters"));
    assert.ok(src.includes("/api/manager/staff"));
    assert.ok(src.includes("<option value=\"all\">{t('staffAllRoles')}</option>"));
    assert.ok(src.includes("{ROLES.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}"));
  });

  test("9. EN and AM role labels remain localized", () => {
    const trSrc = fs.readFileSync(
      new URL("../lib/translations.js", import.meta.url),
      "utf8"
    );
    assert.ok(trSrc.includes('staffRoleWaiter: "Waiter"'));
    assert.ok(trSrc.includes('staffRoleWaiter: "ዋይተር"'));
    assert.ok(trSrc.includes('staffAllRoles: "All roles"'));
    assert.ok(trSrc.includes('staffAllRoles: "ሁሉም ሚናዎች"'));
  });
});
