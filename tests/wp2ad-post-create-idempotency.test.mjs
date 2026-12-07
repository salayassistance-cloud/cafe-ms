// BONO WP-2AD-POST-CREATE-IDEMPOTENCY — Atomic Order Creation & Safe Retry Suite
//
// DB-FREE ONLY. Uses in-memory transactional stubs to simulate Order,
// InventoryReservation, InventoryItem, and MenuItem. Does not prove real
// MongoDB replica-set ACID behavior or live partial unique index E11000 races.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";
import { validateCreateOrderPayload } from "../lib/validate.js";
import { buildReport } from "../lib/analytics.js";
import {
  buildOrderExtraComponentPayload,
  createPendingOrderSubmission,
  isUncertainOrderSubmitError,
  resolveOrderSubmitErrorOutcome,
} from "../lib/waiterExtraHelpers.js";
import { versionMatches } from "./helpers/policy-version-fakes.mjs";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));
const { createOrder, computeCreateOrderFingerprint } = await import("../lib/orderService.js");
const { ensureOrderInventoryReservation } = await import("../lib/inventoryReservationService.js");

const WAITER_A = "507f1f77bcf86cd799439301";
const WAITER_B = "507f1f77bcf86cd799439302";
const MENU_ID = "507f1f77bcf86cd799439303";
const EXTRA_CHEESE_ID = "507f1f77bcf86cd799439311";
const INV_CHEESE_ID = "507f1f77bcf86cd799439321";

function clonePlain(val) {
  return val == null ? val : JSON.parse(JSON.stringify(val));
}

function makeCreateConn({
  inventory = [
    { _id: INV_CHEESE_ID, name: "Cheese", unit: "kg", cost: 400, currentStock: 10, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
  ],
  extras = [
    { _id: EXTRA_CHEESE_ID, name: "Extra Cheese", category: "KITCHEN", inventoryItemId: INV_CHEESE_ID, isAvailable: true },
  ],
  menuItems = [
    {
      _id: MENU_ID,
      name: { en: "Catalog Burger" },
      price: 250,
      categoryType: "FOOD",
      station: "KITCHEN",
      targetStation: "KITCHEN",
      isAvailable: true,
      inventoryPolicy: "UNTRACKED",
      policyVersion: 1,
    },
  ],
  simulateE11000WithWinner = null,
  failReservationCreate = false,
  failOrderSave = false,
  commitError = null,
} = {}) {
  let orders = [];
  let invDocs = inventory.map((d) => ({ ...d }));
  let reservations = [];
  let menuDocs = menuItems.map((m) => clonePlain(m));
  let startSessionCount = 0;
  let commitCount = 0;
  let abortCount = 0;
  let reservationReleaseCount = 0;
  const sessionsSeen = {
    orderSave: [],
    menuBump: [],
    reservationRead: [],
    reservationWrite: [],
    inventoryRead: [],
    inventoryWrite: [],
  };
  let txSnapshot = null;

  const conn = {
    async startSession() {
      startSessionCount += 1;
      return {
        id: `CREATE-SESS-${startSessionCount}`,
        startTransaction() {
          txSnapshot = {
            orders: clonePlain(orders),
            invDocs: clonePlain(invDocs),
            reservations: clonePlain(reservations),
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
            orders = txSnapshot.orders;
            invDocs = txSnapshot.invDocs;
            reservations = txSnapshot.reservations;
            menuDocs = txSnapshot.menuDocs;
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

  class FakeOrder {
    constructor(data) {
      Object.assign(this, data);
      this._id = new mongoose.Types.ObjectId();
    }
    async save(opts = {}) {
      sessionsSeen.orderSave.push(opts?.session || null);
      if (failOrderSave) throw new Error("Simulated order save failure");
      if (typeof simulateE11000WithWinner === "function") {
        const winner = simulateE11000WithWinner(this);
        if (winner) {
          orders.push(clonePlain(winner));
          if (txSnapshot) txSnapshot.orders.push(clonePlain(winner));
          const dupErr = new Error("E11000 duplicate key error");
          dupErr.code = 11000;
          throw dupErr;
        }
      }
      if (this.clientRequestId) {
        const dup = orders.find(
          (o) => String(o.waiterId || "") === String(this.waiterId || "") && o.clientRequestId === this.clientRequestId
        );
        if (dup) {
          const dupErr = new Error("E11000 duplicate key error");
          dupErr.code = 11000;
          throw dupErr;
        }
      }
      const plain = clonePlain(this);
      orders.push(plain);
      return this;
    }
  }
  FakeOrder.findOne = (filter) => ({
    lean: async () => {
      const match = orders.find((o) => {
        if (filter?.clientRequestId !== undefined) {
          return String(o.waiterId || "") === String(filter.waiterId || "") && o.clientRequestId === filter.clientRequestId;
        }
        return false;
      });
      return match ? clonePlain(match) : null;
    },
  });

  const MenuItem = {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      return { lean: async () => menuDocs.filter((m) => ids.includes(String(m._id))).map(clonePlain) };
    },
    findOneAndUpdate(filter, update, opts = {}) {
      sessionsSeen.menuBump.push(opts?.session || null);
      const doc = menuDocs.find((m) => String(m._id) === String(filter?._id || ""));
      if (!doc || (filter?.policyVersion !== undefined && !versionMatches(doc.policyVersion, filter.policyVersion))) {
        return { lean: async () => null };
      }
      if (update?.$set) Object.assign(doc, clonePlain(update.$set));
      return { lean: async () => clonePlain(doc) };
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
      if (delta < 0) reservationReleaseCount += 1;
      const nextReserved = Math.round(((Number(doc.reservedStock) || 0) + delta) * 1000) / 1000;
      if (delta > 0 && (Number(doc.currentStock) || 0) - (Number(doc.reservedStock) || 0) + 1e-9 < delta) {
        return { modifiedCount: 0 };
      }
      doc.reservedStock = Math.max(0, nextReserved);
      return { modifiedCount: 1 };
    },
  };

  const InventoryReservation = {
    findOne(filter) {
      let sess = null;
      return {
        session(s) { sess = s || null; return this; },
        lean: async () => {
          sessionsSeen.reservationRead.push(sess);
          const match = reservations.find((r) => String(r.orderId) === String(filter?.orderId)) || null;
          return match ? clonePlain(match) : null;
        },
      };
    },
    async create(docs, opts = {}) {
      if (failReservationCreate) throw new Error("Simulated reservation failure");
      sessionsSeen.reservationWrite.push(opts?.session || null);
      const arr = Array.isArray(docs) ? docs : [docs];
      const rec = { ...clonePlain(arr[0]), _id: new mongoose.Types.ObjectId().toString() };
      reservations.push(rec);
      return [{ ...rec, toObject() { return clonePlain(rec); } }];
    },
    findOneAndUpdate(filter, update, opts = {}) {
      sessionsSeen.reservationWrite.push(opts?.session || null);
      const existing = reservations.find((r) => String(r.orderId) === String(filter?.orderId));
      if (existing) return { lean: async () => clonePlain(existing) };
      const created = { ...clonePlain(update?.$setOnInsert || {}), _id: new mongoose.Types.ObjectId().toString() };
      reservations.push(created);
      return { lean: async () => clonePlain(created) };
    },
  };

  conn.models = { Order: FakeOrder, MenuItem, ExtraItem, InventoryItem, InventoryReservation };
  return {
    conn,
    getOrders: () => orders,
    getReservations: () => reservations,
    getInventory: (id) => invDocs.find((i) => String(i._id) === String(id)),
    getStats: () => ({ startSessionCount, commitCount, abortCount, reservationReleaseCount, sessionsSeen }),
  };
}

function validBody(overrides = {}) {
  return {
    tableNumber: 4,
    waiterId: WAITER_A,
    requestId: "post-req-1",
    items: [
      {
        itemId: MENU_ID,
        name: "Catalog Burger",
        price: 250,
        quantity: 1,
        type: "FOOD",
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, quantity: 100, unitPrice: 30 }],
      },
    ],
    ...overrides,
  };
}

describe("WP-2AD-POST-CREATE-IDEMPOTENCY — Validation & Fingerprint", () => {
  test("1 & 2. Valid requestId accepted; invalid or oversized requestId rejected", () => {
    const ok = validateCreateOrderPayload(validBody({ requestId: "req_abc-123:4" }));
    assert.equal(ok.ok, true);
    assert.equal(ok.data.requestId, "req_abc-123:4");

    for (const bad of ["", "   ", null, 42, {}, "x".repeat(65), "has space", "$gt", "<script>"]) {
      const res = validateCreateOrderPayload(validBody({ requestId: bad }));
      assert.equal(res.ok, undefined, `Expected rejection for requestId=${String(bad)}`);
    }
  });

  test("3, 4 & 5. Fingerprint is deterministic across key order, sensitive to business fields, and ignores client hash", () => {
    const fp1 = computeCreateOrderFingerprint({
      tableNumber: 4,
      paymentMethod: "NONE",
      items: [{ itemId: MENU_ID, quantity: 1, components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, waiterQuantity: 100, unitPrice: 30 }] }],
    });
    const fp2 = computeCreateOrderFingerprint({
      items: [{ components: [{ unitPrice: 30, waiterQuantity: 100, extraItemId: EXTRA_CHEESE_ID, kind: "PRICED_COMPONENT" }], quantity: 1, itemId: MENU_ID }],
      paymentMethod: "NONE",
      tableNumber: 4,
    });
    assert.equal(fp1, fp2);

    const diffQty = computeCreateOrderFingerprint({
      tableNumber: 4,
      paymentMethod: "NONE",
      items: [{ itemId: MENU_ID, quantity: 2, components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, waiterQuantity: 100, unitPrice: 30 }] }],
    });
    const diffExtraQty = computeCreateOrderFingerprint({
      tableNumber: 4,
      paymentMethod: "NONE",
      items: [{ itemId: MENU_ID, quantity: 1, components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, waiterQuantity: 150, unitPrice: 30 }] }],
    });
    const diffExtraPrice = computeCreateOrderFingerprint({
      tableNumber: 4,
      paymentMethod: "NONE",
      items: [{ itemId: MENU_ID, quantity: 1, components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, waiterQuantity: 100, unitPrice: 35 }] }],
    });
    const diffTable = computeCreateOrderFingerprint({
      tableNumber: 5,
      paymentMethod: "NONE",
      items: [{ itemId: MENU_ID, quantity: 1, components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, waiterQuantity: 100, unitPrice: 30 }] }],
    });
    assert.notEqual(fp1, diffQty);
    assert.notEqual(fp1, diffExtraQty);
    assert.notEqual(fp1, diffExtraPrice);
    assert.notEqual(fp1, diffTable);

    const validated = validateCreateOrderPayload(validBody({ clientRequestHash: "forged-hash" }));
    assert.equal("clientRequestHash" in validated.data, false);
  });
});

describe("WP-2AD-POST-CREATE-IDEMPOTENCY — Replay, Ownership & E11000", () => {
  test("6, 7 & 11. Exact replay returns existing Order with zero extra writes; same ID + different payload returns 409", async () => {
    const ctx = makeCreateConn();
    const v1 = validateCreateOrderPayload(validBody({ requestId: "req-post-1" }));
    const first = await createOrder(ctx.conn, v1.data);
    assert.equal(ctx.getOrders().length, 1);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0.1);

    const replay = await createOrder(ctx.conn, v1.data);
    assert.equal(String(replay._id), String(first._id));
    assert.equal(replay.orderNumber, first.orderNumber);
    assert.equal(ctx.getOrders().length, 1);
    assert.equal(ctx.getReservations().length, 1);
    assert.equal(ctx.getInventory(INV_CHEESE_ID).reservedStock, 0.1);

    const vMismatch = validateCreateOrderPayload(
      validBody({
        requestId: "req-post-1",
        items: [
          {
            itemId: MENU_ID,
            name: "Catalog Burger",
            price: 250,
            quantity: 1,
            type: "FOOD",
            components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, quantity: 150, unitPrice: 30 }],
          },
        ],
      })
    );
    await assert.rejects(
      () => createOrder(ctx.conn, vMismatch.data),
      (err) => err?.status === 409 && err?.code === "IDEMPOTENCY_CONFLICT"
    );
    assert.equal(ctx.getOrders().length, 1);
  });

  test("8 & 9. Different Waiter cannot replay another owner's Order; legacy request without requestId still works", async () => {
    const ctx = makeCreateConn();
    const orderA = await createOrder(ctx.conn, validateCreateOrderPayload(validBody({ waiterId: WAITER_A, requestId: "shared-id" })).data);
    const orderB = await createOrder(ctx.conn, validateCreateOrderPayload(validBody({ waiterId: WAITER_B, requestId: "shared-id" })).data);
    assert.notEqual(String(orderA._id), String(orderB._id));
    assert.equal(ctx.getOrders().length, 2);

    const legacy = await createOrder(ctx.conn, validateCreateOrderPayload(validBody({ requestId: undefined })).data);
    assert.equal(legacy.clientRequestId, null);
    assert.equal(ctx.getOrders().length, 3);
  });

  test("10. Duplicate-key E11000 resolution returns exact replay or 409 mismatch", async () => {
    const fp = computeCreateOrderFingerprint({
      tableNumber: 4,
      paymentMethod: "NONE",
      items: [{ itemId: MENU_ID, quantity: 1, components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_CHEESE_ID, waiterQuantity: 100, unitPrice: 30 }] }],
    });
    const ctxMatch = makeCreateConn({
      simulateE11000WithWinner: (doc) => ({
        ...clonePlain(doc),
        _id: new mongoose.Types.ObjectId().toString(),
        orderNumber: "ORD-WIN-1",
        clientRequestHash: fp,
      }),
    });
    const replayed = await createOrder(ctxMatch.conn, validateCreateOrderPayload(validBody({ requestId: "race-1" })).data);
    assert.equal(replayed.orderNumber, "ORD-WIN-1");
    assert.equal(ctxMatch.getInventory(INV_CHEESE_ID).reservedStock, 0);

    const ctxMismatch = makeCreateConn({
      simulateE11000WithWinner: (doc) => ({
        ...clonePlain(doc),
        _id: new mongoose.Types.ObjectId().toString(),
        orderNumber: "ORD-WIN-2",
        clientRequestHash: "different-hash",
      }),
    });
    await assert.rejects(
      () => createOrder(ctxMismatch.conn, validateCreateOrderPayload(validBody({ requestId: "race-2" })).data),
      (err) => err?.status === 409 && err?.code === "IDEMPOTENCY_CONFLICT"
    );
  });
});

describe("WP-2AD-POST-CREATE-IDEMPOTENCY — Shared Transaction", () => {
  test("12, 13 & 17. Order persistence, reservation, and assertion share exact same session with zero nested transactions", async () => {
    const ctx = makeCreateConn();
    await createOrder(ctx.conn, validateCreateOrderPayload(validBody({ requestId: "tx-1" })).data);
    const stats = ctx.getStats();
    assert.equal(stats.startSessionCount, 1);
    assert.equal(stats.commitCount, 1);
    assert.equal(stats.abortCount, 0);
    for (const s of [
      ...stats.sessionsSeen.orderSave,
      ...stats.sessionsSeen.menuBump,
      ...stats.sessionsSeen.reservationRead,
      ...stats.sessionsSeen.reservationWrite,
      ...stats.sessionsSeen.inventoryRead,
      ...stats.sessionsSeen.inventoryWrite,
    ]) {
      assert.equal(s?.id, "CREATE-SESS-1");
    }
  });

  test("14, 15 & 16. Reservation failure aborts Order; Order save failure leaves no reservation; UnknownTransactionCommitResult triggers no blind release", async () => {
    const ctxResFail = makeCreateConn({ failReservationCreate: true });
    await assert.rejects(() => createOrder(ctxResFail.conn, validateCreateOrderPayload(validBody({ requestId: "tx-fail-res" })).data));
    assert.equal(ctxResFail.getOrders().length, 0);
    assert.equal(ctxResFail.getReservations().length, 0);
    assert.equal(ctxResFail.getStats().abortCount, 1);

    const ctxOrderFail = makeCreateConn({ failOrderSave: true });
    await assert.rejects(() => createOrder(ctxOrderFail.conn, validateCreateOrderPayload(validBody({ requestId: "tx-fail-ord" })).data));
    assert.equal(ctxOrderFail.getOrders().length, 0);
    assert.equal(ctxOrderFail.getReservations().length, 0);

    const unknownErr = new Error("unknown commit");
    unknownErr.errorLabels = ["TransientTransactionError", "UnknownTransactionCommitResult"];
    const ctxUnknown = makeCreateConn({ commitError: unknownErr });
    await assert.rejects(() => createOrder(ctxUnknown.conn, validateCreateOrderPayload(validBody({ requestId: "tx-unknown" })).data));
    assert.equal(ctxUnknown.getStats().reservationReleaseCount, 0);
  });

  test("17b. ensureOrderInventoryReservation honors caller session without nested transaction", async () => {
    const ctx = makeCreateConn();
    const session = await ctx.conn.startSession();
    session.startTransaction();
    await ensureOrderInventoryReservation(ctx.conn, {
      _id: new mongoose.Types.ObjectId(),
      station: "KITCHEN",
      items: [{ inventoryPolicySnapshot: "UNTRACKED", components: [] }],
    }, { session });
    await session.commitTransaction();
    assert.equal(ctx.getStats().startSessionCount, 1);
  });
});

describe("WP-2AD-POST-CREATE-IDEMPOTENCY — Waiter UI Retry Lifecycle & Reporting", () => {
  test("18-25. Pending submission freezes payload, preserves requestId on uncertain errors, and guards conflicts", () => {
    const base = {
      tableNumber: 3,
      items: [{ itemId: MENU_ID, quantity: 1, components: [buildOrderExtraComponentPayload({ extraItemId: EXTRA_CHEESE_ID, quantity: 50, unitPrice: 20 })] }],
    };
    const sub1 = createPendingOrderSubmission(base);
    const sub2 = createPendingOrderSubmission(base);
    assert.ok(sub1.requestId);
    assert.notEqual(sub1.requestId, sub2.requestId);
    assert.equal(Object.isFrozen(sub1.payload), true);
    assert.throws(() => { sub1.payload.items[0].quantity = 9; }, TypeError);

    assert.equal(isUncertainOrderSubmitError(new Error("Network timeout")), true);
    assert.equal(isUncertainOrderSubmitError({ status: 503 }), true);
    assert.equal(isUncertainOrderSubmitError({ status: 400 }), false);

    const clientFetchSrc = readFileSync(new URL("../lib/clientFetch.js", import.meta.url), "utf8");
    assert.match(clientFetchSrc, /err\.code = data\.code\.trim\(\)/);

    const waiterSrc = readFileSync(new URL("../app/components/WaiterUI.js", import.meta.url), "utf8");
    assert.match(waiterSrc, /createPendingOrderSubmission/);
    assert.match(waiterSrc, /resolveOrderSubmitErrorOutcome/);
    assert.match(waiterSrc, /Retry Pending Order/);
    assert.equal(waiterSrc.includes("Discard Pending Request"), false);
    assert.equal(waiterSrc.includes("abandonPendingOrder"), false);
    assert.match(waiterSrc, /disabled=\{Boolean\(pendingOrderSubmission\)\}/);

    // Uncertain network/timeout/408/499/5xx cannot be discarded and preserve pending state
    for (const uncertainErr of [
      undefined,
      new Error("Network timeout"),
      { status: 0 },
      { status: 408 },
      { status: 499 },
      { status: 500 },
      { status: 503 },
    ]) {
      const outcome = resolveOrderSubmitErrorOutcome(uncertainErr);
      assert.equal(outcome.action, "PRESERVE_RETRY");
      assert.equal(outcome.preservePending, true);
      assert.equal(outcome.allowDiscard, false);
    }

    // 409 IDEMPOTENCY_CONFLICT (via err.code or err.data.code) blocks without discard or regenerating requestId
    for (const conflictErr of [
      { status: 409, code: "IDEMPOTENCY_CONFLICT" },
      { status: 409, data: { code: "IDEMPOTENCY_CONFLICT" } },
    ]) {
      const conflictOutcome = resolveOrderSubmitErrorOutcome(conflictErr);
      assert.equal(conflictOutcome.action, "BLOCK_CONFLICT");
      assert.equal(conflictOutcome.preservePending, true);
      assert.equal(conflictOutcome.allowDiscard, false);
    }

    // Unknown 409 and unknown 400/401/403/404 MUST preserve pending state (fail-closed)
    for (const unknown4xx of [
      { status: 409 },
      { status: 409, code: "SOME_UNKNOWN_CONFLICT" },
      { status: 400, message: "Gateway error" },
      { status: 400, code: "UNKNOWN_400" },
      { status: 401, message: "Proxy auth" },
      { status: 403, message: "WAF blocked" },
      { status: 404, message: "Route not found" },
    ]) {
      const outcome = resolveOrderSubmitErrorOutcome(unknown4xx);
      assert.equal(outcome.action, "PRESERVE_RETRY", `Expected PRESERVE_RETRY for ${JSON.stringify(unknown4xx)}`);
      assert.equal(outcome.preservePending, true);
      assert.equal(outcome.allowDiscard, false);
    }

    // Explicitly proven pre-commit 409 and pre-persistence 4xx clear pending state
    for (const defErr of [
      { status: 400, message: "tableNumber is required and must be integer 1-50" },
      { status: 400, code: "EXTRA_ITEM_QUANTITY_INVALID", message: "Invalid quantity" },
      { status: 401, data: { code: "SESSION_REVOKED" }, message: "Session revoked" },
      { status: 403, code: "EXTRA_ITEM_UNAVAILABLE", message: "Unavailable" },
      { status: 403, message: "Forbidden: requires WAITER or MANAGER" },
      { status: 404, code: "CATALOG_ITEM_NOT_FOUND", message: "Not found" },
      { status: 409, code: "EXTRA_ITEM_INSUFFICIENT_STOCK", message: "Insufficient stock" },
      { status: 409, data: { code: "POLICY_VERSION_CONFLICT" }, message: "Policy changed" },
      { status: 409, code: "ITEM_NOT_ORDERABLE", message: "Item not orderable" },
      { status: 409, code: "EXTRA_ITEM_UNIT_UNSUPPORTED", message: "Unsupported unit" },
      { status: 409, code: "EXTRA_ITEM_INVENTORY_NOT_FOUND", message: "Missing stock" },
      { status: 409, code: "EXTRA_ITEM_INVENTORY_INACTIVE", message: "Inactive stock" },
      { status: 409, code: "EXTRA_ITEM_STOCK_GROUP_INVALID", message: "Invalid group" },
      { status: 413, message: "Payload too large" },
      { status: 429, message: "Too many order requests. Please slow down." },
    ]) {
      const outcome = resolveOrderSubmitErrorOutcome(defErr);
      assert.equal(outcome.action, "CLEAR_DEFINITIVE_REJECTION", `Expected CLEAR_DEFINITIVE_REJECTION for ${JSON.stringify(defErr)}`);
      assert.equal(outcome.preservePending, false);
      assert.equal(outcome.allowDiscard, false);
    }
  });

  test("26-28. Manager report aggregation continues summing MenuItem + Extra totals together", () => {
    const now = new Date("2026-12-04T10:00:00.000Z");
    const from = new Date("2026-12-04T00:00:00.000Z");
    const to = new Date("2026-12-05T00:00:00.000Z");
    const report = buildReport(
      [
        {
          _id: "o1",
          status: "PAID",
          createdAt: now,
          totalAmount: 280,
          items: [
            {
              price: 250,
              quantity: 1,
              cancelled: false,
              components: [{ kind: "PRICED_COMPONENT", quantity: 1, unitPrice: 30, lineSum: 30 }],
            },
          ],
        },
      ],
      from,
      to,
      "daily"
    );
    assert.equal(report.kpis.revenue, 280);
  });
});
