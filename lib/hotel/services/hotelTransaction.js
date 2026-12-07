import { HOTEL_ERROR_CODES, HotelApiError } from "../errors.js";

// HOT-04: hotel billing depends on multi-document transactions. A standalone
// MongoDB accepts startSession() but rejects transactional writes, and the
// failure would otherwise surface as a generic 500 mid-payment. Inspect the
// live driver topology when it is available and fail closed before writing.
const SUPPORTED_TRANSACTION_TOPOLOGIES = new Set([
  "ReplicaSetWithPrimary",
  "Sharded",
  "LoadBalanced",
]);
const UNSUPPORTED_TRANSACTION_TOPOLOGIES = new Set([
  "Single",
  "ReplicaSetNoPrimary",
  "Unknown",
]);

function topologyDescription(connection) {
  const candidates = [
    connection?.client?.topology,
    typeof connection?.getClient === "function" ? connection.getClient()?.topology : null,
    connection?.db?.topology,
    connection?.topology,
  ];
  for (const topology of candidates) {
    const description = topology?.description ?? null;
    if (description && typeof description === "object" && description.type) {
      return description;
    }
  }
  return null;
}

export function inspectHotelTransactionTopology(connection) {
  if (typeof connection?.startSession !== "function") {
    return {
      checked: false,
      supported: false,
      reason: "START_SESSION_UNAVAILABLE",
      type: null,
    };
  }
  const description = topologyDescription(connection);
  if (!description) {
    return {
      checked: false,
      supported: true,
      reason: "TOPOLOGY_NOT_DISCOVERABLE",
      type: null,
    };
  }
  const type = String(description.type);
  if (SUPPORTED_TRANSACTION_TOPOLOGIES.has(type)) {
    return { checked: true, supported: true, reason: null, type };
  }
  if (UNSUPPORTED_TRANSACTION_TOPOLOGIES.has(type)) {
    return {
      checked: true,
      supported: false,
      reason: "TRANSACTIONS_UNAVAILABLE",
      type,
    };
  }
  return {
    checked: true,
    supported: false,
    reason: "TOPOLOGY_NOT_CONFIRMED",
    type,
  };
}

export function assertHotelTransactionTopology(connection) {
  const inspection = inspectHotelTransactionTopology(connection);
  if (!inspection.checked) return inspection;
  if (!inspection.supported) {
    throw new HotelApiError({
      code: HOTEL_ERROR_CODES.DATABASE_UNAVAILABLE,
      message:
        "Hotel billing requires a MongoDB replica set or mongos topology",
      status: 503,
      expose: true,
      details: { reason: inspection.reason },
    });
  }
  return inspection;
}

/**
 * Runs `fn(session)` inside a MongoDB transaction when `connection.startSession`
 * is available (replica-set runtime or session-aware test harness). Falls back
 * to `fn(null)` for DB-free in-memory test harnesses that do not implement
 * Mongoose sessions.
 */
export async function runHotelTransaction(connection, fn) {
  if (typeof connection?.startSession !== "function") {
    return fn(null);
  }
  assertHotelTransactionTopology(connection);
  const session = await connection.startSession();
  try {
    if (typeof session.withTransaction === "function") {
      let result;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    }
    return await fn(session);
  } finally {
    if (typeof session.endSession === "function") {
      await session.endSession();
    }
  }
}

export function withOptionalSession(query, session) {
  if (session && query && typeof query.session === "function") {
    return query.session(session);
  }
  return query;
}
