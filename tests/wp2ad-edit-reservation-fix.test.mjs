// BONO WP-2AD-EDIT-RESERVATION-ATOMIC-TX — Shared Transaction Regression Suite
//
// DB-FREE ONLY. Uses an in-memory transactional connection stub that snapshots
// and rolls back Order, InventoryReservation, InventoryItem, and MenuItem state
// on session.abortTransaction() and records every session reference passed to
// DB operations. Does not prove real MongoDB replica-set ACID behavior.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";
import { buildReport } from "../lib/analytics.js";
import { versionMatches } from "./helpers/policy-version-fakes.mjs";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));
const { editOrderItems } = await import("../lib/orderService.js");
const { reconcileOrderInventory, ensureOrderInventoryReservation } = await import("../lib/inventoryReservationService.js");
const { assertExtraStockReserved } = await import("../lib/extraItemService.js");

const ORDER_ID = "507f1f77bcf86cd799439101";
const LINE_1_ID = "507f1f77bcf86cd799439102";
const MENU_ID = "507f1f77bcf86cd799439103";
const MENU_ADD_ID = "507f1f77bcf86cd799439105";
const WAITER_ID = "507f1f77bcf86cd799439104";

const EXTRA_CHEESE_ID = "507f1f77bcf86cd799439111";
const EXTRA_SPICE_ID = "507f1f77bcf86cd799439112";
const INV_CHEESE_ID = "507f1f77bcf86cd799439121";
const INV_SPICE_ID = "507f1f77bcf86cd799439122";

function clonePlain(val) {
  return val == null ? val : JSON.parse(JSON.stringify(val));
}

function makeInitialOrder(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(ORDER_ID),
    orderNumber: "ORD-1001",
    tableNumber: 5,
    waiterId: new mongoose.Types.ObjectId(WAITER_ID),
    waiterName: "Abel",
    status: "PENDING",
    station: "KITCHEN",
    items: [
      {
        lineId: new mongoose.Types.ObjectId(LINE_1_ID),
        itemId: new mongoose.Types.ObjectId(MENU_ID),
        name: "Catalog Burger",
        price: 250,
        quantity: 1,
        type: "FOOD",
        station: "KITCHEN",
        inventoryPolicySnapshot: "UNTRACKED",
        cancelled: false,
        components: [],
      },
    ],
    totalAmount: 250,
    ...overrides,
  };
}

function makeEditConn({
  order = makeInitialOrder(),
  inventory = [
    { _id: INV_CHEESE_ID, name: "Cheese", unit: "kg", cost: 400, currentStock: 10, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
    { _id: INV_SPICE_ID, name: "Spice", unit: "g", cost: 0.5, currentStock: 100, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
  ],
  extras = [
    { _id: EXTRA_CHEESE_ID, name: "Extra Cheese", category: "KITCHEN", inventoryItemId: INV_CHEESE_ID, isAvailable: true },
    { _id: EXTRA_SPICE_ID, name: "Extra Spice", category: "KITCHEN", inventoryItemId: INV_SPICE_ID, isAvailable: true },
  ],
  menuItems = [
    {
      _id: MENU_ADD_ID,
      name: { en: "Catalog Tea" },
      price: 40,
      categoryType: "DRINK",
      station: "BARISTA",
      targetStation: "BARISTA",
      isAvailable: true,
      inventoryPolicy: "UNTRACKED",
      policyVersion: 1,
    },
  ],
  initialReservation = null,
  failReservationReconcile = false,
  failOrderUpdateCount = 0,
  forceOrderLockedOnUpdate = false,
  commitError = null,
} = {}) {
  let orderDoc = clonePlain(order);
  let invDocs = inventory.map((d) => ({ ...d }));
  let reservationDoc = initialReservation ? clonePlain(initialReservation) : null;
  let menuDocs = menuItems.map((m) => clonePlain(m));
  let updateAttempts = 0;

  let startSessionCount = 0;
  let commitCount = 0;
  let abortCount = 0;
  const sessionsSeen = {
    orderUpdate: [],
    reservationRead: [],
    reservationWrite: [],
    inventoryRead: [],
    inventoryWrite: [],
    menuVersionBump: [],
  };

  let txSnapshot = null;

  const conn = {
    async startSession() {
      startSessionCount += 1;
      const sessionObj = {
        id: `SESSION-${startSessionCount}`,
        startTransaction() {
          txSnapshot = {
            orderDoc: clonePlain(orderDoc),
            invDocs: clonePlain(invDocs),
            reservationDoc: clonePlain(reservationDoc),
            menuDocs: clonePlain(menuDocs),
          };
        },
        async commitTransaction() {
          if (commitError) throw commitError;
          commitCount += 1;
          txSnapshot = null;
        },
        async abortTransaction() {
          abortCount += 1;
          if (txSnapshot) {
            orderDoc = txSnapshot.orderDoc;
            invDocs = txSnapshot.invDocs;
            reservationDoc = txSnapshot.reservationDoc;
            menuDocs = txSnapshot.menuDocs;
            txSnapshot = null;
          }
        },
        async endSession() {},
      };
      return sessionObj;
    },
    models: {},
    model(name) {
      if (!this.models[name]) throw new Error(`Unexpected model ${name}`);
      return this.models[name];
    },
  };

  const Order = {
    findOne() {
      const selectChain = {
        select() { return selectChain; },
        lean: async () => clonePlain(orderDoc),
      };
      return selectChain;
    },
    async findOneAndUpdate(filter, update, opts = {}) {
      sessionsSeen.orderUpdate.push(opts?.session || null);
      updateAttempts += 1;
      if (forceOrderLockedOnUpdate) {
        orderDoc.status = "PREPARING";
        return null;
      }
      if (updateAttempts <= failOrderUpdateCount) {
        return null;
      }
      if (filter?.status && orderDoc.status !== filter.status) return null;
      if (filter?.waiterId && String(orderDoc.waiterId) !== String(filter.waiterId)) return null;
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
      let sess = null;
      const chain = {
        select() { return chain; },
        session(s) { sess = s || null; return chain; },
        lean: async () => {
          if (sess) sessionsSeen.inventoryRead.push(sess);
          return invDocs.filter((i) => ids.includes(String(i._id))).map((d) => ({ ...d }));
        },
      };
      return chain;
    },
    findById(id) {
      const doc = invDocs.find((i) => String(i._id) === String(id)) || null;
      return {
        session: async (s) => {
          sessionsSeen.inventoryRead.push(s || null);
          return doc ? { ...doc } : null;
        },
        lean: async () => (doc ? { ...doc } : null),
      };
    },
    async updateOne(filter, update, opts = {}) {
      sessionsSeen.inventoryWrite.push(opts?.session || null);
      const doc = invDocs.find((i) => String(i._id) === String(filter?._id));
      if (!doc) return { modifiedCount: 0 };
      const delta = Number(update?.$inc?.reservedStock || 0);
      const nextReserved = Math.round(((Number(doc.reservedStock) || 0) + delta) * 1000) / 1000;
      if (delta > 0 && (Number(doc.currentStock) || 0) - (Number(doc.reservedStock) || 0) + 1e-9 < delta) {
        return { modifiedCount: 0 };
      }
      if (nextReserved < -1e-9) {
        return { modifiedCount: 0 };
      }
      doc.reservedStock = Math.max(0, nextReserved);
      return { modifiedCount: 1 };
    },
  };

  const InventoryReservation = {
    findOne() {
      if (failReservationReconcile) {
        throw new Error("Reservation store unavailable");
      }
      let sess = null;
      return {
        session(s) { sess = s || null; return this; },
        lean: async () => {
          sessionsSeen.reservationRead.push(sess);
          return reservationDoc ? clonePlain(reservationDoc) : null;
        },
      };
    },
    async create(docs, opts = {}) {
      sessionsSeen.reservationWrite.push(opts?.session || null);
      const arr = Array.isArray(docs) ? docs : [docs];
      const rec = {
        ...clonePlain(arr[0]),
        _id: new mongoose.Types.ObjectId().toString(),
        reservationRevision: 1,
      };
      reservationDoc = clonePlain(rec);
      return [{ ...rec, toObject() { return clonePlain(rec); } }];
    },
    findOneAndUpdate(filter, update, opts = {}) {
      sessionsSeen.reservationWrite.push(opts?.session || null);
      if (failReservationReconcile) {
        throw new Error("Reservation reconciliation write failed");
      }
      if (!reservationDoc) return { lean: async () => null };
      if (filter?.reservationRevision != null && reservationDoc.reservationRevision !== filter.reservationRevision) {
        return { lean: async () => null };
      }
      if (update?.$set) {
        reservationDoc = { ...reservationDoc, ...clonePlain(update.$set) };
      }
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

  const MenuItem = {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      return {
        lean: async () => menuDocs.filter((m) => ids.includes(String(m._id))).map(clonePlain),
      };
    },
    findOneAndUpdate(filter, update, opts = {}) {
      sessionsSeen.menuVersionBump.push(opts?.session || null);
      const id = String(filter?._id || "");
      const doc = menuDocs.find((m) => String(m._id) === id);
      if (!doc) return { lean: async () => null };
      const expected = filter?.policyVersion;
      if (expected !== undefined && !versionMatches(doc.policyVersion, expected)) {
        return { lean: async () => null };
      }
      if (update?.$set) {
        Object.assign(doc, clonePlain(update.$set));
      }
      if (update?.$inc?.policyVersion) {
        doc.policyVersion = (doc.policyVersion || 0) + update.$inc.policyVersion;
      }
      return { lean: async () => clonePlain(doc) };
    },
  };

  conn.models = { Order, ExtraItem, InventoryItem, InventoryReservation, MenuItem };

  return {
    conn,
    getOrder: () => orderDoc,
    getInventory: (id) => invDocs.find((i) => String(i._id) === String(id)),
    getReservation: () => reservationDoc,
    getMenu: (id) => menuDocs.find((m) => String(m._id) === String(id)),
    getStats: () => ({ startSessionCount, commitCount, abortCount, sessionsSeen }),
  };
}

describe("WP-2AD-EDIT-RESERVATION-ATOMIC-TX — Shared Transaction", () => {
  test("1 & 6. Order update, reservation reconciliation, and assertion share exact same session with zero nested transactions", async () => {
    const ctx = makeEditConn();
    const updated = await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 150, unitPrice: 35 }],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(updated.totalAmount, 285);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0.15);

    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    assert.equal(stats.commitCount, 1);
    assert.equal(stats.abortCount, 0);

    const allSessions = [
      ...stats.sessionsSeen.orderUpdate,
      ...stats.sessionsSeen.reservationRead,
      ...stats.sessionsSeen.reservationWrite,
      ...stats.sessionsSeen.inventoryRead,
      ...stats.sessionsSeen.inventoryWrite,
    ];
    assert.ok(allSessions.length >= 5);
    for (const s of allSessions) {
      assert.ok(s && s.id === "SESSION-1", `Expected SESSION-1, got ${s?.id}`);
    }
  });

  test("2. Reservation failure aborts the shared transaction and leaves simulated Order, Reservation, and InventoryItem unchanged", async () => {
    const ctx = makeEditConn({ failReservationReconcile: true });
    await assert.rejects(
      () =>
        editOrderItems(
          ctx.conn,
          ORDER_ID,
          [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 50, unitPrice: 20 }],
          { staffId: WAITER_ID, staffRole: "WAITER" }
        ),
      /Reservation/i
    );
    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    assert.equal(stats.abortCount, 1);
    assert.equal(stats.commitCount, 0);
    assert.equal(ctx.getOrder().items[0].components.length, 0);
    assert.equal(ctx.getOrder().totalAmount, 250);
    assert.equal(ctx.getReservation(), null);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0);
  });

  test("3. assertExtraStockReserved failure aborts all simulated writes (no partial hold or Order update)", async () => {
    const ctx = makeEditConn({
      inventory: [
        { _id: INV_SPICE_ID, name: "Spice", unit: "g", cost: 0.5, currentStock: 40, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
      ],
    });
    await assert.rejects(
      () =>
        editOrderItems(
          ctx.conn,
          ORDER_ID,
          [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_SPICE_ID, quantity: 100, unitPrice: 15 }],
          { staffId: WAITER_ID, staffRole: "WAITER" }
        ),
      /Insufficient stock/i
    );
    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    assert.equal(stats.abortCount, 1);
    assert.equal(stats.commitCount, 0);
    assert.equal(ctx.getOrder().items[0].components.length, 0);
    assert.equal(ctx.getOrder().totalAmount, 250);
    assert.equal(ctx.getReservation(), null);
    assert.equal(ctx.getInventory(INV_SPICE_ID).reservedStock, 0);
  });

  test("4. Order PENDING/CAS conflict aborts before reservation mutation", async () => {
    const ctx = makeEditConn({ forceOrderLockedOnUpdate: true });
    await assert.rejects(
      () =>
        editOrderItems(
          ctx.conn,
          ORDER_ID,
          [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 25 }],
          { staffId: WAITER_ID, staffRole: "WAITER" }
        ),
      /Order changed during edit/i
    );
    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    assert.equal(stats.abortCount, 1);
    assert.equal(stats.sessionsSeen.reservationWrite.length, 0);
    assert.equal(stats.sessionsSeen.inventoryWrite.length, 0);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0);
  });

  test("5. UnknownTransactionCommitResult does not retry or invoke compensation", async () => {
    const unknownCommitErr = new Error("commit outcome unknown");
    unknownCommitErr.errorLabels = ["TransientTransactionError", "UnknownTransactionCommitResult"];
    const ctx = makeEditConn({ commitError: unknownCommitErr });
    await assert.rejects(
      () =>
        editOrderItems(
          ctx.conn,
          ORDER_ID,
          [{ op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 25 }],
          { staffId: WAITER_ID, staffRole: "WAITER" }
        ),
      /commit outcome unknown/i
    );
    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    assert.equal(stats.commitCount, 0);
    assert.equal(stats.abortCount, 1);
  });

  test("6b. Standalone ensureOrderInventoryReservation, reconcileOrderInventory, and assertExtraStockReserved honor caller session without nested transaction", async () => {
    const ctx = makeEditConn();
    const session = await ctx.conn.startSession();
    session.startTransaction();
    const orderWithExtra = makeInitialOrder({
      items: [
        {
          ...makeInitialOrder().items[0],
          components: [
            {
              componentId: new mongoose.Types.ObjectId(),
              kind: "PRICED_COMPONENT",
              name: "Cheese",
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
    });
    await ensureOrderInventoryReservation(ctx.conn, orderWithExtra, { session });
    await reconcileOrderInventory(ctx.conn, orderWithExtra, { session });
    await assertExtraStockReserved(ctx.conn, orderWithExtra, { session });
    await session.commitTransaction();

    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    for (const s of [...stats.sessionsSeen.reservationRead, ...stats.sessionsSeen.reservationWrite]) {
      assert.equal(s, session);
    }
  });

  test("7 & 8. Non-Extra edit behavior and existing Extra snapshots remain unchanged", async () => {
    const existingOrder = makeInitialOrder({
      items: [
        {
          ...makeInitialOrder().items[0],
          components: [
            {
              componentId: new mongoose.Types.ObjectId(),
              kind: "PRICED_COMPONENT",
              name: "Cheese",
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
    const ctx = makeEditConn({
      order: existingOrder,
      inventory: [
        { _id: INV_CHEESE_ID, name: "Cheese", unit: "kg", cost: 400, currentStock: 10, reservedStock: 0.1, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
      ],
    });
    const updated = await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [
        { op: "setQty", lineId: LINE_1_ID, quantity: 3 },
        { op: "note", lineId: LINE_1_ID, note: "Well done" },
      ],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(updated.items[0].quantity, 3);
    assert.equal(updated.items[0].components.length, 2);
    assert.equal(updated.items[0].components[0].stockQuantity, 0.1);
    assert.equal(updated.items[0].components[0].lineSum, 30);
    assert.equal(updated.items[0].components[1].kind, "NOTE");
    assert.equal(updated.totalAmount, 780);
  });

  test("9. Manager report aggregation keeps MenuItem and Extra totals summed together", () => {
    const now = new Date("2026-12-04T10:00:00.000Z");
    const from = new Date("2026-12-04T00:00:00.000Z");
    const to = new Date("2026-12-05T00:00:00.000Z");
    const paidOrder = {
      _id: ORDER_ID,
      status: "PAID",
      createdAt: now,
      totalAmount: 285,
      items: [
        {
          price: 250,
          quantity: 1,
          cancelled: false,
          components: [{ kind: "PRICED_COMPONENT", quantity: 1, unitPrice: 35, lineSum: 35 }],
        },
      ],
    };
    const report = buildReport([paidOrder], from, to, "daily");
    assert.equal(report.kpis.revenue, 285);
  });

  test("10. Policy-version bump + Extra addition share the same session", async () => {
    const ctx = makeEditConn();
    const updated = await editOrderItems(
      ctx.conn,
      ORDER_ID,
      [
        { op: "add", menuItemId: MENU_ADD_ID, quantity: 1 },
        { op: "extra", lineId: LINE_1_ID, extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 25 },
      ],
      { staffId: WAITER_ID, staffRole: "WAITER" }
    );
    assert.equal(updated.items.length, 2);
    assert.equal(updated.totalAmount, 315);
    assert.equal(ctx.getMenu(MENU_ADD_ID).policyVersion, 2);
    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    assert.equal(stats.sessionsSeen.menuVersionBump[0].id, "SESSION-1");
    assert.equal(stats.sessionsSeen.orderUpdate[0].id, "SESSION-1");
    assert.equal(stats.sessionsSeen.reservationWrite[0].id, "SESSION-1");
  });
});
