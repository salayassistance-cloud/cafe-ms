export const DEFAULT_STAFF_ROLE_FILTER = "WAITER";

/**
 * Filters staff accounts by role, status, and search query.
 * Pure helper shared by StaffManagement and DB-free tests.
 */
export function filterStaffAccounts(
  staff,
  { roleFilter = DEFAULT_STAFF_ROLE_FILTER, statusFilter = "all", search = "" } = {}
) {
  let list = Array.isArray(staff) ? staff : [];
  if (roleFilter !== "all") {
    list = list.filter((s) => s.role === roleFilter);
  }
  if (statusFilter === "active") {
    list = list.filter((s) => s.isActive !== false);
  } else if (statusFilter === "disabled") {
    list = list.filter((s) => s.isActive === false);
  }
  const q = String(search || "").trim().toLowerCase();
  if (q) {
    list = list.filter(
      (s) =>
        String(s.name || "").toLowerCase().includes(q) ||
        String(s.username || "").toLowerCase().includes(q)
    );
  }
  return list;
}
