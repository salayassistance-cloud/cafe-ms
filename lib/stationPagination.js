// stationPagination.js — WP-2I deterministic cursor pagination for station reads.
//
// Contract:
//   * order: `_id` descending (newest document first, unique tie-breaker)
//   * cursor: opaque base64url encoding of the last returned ObjectId
//   * page size: default 50, server maximum 100
//   * `hasMore` is computed from an over-fetch of one extra row (DB) or from
//     the remaining filtered set (in-memory catalog)
//
// `_id` is unique and immutable, so normal traversal cannot duplicate a row.
// Concurrent inserts sort before an existing cursor and therefore never appear
// mid-traversal; concurrent deletes simply shrink later pages. This is a stable
// continuation contract, not a snapshot guarantee.
//
// This module is pure (no database, no Next.js runtime, no Mongoose import) so
// the DB-free suite exercises the exact production logic. Filters use the
// ObjectId hex string and rely on Mongoose's canonical cast, which preserves
// the same ordering as the ObjectId BSON value.

export const STATION_PAGE_LIMIT_DEFAULT = 50;
export const STATION_PAGE_LIMIT_MAX = 100;

export const STATION_PAGE_BAD_LIMIT = "INVALID_LIMIT";
export const STATION_PAGE_BAD_CURSOR = "INVALID_CURSOR";

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const MAX_CURSOR_LENGTH = 200;

function invalidLimit() {
  return {
    ok: false,
    error: `limit must be an integer between 1 and ${STATION_PAGE_LIMIT_MAX}`,
    code: STATION_PAGE_BAD_LIMIT,
  };
}

function invalidCursor() {
  return {
    ok: false,
    error: "Invalid pagination cursor",
    code: STATION_PAGE_BAD_CURSOR,
  };
}

/**
 * Parse and bound a request `limit`. Absent/blank uses the default; anything
 * that is not a base-10 integer inside 1..MAX is rejected (never clamped).
 *
 * @param {unknown} raw
 * @returns {{ok: true, limit: number}|{ok: false, error: string, code: string}}
 */
export function parseStationPageLimit(raw) {
  if (raw == null || String(raw).trim() === "") {
    return { ok: true, limit: STATION_PAGE_LIMIT_DEFAULT };
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return invalidLimit();
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > STATION_PAGE_LIMIT_MAX) {
    return invalidLimit();
  }
  return { ok: true, limit: value };
}

/**
 * Encode an ObjectId hex string as an opaque cursor. Invalid ids return null
 * (callers should never mint a cursor from a malformed document).
 *
 * @param {unknown} id
 * @returns {string|null}
 */
export function encodeStationCursor(id) {
  const text = String(id ?? "").trim();
  if (!OBJECT_ID_RE.test(text)) return null;
  return Buffer.from(text.toLowerCase(), "utf8").toString("base64url");
}

/**
 * Decode and validate a request cursor. Absent/blank means "first page".
 * Malformed, oversized, or non-ObjectId input fails closed.
 *
 * @param {unknown} raw
 * @returns {{ok: true, id: string|null}|{ok: false, error: string, code: string}}
 */
export function decodeStationCursor(raw) {
  if (raw == null || String(raw).trim() === "") return { ok: true, id: null };
  const text = String(raw).trim();
  if (text.length > MAX_CURSOR_LENGTH) return invalidCursor();

  let decoded;
  try {
    decoded = Buffer.from(text, "base64url").toString("utf8");
  } catch {
    return invalidCursor();
  }
  if (!OBJECT_ID_RE.test(decoded)) return invalidCursor();
  return { ok: true, id: decoded.toLowerCase() };
}

/**
 * Build the `_id` continuation predicate for a descending-id query.
 * The id is validated by `decodeStationCursor` before reaching here.
 *
 * @param {string} id lowercase ObjectId hex
 * @returns {{_id: {$lt: string}}}
 */
export function buildIdCursorFilter(id) {
  return { _id: { $lt: String(id) } };
}

/**
 * Shape one page from an over-fetched document list (limit + 1).
 * Only the first `limit` rows are returned; no silent truncation is implied
 * because `hasMore` and `nextCursor` describe the remainder.
 *
 * @param {Array<{_id?: unknown}>} docs
 * @param {number} limit
 * @returns {{items: Array<object>, hasMore: boolean, nextCursor: string|null}}
 */
export function buildStationPage(docs, limit) {
  const list = Array.isArray(docs) ? docs : [];
  const safeLimit =
    Number.isInteger(limit) && limit > 0 ? limit : STATION_PAGE_LIMIT_DEFAULT;
  const hasMore = list.length > safeLimit;
  const items = hasMore ? list.slice(0, safeLimit) : list;
  const last = items.length ? items[items.length - 1] : null;
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? encodeStationCursor(last._id) : null,
  };
}

function compareIdDesc(a, b) {
  const left = String(a ?? "").toLowerCase();
  const right = String(b ?? "").toLowerCase();
  return left < right ? 1 : left > right ? -1 : 0;
}

/**
 * In-memory descending-id pagination for a bounded, already-filtered set
 * (used by the station MenuItem catalog, whose station resolution is applied
 * in JS with the canonical resolver before paging).
 *
 * @param {Array<{_id?: unknown}>} items
 * @param {{cursorId?: string|null, limit?: number}} options
 * @returns {{items: Array<object>, hasMore: boolean, nextCursor: string|null}}
 */
export function pageByIdDesc(items, { cursorId = null, limit } = {}) {
  const safeLimit =
    Number.isInteger(limit) && limit > 0 ? limit : STATION_PAGE_LIMIT_DEFAULT;
  const cursor = cursorId ? String(cursorId).toLowerCase() : null;
  const sorted = (Array.isArray(items) ? items.slice() : []).sort((a, b) =>
    compareIdDesc(a?._id, b?._id)
  );
  const remaining = cursor
    ? sorted.filter((item) => String(item?._id ?? "").toLowerCase() < cursor)
    : sorted;
  // Over-fetch by one so buildStationPage can report hasMore correctly.
  return buildStationPage(remaining.slice(0, safeLimit + 1), safeLimit);
}
