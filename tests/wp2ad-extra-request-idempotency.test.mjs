// BONO WP-2AD-EXTRA-REQUEST-IDEMPOTENCY — Per-Extra At-Most-Once Regression Suite
//
// DB-FREE ONLY. Tests validateOrderStatusUpdate + editOrderItems using an
// in-memory transactional connection stub. Does not prove real MongoDB
// nested-array $nin query execution or live concurrent replica-set races.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";
import { validateOrderStatusUpdate } from "../lib/validate.js";
import { buildReport } from "../lib/analytics.js";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));
const { editOrderItems } = await import("../lib/orderService.js");

const ORDER_ID = "507f1f77bcf86cd799439201";
const LINE_1_ID = "507f1f77bcf86cd799439202";
const LINE_2_ID = "507f1f77bcf86cd799439203";
const MENU_1_ID = "507f1f77bcf86cd799439204";
const MENU_2_ID = "507f1f77bcf86cd799439205";
const WAITER_ID = "507f1f77bcf86cd799439206";

const EXTRA_CHEESE_ID = "507f1f77bcf86cd799439211";
const EXTRA_SPICE_ID = "507f1f77bcf86cd799439212";
const INV_CHEESE_ID = "507f1f77bcf86cd799439221";
const INV_SPICE_ID = "507f1f77bcf86cd799439222";

function clonePlain(val) {
  return val == null ? val : JSON.parse(JSON.stringify(val));
}

function makeInitialOrder(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(ORDER_ID),
    orderNumber: "ORD-2001",
    tableNumber: 7,
    waiterId: new mongoose.Types.ObjectId(WAITER_ID),
    waiterName: "Abel",
    status: "PENDING",
    station: "KITCHEN",
    items: [
      {
        lineId: new mongoose.Types.ObjectId(LINE_1_ID),
        itemId: new mongoose.Types.ObjectId(MENU_1_ID),
        name: "Catalog Burger",
        price: 250,
        quantity: 1,
        type: "FOOD",
        station: "KITCHEN",
        inventoryPolicySnapshot: "UNTRACKED",
        cancelled: false,
        components: [],
      },
      {
        lineId: new mongoose.Types.ObjectId(LINE_2_ID),
        itemId: new mongoose.Types.ObjectId(MENU_2_ID),
        name: "Catalog Pasta",
        price: 200,
        quantity: 1,
        type: "FOOD",
        station: "KITCHEN",
        inventoryPolicySnapshot: "UNTRACKED",
        cancelled: false,
        components: [],
      },
    ],
    totalAmount: 450,
    ...overrides,
  };
}

function makeIdemConn({
  order = makeInitialOrder(),
  simulateConcurrentWinnerOnUpdate = null,
} = {}) {
  let orderDoc = clonePlain(order);
  let invDocs = [
    { _id: INV_CHEESE_ID, name: "Cheese", unit: "kg", cost: 400, currentStock: 10, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
    { _id: INV_SPICE_ID, name: "Spice", unit: "g", cost: 0.5, currentStock: 500, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
  ];
  const extras = [
    { _id: EXTRA_CHEESE_ID, name: "Extra Cheese", category: "KITCHEN", inventoryItemId: INV_CHEESE_ID, isAvailable: true },
    { _id: EXTRA_SPICE_ID, name: "Extra Spice", category: "KITCHEN", inventoryItemId: INV_SPICE_ID, isAvailable: true },
  ];
  let reservationDoc = null;
  let startSessionCount = 0;
  let orderUpdateCount = 0;
  let reservationWriteCount = 0;
  let inventoryWriteCount = 0;
  let txSnapshot = null;

  const conn = {
    async startSession() {
      startSessionCount += 1;
      return {
        id: `SESS-${startSessionCount}`,
        startTransaction() {
          txSnapshot = {
            orderDoc: clonePlain(orderDoc),
            invDocs: clonePlain(invDocs),
            reservationDoc: clonePlain(reservationDoc),
          };
        },
        async commitTransaction() {
          txSnapshot = null;
        },
        async abortTransaction() {
          if (txSnapshot) {
            orderDoc = txSnapshot.orderDoc;
            invDocs = txSnapshot.invDocs;
            reservationDoc = txSnapshot.reservationDoc;
            txSnapshot = null;
          }
        },
        async endSession() {},
      };
    },
    models: {},
    model(name) {
      if (!this.models[name]) throw new Error(`Unexpected model ${name}`);
      return this.models[name];
    },
  };

  const Order = {
    findOne() {
      const chain = {
        select() { return chain; },
        lean: async () => clonePlain(orderDoc),
      };
      return chain;
    },
    async findOneAndUpdate(filter, update) {
      orderUpdateCount += 1;
      if (typeof simulateConcurrentWinnerOnUpdate === "function") {
        const winnerOrder = simulateConcurrentWinnerOnUpdate(orderDoc, filter);
        if (winnerOrder) {
          orderDoc = clonePlain(winnerOrder);
          if (txSnapshot) txSnapshot.orderDoc = clonePlain(winnerOrder);
          return null;
        }
      }
      if (filter?.status && orderDoc.status !== filter.status) return null;
      if (filter?.waiterId && String(orderDoc.waiterId) !== String(filter.waiterId)) return null;
      const ninIds = filter?.["items.components.clientRequestId"]?.$nin;
      if (Array.isArray(ninIds) && ninIds.length > 0) {
        const existingIds = new Set();
        for (const it of orderDoc.items || []) {
          for (const c of it.components || []) {
            if (c?.clientRequestId) existingIds.add(String(c.clientRequestId));
          }
        }
        if (ninIds.some((id) => existingIds.has(String(id)))) {
          return null;
        }
      }
      if (update?.$set) {
        orderDoc = { ...orderDoc, ...clonePlain(update.$set) };
      }
      return clonePlain(orderDoc);
    },
  };

  const ExtraItem = {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      return {
        select() {
          return { lean: async () => extras.filter((e) => ids.includes(String(e._id))) };
        },
      };
    },
  };

  const InventoryItem = {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      const chain = {
        select() { return chain; },
        session() { return chain; },
        lean: async () => invDocs.filter((i) => ids.includes(String(i._id))).map((d) => ({ ...d })),
      };
      return chain;
    },
    findById(id) {
      const doc = invDocs.find((i) => String(i._id) === String(id)) || null;
      return {
        session: async () => (doc ? { ...doc } : null),
        lean: async () => (doc ? { ...doc } : null),
      };
    },
    async updateOne(filter, update) {
      inventoryWriteCount += 1;
      const doc = invDocs.find((i) => String(i._id) === String(filter?._id));
      if (!doc) return { modifiedCount: 0 };
      const delta = Number(update?.$inc?.reservedStock || 0);
      const nextReserved = Math.round(((Number(doc.reservedStock) || 0) + delta) * 1000) / 1000;
      if (delta > 0 && (Number(doc.currentStock) || 0) - (Number(doc.reservedStock) || 0) + 1e-9 < delta) {
        return { modifiedCount: 0 };
      }
      doc.reservedStock = Math.max(0, nextReserved);
      return { modifiedCount: 1 };
    },
  };

  const InventoryReservation = {
    findOne() {
      return {
        session() { return { lean: async () => (reservationDoc ? clonePlain(reservationDoc) : null) }; },
        lean: async () => (reservationDoc ? clonePlain(reservationDoc) : null),
      };
    },
    async create(docs) {
      reservationWriteCount += 1;
      const arr = Array.isArray(docs) ? docs : [docs];
      const rec = {
        ...clonePlain(arr[0]),
        _id: new mongoose.Types.ObjectId().toString(),
        reservationRevision: 1,
      };
      reservationDoc = clonePlain(rec);
      return [{ ...rec, toObject() { return clonePlain(rec); } }];
    },
    findOneAndUpdate(filter, update) {
      reservationWriteCount += 1;
      if (!reservationDoc) return { lean: async () => null };
      if (update?.$set) reservationDoc = { ...reservationDoc, ...clonePlain(update.$set) };
      if (update?.$inc?.reservationRevision) {
        reservationDoc.reservationRevision = (reservationDoc.reservationRevision || 1) + update.$inc.reservationRevision;
      }
      if (update?.$push?.operations?.$each) {
        reservationDoc.operations = [
          ...(reservationDoc.operations || []),
          ...clonePlain(update.$push.operations.$each),
        ];
      }
      return { lean: async () => clonePlain(reservationDoc) };
    },
  };

  conn.models = { Order, ExtraItem, InventoryItem, InventoryReservation };

  return {
    conn,
    getOrder: () => orderDoc,
    getInventory: (id) => invDocs.find((i) => String(i._id) === String(id)),
    getStats: () => ({ startSessionCount, orderUpdateCount, reservationWriteCount, inventoryWriteCount }),
  };
}

describe("WP-2AD-EXTRA-REQUEST-IDEMPOTENCY — Per-Extra At-Most-Once", () => {
  test("1, 2, 13 & 14. First request persists Extra with clientRequestId; exact replay returns existing Order with zero writes or reservations", async () => {
    const ctx = makeIdemConn();
    const change = {
      op: "extra",
      lineId: LINE_1_ID,
      extraItemId: EXTRA_CHEESE_ID,
      quantity: 100,
      unitPrice: 30,
      requestId: "req-extra-1",
    };

    const first = await editOrderItems(ctx.conn, ORDER_ID, [change], { staffId: WAITER_ID, staffRole: "WAITER" });
    assert.equal(first.items[0].components.length, 1);
    assert.equal(first.items[0].components[0].clientRequestId, "req-extra-1");
    assert.equal(first.totalAmount, 480);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0.1);

    const statsBeforeReplay = ctx.getStats();
    assert.equal(statsBeforeReplay.startSessionCount, 1);

    const replay = await editOrderItems(ctx.conn, ORDER_ID, [change], { staffId: WAITER_ID, staffRole: "WAITER" });
    assert.equal(replay.items[0].components.length, 1);
    assert.equal(replay.totalAmount, 480);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0.1);
    assert.deepEqual(ctx.getStats(), statsBeforeReplay);
  });

  test("3, 4, 5 & 6. Reusing requestId with changed lineId, extraItemId, quantity, or unitPrice returns 409 IDEMPOTENCY_CONFLICT", async () => {
    const ctx = makeIdemConn();
    await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-conflict" }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );

    const mutations = [
      { lineId: LINE_2_ID },
      { extraItemId: EXTRA_SPICE_ID },
      { quantity: 150 },
      { unitPrice: 35 },
    ];
    for (const override of mutations) {
      await assert.rejects(
        () =>
          editOrderItems(
            ctx.conn,
            ORDER_ID,
            [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-conflict", ...override }],
            { staffId: WAITER_ID, staffRole: "WAITER" }
          ),
        (err) => err?.status === 409 && err?.code === "IDEMPOTENCY_CONFLICT"
      );
    }
    assert.equal(ctx.getOrder().items[0].components.length, 1);
  });

  test("7 & 8. New requestId permits intentional second Extra; legacy requests without requestId continue to work", async () => {
    const ctx = makeIdemConn();
    await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-a" }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-b" }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    const legacy = await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 50, unitPrice: 15 }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(legacy.items[0].components.length, 3);
    assert.equal(legacy.items[0].components[2].clientRequestId, undefined);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0.25);
  });

  test("9. Malformed requestIds are rejected at both HTTP validation and service boundaries", async () => {
    for (const badId of ["", "   ", null, 123, {}, "a".repeat(65), "bad space", "$ne", "<script>"]) {
      const v = validateOrderStatusUpdate({
        action: "EDIT_ITEMS",
        changes: [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 10, unitPrice: 5, requestId: badId }],
      });
      assert.equal(v.ok, undefined, `Expected validateOrderStatusUpdate to reject requestId=${String(badId)}`);

      const ctx = makeIdemConn();
      await assert.rejects(
        () =>
          editOrderItems(
            ctx.conn,
            ORDER_ID,
            [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 10, unitPrice: 5, requestId: badId }],
            { staffId: WAITER_ID, staffRole: "WAITER" }
          ),
        /requestId/i
      );
    }
  });

  test("10. Multiple Extra operations in one PATCH are independently deduplicated", async () => {
    const ctx = makeIdemConn();
    await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [
        { op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-m1" },
        { op: "extra", lineId: LINE_2_ID, extraItemId: EXTRA_SPICE_ID, quantity: 20, unitPrice: 10, requestId: "req-m2" },
      ],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );

    const second = await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [
        { op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-m1" },
        { op: "extra", lineId: LINE_2_ID, extraItemId: EXTRA_SPICE_ID, quantity: 50, unitPrice: 20, requestId: "req-m3" },
      ],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(second.items[0].components.length, 1);
    assert.equal(second.items[1].components.length, 2);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0.1);
    assert.equal(ctx.getInventory(INV_SPICE_ID).reservedStock, 70);
  });

  test("11. Mixed PATCH replay does not suppress unrelated unapplied operations", async () => {
    const ctx = makeIdemConn();
    await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-mix1" }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );

    const mixed = await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [
        { op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-mix1" },
        { op: "setQty", lineId: LINE_1_ID, quantity: 2 },
        { op: "note", lineId: LINE_1_ID, note: "Extra hot" },
      ],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(mixed.items[0].quantity, 2);
    assert.equal(mixed.items[0].components.length, 2);
    assert.equal(mixed.items[0].components[1].kind, "NOTE");
    // 2 * 250 + 200 + 30 = 730
    assert.equal(mixed.totalAmount, 730);
  });

  test("12. Concurrent CAS miss triggers authoritative re-read and replays matching winner or throws 409 on mismatch", async () => {
    // Matching winner
    const ctxMatch = makeIdemConn({
      simulateConcurrentWinnerOnUpdate: (doc) => {
        const next = clonePlain(doc);
        next.items[0].components.push({
          componentId: new mongoose.Types.ObjectId().toString(),
          kind: "PRICED_COMPONENT",
          extraItemId: EXTRA_CHEESE_ID,
          waiterQuantity: 100,
          quantity: 1,
          unitPrice: 30,
          lineSum: 30,
          clientRequestId: "req-race-1",
        });
        next.totalAmount = 480;
        return next;
      },
    });
    const replayed = await editOrderItems(
      ctxMatch.conn,
      ORDER_ID,
      [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-race-1" }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(replayed.totalAmount, 480);
    assert.equal(ctxMatch.getStats().reservationWriteCount, 0);

    // Mismatched winner
    const ctxMismatch = makeIdemConn({
      simulateConcurrentWinnerOnUpdate: (doc) => {
        const next = clonePlain(doc);
        next.items[0].components.push({
          componentId: new mongoose.Types.ObjectId().toString(),
          kind: "PRICED_COMPONENT",
          extraItemId: EXTRA_CHEESE_ID,
          waiterQuantity: 50,
          quantity: 1,
          unitPrice: 20,
          lineSum: 20,
          clientRequestId: "req-race-2",
        });
        return next;
      },
    });
    await assert.rejects(
      () =>
        editOrderItems(
          ctxMismatch.conn,
          ORDER_ID,
          [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30, requestId: "req-race-2" }],
          { staffId: WAITER_ID, staffRole: "WAITER" }
        ),
      (err) => err?.status === 409 && err?.code === "IDEMPOTENCY_CONFLICT"
    );
    assert.equal(ctxMismatch.getStats().reservationWriteCount, 0);
  });

  test("15 & 16. Manager report aggregation and historical legacy snapshots remain unchanged", async () => {
    const legacyOrder = makeInitialOrder({
      items: [
        {
          ...makeInitialOrder().items[0],
          components: [
            {
              componentId: new mongoose.Types.ObjectId(),
              kind: "PRICED_COMPONENT",
              name: "Legacy Cheese",
              quantity: 1,
              unitPrice: 30,
              lineSum: 30,
              extraItemId: new mongoose.Types.ObjectId(EXTRA_CHEESE_ID),
              inventoryItemId: new mongoose.Types.ObjectId(INV_CHEESE_ID),
              stockQuantity: 0.1,
              stockUnit: "kg",
              waiterQuantity: 100,
              waiterUnit: "g",
            },
          ],
        },
      ],
      totalAmount: 280,
    });
    const ctx = makeIdemConn({ order: legacyOrder });
    const updated = await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [{ op: "note", lineId: LINE_1_ID, note: "No salt" }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(updated.items[0].components[0].clientRequestId, undefined);
    assert.equal(updated.items[0].components[0].lineSum, 30);

    const now = new Date("2026-12-04T10:00:00.000Z");
    const from = new Date("2026-12-04T00:00:00.000Z");
    const to = new Date("2026-12-05T00:00:00.000Z");
    const report = buildReport(
      [{ ...updated, status: "PAID", createdAt: now }],
      from,
      to,
      "daily"
    );
    assert.equal(report.kpis.revenue, 280);
  });
});
