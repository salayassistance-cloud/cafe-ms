// tests/wp2i-station-pagination.test.mjs — WP-2I cursor pagination contract
//
// DB-free. Verifies deterministic id-descending ordering, opaque cursor
// round-trip, bounded page sizes, stable continuation (no duplicates/omissions
// under normal traversal), empty pages, and safe invalid-input failure.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

const {
  STATION_PAGE_LIMIT_DEFAULT,
  STATION_PAGE_LIMIT_MAX,
  parseStationPageLimit,
  encodeStationCursor,
  decodeStationCursor,
  buildIdCursorFilter,
  buildStationPage,
  pageByIdDesc,
} = await import("../lib/stationPagination.js");

function oid(n) {
  return String(n).padStart(24, "0");
}

function docs(...ids) {
  return ids.map((id) => ({ _id: id }));
}

describe("WP-2I station pagination", () => {
  test("default, minimum and maximum page sizes are accepted", () => {
    assert.deepEqual(parseStationPageLimit(null), {
      ok: true,
      limit: STATION_PAGE_LIMIT_DEFAULT,
    });
    assert.deepEqual(parseStationPageLimit(""), {
      ok: true,
      limit: STATION_PAGE_LIMIT_DEFAULT,
    });
    assert.deepEqual(parseStationPageLimit("1"), { ok: true, limit: 1 });
    assert.deepEqual(parseStationPageLimit(String(STATION_PAGE_LIMIT_MAX)), {
      ok: true,
      limit: STATION_PAGE_LIMIT_MAX,
    });
  });

  test("zero, oversized, fractional and non-numeric limits fail closed", () => {
    for (const raw of ["0", String(STATION_PAGE_LIMIT_MAX + 1), "10.5", "abc", "-1", "1e3", " "]) {
      const result = parseStationPageLimit(raw);
      if (String(raw).trim() === "") {
        assert.equal(result.ok, true);
      } else {
        assert.equal(result.ok, false, `limit ${raw}`);
        assert.equal(result.code, "INVALID_LIMIT");
      }
    }
  });

  test("cursor round-trips and keeps the ObjectId identity", () => {
    const id = oid(42);
    const cursor = encodeStationCursor(id);
    assert.equal(typeof cursor, "string");
    assert.deepEqual(decodeStationCursor(cursor), { ok: true, id });
  });

  test("invalid cursor input fails safely", () => {
    for (const raw of [
      "not-base64",
      Buffer.from("short", "utf8").toString("base64url"),
      Buffer.from("z".repeat(24), "utf8").toString("base64url"),
      "a".repeat(300),
    ]) {
      const result = decodeStationCursor(raw);
      assert.equal(result.ok, false, `cursor ${raw.slice(0, 12)}`);
      assert.equal(result.code, "INVALID_CURSOR");
    }
    assert.deepEqual(decodeStationCursor(null), { ok: true, id: null });
    assert.deepEqual(decodeStationCursor(""), { ok: true, id: null });
  });

  test("cursor predicate is an id-descending continuation", () => {
    assert.deepEqual(buildIdCursorFilter(oid(7)), { _id: { $lt: oid(7) } });
  });

  test("buildStationPage reports hasMore and a next cursor from over-fetch", () => {
    const page = buildStationPage(docs(oid(9), oid(8), oid(7)), 2);
    assert.deepEqual(page.items.map((d) => d._id), [oid(9), oid(8)]);
    assert.equal(page.hasMore, true);
    assert.equal(decodeStationCursor(page.nextCursor).id, oid(8));
  });

  test("a full final page has no next cursor", () => {
    const page = buildStationPage(docs(oid(9), oid(8)), 2);
    assert.equal(page.items.length, 2);
    assert.equal(page.hasMore, false);
    assert.equal(page.nextCursor, null);
  });

  test("empty result yields an empty page with no cursor", () => {
    const page = buildStationPage([], 10);
    assert.deepEqual(page.items, []);
    assert.equal(page.hasMore, false);
    assert.equal(page.nextCursor, null);
  });

  test("normal traversal returns every id exactly once (no duplicates/omissions)", () => {
    const all = docs(
      oid(9),
      oid(8),
      oid(7),
      oid(6),
      oid(5),
      oid(4),
      oid(3),
      oid(2),
      oid(1)
    );
    const collected = [];
    let cursorId = null;
    let guard = 0;

    while (guard < 20) {
      guard += 1;
      const page = pageByIdDesc(all, { cursorId, limit: 2 });
      collected.push(...page.items.map((item) => item._id));
      if (!page.hasMore) break;
      cursorId = decodeStationCursor(page.nextCursor).id;
    }

    assert.deepEqual(collected, all.map((d) => d._id));
    assert.equal(new Set(collected).size, collected.length);
    assert.equal(collected.length, all.length);
  });

  test("ordering is deterministic and tie-broken by unique _id", () => {
    const input = docs(oid(3), oid(9), oid(1), oid(7), oid(5));
    const first = pageByIdDesc(input, { limit: 10 }).items.map((d) => d._id);
    const shuffled = [...input].reverse();
    const second = pageByIdDesc(shuffled, { limit: 10 }).items.map((d) => d._id);
    assert.deepEqual(first, [oid(9), oid(7), oid(5), oid(3), oid(1)]);
    assert.deepEqual(second, first);
  });

  test("a cursor past the end returns an empty page", () => {
    const page = pageByIdDesc(docs(oid(3), oid(2)), {
      cursorId: oid(1),
      limit: 5,
    });
    assert.deepEqual(page.items, []);
    assert.equal(page.hasMore, false);
  });

  test("page size is enforced by slicing the remaining set", () => {
    const all = docs(oid(5), oid(4), oid(3), oid(2), oid(1));
    const page = pageByIdDesc(all, { limit: 2 });
    assert.equal(page.items.length, 2);
    assert.equal(page.hasMore, true);
  });

  test("station filtering before paging cannot leak another group across pages", () => {
    const mixed = [
      { _id: oid(9), stockGroup: "BARISTA" },
      { _id: oid(8), stockGroup: "KITCHEN" },
      { _id: oid(7), stockGroup: "BARISTA" },
      { _id: oid(6), stockGroup: "KITCHEN" },
      { _id: oid(5), stockGroup: "BARISTA" },
    ];
    const kitchen = mixed.filter((item) => item.stockGroup === "KITCHEN");

    let cursorId = null;
    const seen = [];
    for (let i = 0; i < 5; i += 1) {
      const page = pageByIdDesc(kitchen, { cursorId, limit: 1 });
      seen.push(...page.items);
      if (!page.hasMore) break;
      cursorId = decodeStationCursor(page.nextCursor).id;
    }

    assert.deepEqual(seen.map((item) => item._id), [oid(8), oid(6)]);
    assert.equal(seen.every((item) => item.stockGroup === "KITCHEN"), true);
  });
});
