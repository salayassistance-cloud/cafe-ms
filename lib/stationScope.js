// stationScope.js — WP-2I server-derived station scope for scoped reads.
//
// This module is pure (no database, no Next.js runtime). It maps the
// authenticated Staff role to the station workspace it may read:
//
//   KITCHEN   -> station KITCHEN   -> stockGroup KITCHEN
//   BARISTA   -> station BARISTA   -> stockGroup BARISTA
//   HOT_DRINK -> station HOT_DRINK -> stockGroup JEBENA
//
// Ownership is derived ONLY from the canonical role vocabulary
// (lib/policy.js normalizeRole), station vocabulary (lib/menuStation.js) and
// stock-group mapping (lib/inventoryCategories.js). Client-supplied station,
// stockGroup, role or actor values are never inputs here.
//
// Fail closed: a non-station role, unknown role, or any drift between the
// canonical station and stock-group mappings returns null. EXTRA and
// UNASSIGNED can never be a station workspace.

import { normalizeRole } from "./policy.js";
import { STATIONS } from "./menuStation.js";
import { stationForRole } from "./stationStatus.js";
import {
  STOCK_GROUP,
  isStockGroup,
  stockGroupForStation,
} from "./inventoryCategories.js";

// Canonical station roles (identical to the station keyspace). These are the
// only roles allowed to use station-scoped read endpoints.
export const STATION_WORKSPACE_ROLES = Object.freeze([
  STATIONS.KITCHEN,
  STATIONS.BARISTA,
  STATIONS.HOT_DRINK,
]);

const SCOPE_BY_STATION = Object.freeze({
  [STATIONS.KITCHEN]: Object.freeze({
    station: STATIONS.KITCHEN,
    stockGroup: STOCK_GROUP.KITCHEN,
  }),
  [STATIONS.BARISTA]: Object.freeze({
    station: STATIONS.BARISTA,
    stockGroup: STOCK_GROUP.BARISTA,
  }),
  [STATIONS.HOT_DRINK]: Object.freeze({
    station: STATIONS.HOT_DRINK,
    stockGroup: STOCK_GROUP.JEBENA,
  }),
});

/**
 * Resolve the station read scope for an authenticated role.
 *
 * @param {unknown} role LIVE Staff role (server session, never client input)
 * @returns {Readonly<{role: string, station: string, stockGroup: string}>|null}
 *   Frozen scope, or null when the role is not a station role / the canonical
 *   mapping cannot be proven.
 */
export function resolveStationScope(role) {
  const normalized = normalizeRole(role);
  if (!normalized) return null;

  const station = stationForRole(normalized);
  if (!station) return null;

  const scope = SCOPE_BY_STATION[station];
  if (!scope) return null;

  // Fail closed if the canonical station -> stock-group mapping ever drifts.
  if (stockGroupForStation(station) !== scope.stockGroup) return null;
  if (!isStockGroup(scope.stockGroup)) return null;
  if (scope.stockGroup === STOCK_GROUP.EXTRA) return null;

  return Object.freeze({
    role: normalized,
    station: scope.station,
    stockGroup: scope.stockGroup,
  });
}

/**
 * True only for the three canonical station roles.
 * @param {unknown} role
 */
export function isStationRole(role) {
  return resolveStationScope(role) !== null;
}
