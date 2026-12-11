// BONO WP-2AD Replica-Set Integration Test Suite
//
// NOT RUN BY DEFAULT. Requires an isolated MongoDB replica set via
// POS_REPLICA_TEST_MONGODB_URI and pre-verified schema indexes on the test DB.
// Execute only with explicit authorization:
//   node --import ./tests/helpers/pos-phase25-register.mjs --test tests/integration/wp2ad-replica-set.integration.mjs
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import mongoose from "mongoose";
import {
  closeIsolatedReplicaSetConnection,
  inspectRequiredIndexes,
  openIsolatedReplicaSetConnection,
} from "../helpers/pos-replica-set-harness.mjs";
import { createOrder, editOrderItems } from "@/lib/orderService";
import { validateCreateOrderPayload, validateOrderStatusUpdate } from "@/lib/validate";
import { hashPin } from "@/lib/pinCrypto";
import { buildReport } from "@/lib/analytics";
import { getOrderModel } from "@/lib/models/Order";
import { getInventoryReservationModel } from "@/lib/models/InventoryReservation";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getExtraItemModel } from "@/lib/models/ExtraItem";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getStaffModel } from "@/lib/models/Staff";

const hasTestUri = Boolean(String(process.env.POS_REPLICA_TEST_MONGODB_URI || "").trim());

// The product bounds serialized order/edit retries to three attempts
// (lib/transactionRunner.js, runPolicyVersionTransactionOnce) and documents that
// a persistent conflict "surfaces as a controlled error rather than indefinite
// retry" (docs/phase-2.1-inventory-policy-safety-corrections.md). Under more
// concurrent writers than the retry budget, a loser therefore rejects with a
// retryable, controlled error. Idempotency guarantees that retrying it converges
// on the single committed result. This helper recognizes exactly that contract
// and rejects any validation/permission/semantic failure masquerading as one.
function isControlledRetryableRejection(err) {
  const status = Number(err?.status);
  if (status === 409 || status === 503) return true;
  if (err?.code === "POLICY_VERSION_CONFLICT" || err?.code === "ORDER_EDIT_CONFLICT") {
    return true;
  }
  if (err?.code === 112 || err?.code === 251) return true;
  const labels = err?.errorLabelSet ? [...err.errorLabelSet] : err?.errorLabels || [];
  return Array.isArray(labels) && labels.includes("TransientTransactionError");
}

function assertControlledRetryableRejections(rejected) {
  for (const { reason } of rejected) {
    assert.ok(
      isControlledRetryableRejection(reason),
      `concurrent loser must fail with a controlled, retryable conflict; got ${
        reason?.name || "Error"
      } status=${reason?.status} code=${reason?.code}: ${reason?.message || reason}`
    );
  }
}

describe("WP-2AD Replica-Set Integration Suite", { skip: !hasTestUri }, () => {
  let handle = null;
  let conn = null;
  let waiterA;
  let waiterB;
  let menuBurger;
  let invCheese;
  let extraCheese;

  before(async () => {
    handle = await openIsolatedReplicaSetConnection(process.env);
    conn = handle.conn;
    // The harness documents "pre-verified schema indexes on the test DB" as a
    // precondition. The per-run database is brand new, so build the schema
    // indexes on it first, then verify the required partial unique index.
    await Promise.all([
      getOrderModel(conn).createIndexes(),
      getInventoryReservationModel(conn).createIndexes(),
      getInventoryItemModel(conn).createIndexes(),
      getExtraItemModel(conn).createIndexes(),
      getMenuItemModel(conn).createIndexes(),
      getStaffModel(conn).createIndexes(),
    ]);
    await inspectRequiredIndexes(conn);
  });

  after(async () => {
    await closeIsolatedReplicaSetConnection(handle);
  });

  beforeEach(async () => {
    await Promise.all([
      getOrderModel(conn).deleteMany({}),
      getInventoryReservationModel(conn).deleteMany({}),
      getInventoryItemModel(conn).deleteMany({}),
      getExtraItemModel(conn).deleteMany({}),
      getMenuItemModel(conn).deleteMany({}),
      getStaffModel(conn).deleteMany({}),
    ]);

    const Staff = getStaffModel(conn);
    const MenuItem = getMenuItemModel(conn);
    const InventoryItem = getInventoryItemModel(conn);
    const ExtraItem = getExtraItemModel(conn);

    [waiterA, waiterB] = await Staff.create([
      { name: "Waiter A", role: "WAITER", pinHash: hashPin("1111"), isActive: true },
      { name: "Waiter B", role: "WAITER", pinHash: hashPin("2222"), isActive: true },
    ]);

    menuBurger = await MenuItem.create({
      name: { en: "RS Burger" },
      price: 250,
      categoryType: "FOOD",
      station: "KITCHEN",
      targetStation: "KITCHEN",
      isAvailable: true,
      inventoryPolicy: "UNTRACKED",
      policyVersion: 1,
    });

    invCheese = await InventoryItem.create({
      name: "RS Cheese",
      category: "KITCHEN",
      unit: "kg",
      cost: 400,
      currentStock: 10,
      reservedStock: 0,
      stockGroup: "KITCHEN",
      stores: {
        MAIN: { onHand: 0, reserved: 0, generation: 0 },
        KITCHEN: { onHand: 6, reserved: 0, generation: 0 },
        BARISTA: { onHand: 4, reserved: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, generation: 0 },
      },
      isActive: true,
      isDeleted: false,
    });

    extraCheese = await ExtraItem.create({
      name: "Extra RS Cheese",
      category: "KITCHEN",
      inventoryItemId: invCheese._id,
      isAvailable: true,
    });
  });

  function makeOrderBody(waiter, requestId, extraQty = 100, extraPrice = 30) {
    const validated = validateCreateOrderPayload({
      tableNumber: 4,
      waiterId: String(waiter._id),
      waiterName: waiter.name,
      ...(requestId !== undefined ? { requestId } : {}),
      items: [
        {
          itemId: String(menuBurger._id),
          name: "RS Burger",
          price: 250,
          quantity: 1,
          type: "FOOD",
          components: [
            {
              kind: "PRICED_COMPONENT",
              extraItemId: String(extraCheese._id),
              quantity: extraQty,
              unitPrice: extraPrice,
            },
          ],
        },
      ],
    });
    assert.equal(validated.ok, true);
    return validated.data;
  }

  describe("POST Idempotency", () => {
    test("sequential same requestId/payload replays existing Order without duplicate writes", async () => {
      const body = makeOrderBody(waiterA, "rs-post-seq-1");
      const first = await createOrder(conn, body);
      const replay = await createOrder(conn, body);
      assert.equal(String(replay._id), String(first._id));
      assert.equal(replay.orderNumber, first.orderNumber);
      assert.equal(await getOrderModel(conn).countDocuments({}), 1);
      assert.equal(await getInventoryReservationModel(conn).countDocuments({}), 1);
      const inv = await getInventoryItemModel(conn).findById(invCheese._id).lean();
      assert.equal(inv.reservedStock, 0.1);
    });

    test("concurrent same requestId/payload resolves via E11000 to single Order", async () => {
      const body = makeOrderBody(waiterA, "rs-post-conc-1");
      let readyResolve;
      const ready = new Promise((r) => { readyResolve = r; });
      const tasks = Array.from({ length: 5 }, async () => {
        await ready;
        return createOrder(conn, body);
      });
      readyResolve();
      const settled = await Promise.allSettled(tasks);
      const fulfilled = settled.filter((s) => s.status === "fulfilled").map((s) => s.value);
      const rejected = settled.filter((s) => s.status === "rejected");

      // Exactly-once effect: every successful caller observed the same Order and
      // no loser escaped with an uncontrolled (non-retryable) error.
      assert.ok(fulfilled.length >= 1, "at least one concurrent caller must succeed");
      assertControlledRetryableRejections(rejected);
      const ids = new Set(fulfilled.map((r) => String(r._id)));
      assert.equal(ids.size, 1);
      assert.equal(await getOrderModel(conn).countDocuments({}), 1);

      // An idempotent replay of the same requestId must return the single
      // committed Order even after the concurrency storm.
      const replay = await createOrder(conn, body);
      assert.equal(String(replay._id), [...ids][0]);
      assert.equal(await getOrderModel(conn).countDocuments({}), 1);
      assert.equal(await getInventoryReservationModel(conn).countDocuments({}), 1);
      const inv = await getInventoryItemModel(conn).findById(invCheese._id).lean();
      assert.equal(inv.reservedStock, 0.1);
    });

    test("same requestId with different payload throws 409 IDEMPOTENCY_CONFLICT", async () => {
      await createOrder(conn, makeOrderBody(waiterA, "rs-post-conf-1", 100, 30));
      await assert.rejects(
        () => createOrder(conn, makeOrderBody(waiterA, "rs-post-conf-1", 150, 30)),
        (err) => err?.status === 409 && err?.code === "IDEMPOTENCY_CONFLICT"
      );
      assert.equal(await getOrderModel(conn).countDocuments({}), 1);
    });

    test("different waiterId with same requestId creates distinct Orders", async () => {
      const a = await createOrder(conn, makeOrderBody(waiterA, "rs-shared-id"));
      const b = await createOrder(conn, makeOrderBody(waiterB, "rs-shared-id"));
      assert.notEqual(String(a._id), String(b._id));
      assert.equal(await getOrderModel(conn).countDocuments({}), 2);
    });

    test("legacy requests without requestId & partial unique index null/missing exclusion", async () => {
      await createOrder(conn, makeOrderBody(waiterA, undefined));
      await createOrder(conn, makeOrderBody(waiterA, undefined));
      assert.equal(await getOrderModel(conn).countDocuments({ clientRequestId: null }), 2);
    });
  });

  describe("Transaction Atomicity", () => {
    test("insufficient Extra stock aborts Order and Reservation atomically", async () => {
      await assert.rejects(
        () => createOrder(conn, makeOrderBody(waiterA, "rs-tx-short", 20000, 30)),
        (err) => err?.status === 409 && err?.code === "EXTRA_ITEM_INSUFFICIENT_STOCK"
      );
      assert.equal(await getOrderModel(conn).countDocuments({}), 0);
      assert.equal(await getInventoryReservationModel(conn).countDocuments({}), 0);
      const inv = await getInventoryItemModel(conn).findById(invCheese._id).lean();
      assert.equal(inv.reservedStock, 0);
    });

    test("failure after InventoryReservation write aborts entire shared transaction", async () => {
      const origModel = conn.model.bind(conn);
      const Reservation = getInventoryReservationModel(conn);
      const origCreate = Reservation.create.bind(Reservation);
      const proxiedReservation = new Proxy(Reservation, {
        get(target, prop) {
          if (prop === "create") {
            return async (...args) => {
              await origCreate(...args);
              throw new Error("Injected failure after InventoryReservation write");
            };
          }
          return target[prop];
        },
      });
      const wrappedConn = Object.create(conn, {
        models: {
          value: {
            ...conn.models,
            InventoryReservation: proxiedReservation,
          },
        },
        model: {
          value(name) {
            if (name === "InventoryReservation") {
              return proxiedReservation;
            }
            return origModel(name);
          },
        },
      });
      await assert.rejects(
        () => createOrder(wrappedConn, makeOrderBody(waiterA, "rs-tx-after-res")),
        /Injected failure after InventoryReservation write/
      );
      assert.equal(await getOrderModel(conn).countDocuments({}), 0);
      assert.equal(await getInventoryReservationModel(conn).countDocuments({}), 0);
      const inv = await getInventoryItemModel(conn).findById(invCheese._id).lean();
      assert.equal(inv.reservedStock, 0);
    });

    test("successful Order + reservation atomic commit", async () => {
      const doc = await createOrder(conn, makeOrderBody(waiterA, "rs-tx-ok", 150, 35));
      assert.equal(doc.totalAmount, 285);
      const res = await getInventoryReservationModel(conn).findOne({ orderId: doc._id }).lean();
      assert.equal(res.status, "RESERVED");
      const inv = await getInventoryItemModel(conn).findById(invCheese._id).lean();
      assert.equal(inv.reservedStock, 0.15);
    });
  });

  describe("PATCH Idempotency & Edit Reservation", () => {
    test("exact Extra replay, conflict on changed fields, concurrent PATCH, and insufficient-stock rollback", async () => {
      const created = await createOrder(
        conn,
        validateCreateOrderPayload({
          tableNumber: 2,
          waiterId: String(waiterA._id),
          items: [{ itemId: String(menuBurger._id), name: "RS Burger", price: 250, quantity: 3, type: "FOOD" }],
        }).data
      );
      const lineId = String(created.items[0].lineId);

      // Exact replay
      const v1 = validateOrderStatusUpdate({
        action: "EDIT_ITEMS",
        changes: [{ op: "extra", lineId, extraItemId: String(extraCheese._id), quantity: 100, unitPrice: 30, requestId: "rs-patch-1" }],
      });
      assert.equal(v1.ok, true);
      const edited1 = await editOrderItems(conn, String(created._id), v1.data.changes, { staffId: String(waiterA._id), staffRole: "WAITER" });
      const edited2 = await editOrderItems(conn, String(created._id), v1.data.changes, { staffId: String(waiterA._id), staffRole: "WAITER" });
      assert.equal(edited2.items[0].components.length, 1);
      assert.equal(edited1.totalAmount, 780); // 3 * 250 + 30 (parent qty does not multiply Extra)

      // Conflict on changed fields
      await assert.rejects(
        () =>
          editOrderItems(
            conn,
            String(created._id),
            [{ op: "extra", lineId, extraItemId: String(extraCheese._id), quantity: 150, unitPrice: 30, requestId: "rs-patch-1" }],
            { staffId: String(waiterA._id), staffRole: "WAITER" }
          ),
        (err) => err?.status === 409 && err?.code === "IDEMPOTENCY_CONFLICT"
      );

      // Insufficient-stock PATCH rollback
      await assert.rejects(
        () =>
          editOrderItems(
            conn,
            String(created._id),
            [{ op: "extra", lineId, extraItemId: String(extraCheese._id), quantity: 20000, unitPrice: 30, requestId: "rs-patch-short" }],
            { staffId: String(waiterA._id), staffRole: "WAITER" }
          ),
        (err) => err?.status === 409 && err?.code === "EXTRA_ITEM_INSUFFICIENT_STOCK"
      );
      const afterOrder = await getOrderModel(conn).findById(created._id).lean();
      assert.equal(afterOrder.items[0].components.length, 1);
      assert.equal(afterOrder.totalAmount, 780);

      // Concurrent identical PATCHes. The serialized edit path is bounded to
      // three attempts, so a loser beyond that budget rejects with a controlled,
      // retryable conflict instead of an unbounded retry. The exactly-once
      // guarantee is that the Extra is added at most once and a replay converges.
      let releaseBarrier;
      const barrier = new Promise((r) => { releaseBarrier = r; });
      const concChanges = [{ op: "extra", lineId, extraItemId: String(extraCheese._id), quantity: 50, unitPrice: 15, requestId: "rs-patch-conc" }];
      const concPromises = Array.from({ length: 4 }, async () => {
        await barrier;
        return editOrderItems(conn, String(created._id), concChanges, { staffId: String(waiterA._id), staffRole: "WAITER" });
      });
      releaseBarrier();
      const concSettled = await Promise.allSettled(concPromises);
      const concResults = concSettled
        .filter((s) => s.status === "fulfilled")
        .map((s) => s.value);
      const concRejected = concSettled.filter((s) => s.status === "rejected");
      assertControlledRetryableRejections(concRejected);
      for (const r of concResults) {
        assert.equal(r.items[0].components.length, 2);
      }

      // The Extra is never double-added by concurrent replay, and an explicit
      // retry of the same requestId converges on exactly one committed addition.
      const midOrder = await getOrderModel(conn).findById(created._id).lean();
      assert.ok(midOrder.items[0].components.length <= 2);
      const converged = await editOrderItems(conn, String(created._id), concChanges, {
        staffId: String(waiterA._id),
        staffRole: "WAITER",
      });
      assert.equal(converged.items[0].components.length, 2);
      const storedOrder = await getOrderModel(conn).findById(created._id).lean();
      assert.equal(storedOrder.items[0].components.length, 2);

      // Inventory & Manager Report invariants
      const inv = await getInventoryItemModel(conn).findById(invCheese._id).lean();
      assert.ok(inv.currentStock >= inv.reservedStock && inv.reservedStock >= 0);
      // 0.1 kg (first Extra) + 0.05 kg (concurrent Extra) accumulates as binary
      // floats; the product's store-mirror check uses a ±0.01 tolerance, so assert
      // the same tolerance here rather than exact float equality.
      assert.ok(
        Math.abs(inv.reservedStock - 0.15) < 1e-9,
        `reservedStock must be 0.15 kg; got ${inv.reservedStock}`
      );
      const storeSum = (inv.stores?.KITCHEN?.reserved || 0) + (inv.stores?.BARISTA?.reserved || 0);
      assert.ok(
        Math.abs(inv.reservedStock - storeSum) < 1e-9,
        `root reservedStock ${inv.reservedStock} must equal store mirror sum ${storeSum}`
      );

      const now = new Date();
      const convergedPlain =
        typeof converged.toObject === "function" ? converged.toObject() : converged;
      const report = buildReport(
        [{ ...convergedPlain, status: "PAID", createdAt: now }],
        new Date(now.getTime() - 3600_000),
        new Date(now.getTime() + 3600_000),
        "daily"
      );
      assert.equal(report.kpis.revenue, 795);
    });
  });

  describe("UnknownTransactionCommitResult (Application-Level Simulation)", () => {
    test("committed-then-error vs aborted-then-error without TransientTransactionError label", async () => {
      function wrapCommitOutcome(mode) {
        const origStart = conn.startSession.bind(conn);
        return Object.create(conn, {
          startSession: {
            async value() {
              const sess = await origStart();
              const origCommit = sess.commitTransaction.bind(sess);
              const origAbort = sess.abortTransaction.bind(sess);
              let injected = false;
              sess.commitTransaction = async () => {
                if (!injected) {
                  injected = true;
                  if (mode === "COMMITTED") await origCommit();
                  else await origAbort();
                  const err = new Error(`Simulated UnknownTransactionCommitResult (${mode})`);
                  err.errorLabels = ["UnknownTransactionCommitResult"];
                  throw err;
                }
                return origCommit();
              };
              return sess;
            },
          },
        });
      }

      const committedConn = wrapCommitOutcome("COMMITTED");
      await assert.rejects(
        () => createOrder(committedConn, makeOrderBody(waiterA, "rs-unknown-committed")),
        /UnknownTransactionCommitResult/
      );
      const replayed = await createOrder(conn, makeOrderBody(waiterA, "rs-unknown-committed"));
      assert.equal(await getOrderModel(conn).countDocuments({ clientRequestId: "rs-unknown-committed" }), 1);
      assert.ok(replayed._id);

      const abortedConn = wrapCommitOutcome("ABORTED");
      await assert.rejects(
        () => createOrder(abortedConn, makeOrderBody(waiterA, "rs-unknown-aborted")),
        /UnknownTransactionCommitResult/
      );
      assert.equal(await getOrderModel(conn).countDocuments({ clientRequestId: "rs-unknown-aborted" }), 0);
      await createOrder(conn, makeOrderBody(waiterA, "rs-unknown-aborted"));
      assert.equal(await getOrderModel(conn).countDocuments({ clientRequestId: "rs-unknown-aborted" }), 1);
    });

    // TODO: Wire-level failCommand (`configureFailPoint: "failCommand"` on `commitTransaction`)
    // requires a dedicated CI replica-set admin runner and is intentionally excluded here.
    // TODO: Full HTTP POST /api/orders and PATCH /api/orders/[id] route-level integration
    // against `conn` requires an isolated test server/DB-connection injection seam because
    // production routes import `connectToDatabase()` directly.
  });
});
