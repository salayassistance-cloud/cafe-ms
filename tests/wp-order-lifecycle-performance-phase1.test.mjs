import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import {
  buildOrderChangedEventMeta,
  extractOrderStations,
  reconcileStationPatchedOrder,
  reconcileWaiterSubmittedOrder,
  shouldStationRefreshForEvent,
  shouldWaiterRefreshForEvent,
} from "../lib/orderLifecycleSync.js";

describe("WP-ORDER-LIFECYCLE-PERFORMANCE-PHASE-1", () => {
  test("1-5. Waiter POST response adoption, deduplication, ownership, and source guards", () => {
    const existing = [
      { _id: "ord-1", orderNumber: "ORD-1001", waiterId: "w-1", status: "PENDING" },
    ];
    const created = {
      _id: "ord-2",
      orderNumber: "ORD-1002",
      waiterId: "w-1",
      status: "PENDING",
      totalAmount: 250,
    };

    // 1. Inserts authoritative POST order immediately
    const afterInsert = reconcileWaiterSubmittedOrder(existing, created, "w-1");
    assert.deepEqual(
      afterInsert.map((o) => o._id),
      ["ord-2", "ord-1"]
    );

    // 2. Deduplicates if same order arrives again via SSE/reconcile
    const afterDup = reconcileWaiterSubmittedOrder(afterInsert, { ...created, status: "PREPARING" }, "w-1");
    assert.equal(afterDup.length, 2);
    assert.equal(afterDup[0].status, "PREPARING");

    // 5. Enforces waiter ownership (rejects mismatched waiterId)
    const wrongOwner = reconcileWaiterSubmittedOrder(existing, { ...created, waiterId: "w-other" }, "w-1");
    assert.deepEqual(wrongOwner, existing);

    // 3-4. Source checks on WaiterUI.js
    const waiterSrc = fs.readFileSync(
      new URL("../app/components/WaiterUI.js", import.meta.url),
      "utf8"
    );
    assert.ok(waiterSrc.includes("reconcileWaiterSubmittedOrder(prev, createdOrder, waiterIdRef.current)"));
    assert.ok(waiterSrc.includes("prevActiveRef.current.set(String(createdOrder._id), createdOrder)"));
    assert.ok(waiterSrc.includes("if (getTabCredential()) return;"));
    assert.ok(waiterSrc.includes("setOrderDone({ total })"));
    assert.ok(waiterSrc.includes("setCart({})"));
    assert.ok(waiterSrc.includes("setSubmitting(false)"));
  });

  test("6-10. Station PATCH response adoption, READY handling, cross-station preservation, and no redundant post-PATCH GET", () => {
    const initial = [
      {
        _id: "ord-mix",
        status: "PENDING",
        kitchenStatus: "PENDING",
        baristaStatus: "PENDING",
        hotDrinkStatus: "PENDING",
      },
    ];

    // 6 & 8. Kitchen marks PREPARING -> updated immediately while Barista/HotDrink stay PENDING
    const afterKitchenPrep = reconcileStationPatchedOrder(initial, {
      _id: "ord-mix",
      status: "PREPARING",
      kitchenStatus: "PREPARING",
      baristaStatus: "PENDING",
      hotDrinkStatus: "PENDING",
    });
    assert.equal(afterKitchenPrep.length, 1);
    assert.equal(afterKitchenPrep[0].kitchenStatus, "PREPARING");
    assert.equal(afterKitchenPrep[0].baristaStatus, "PENDING");
    assert.equal(afterKitchenPrep[0].hotDrinkStatus, "PENDING");

    // 7. Overall READY stays on station board under READY filter; post-active SERVED/CANCELLED/ARCHIVED is removed
    const afterReady = reconcileStationPatchedOrder(afterKitchenPrep, {
      _id: "ord-mix",
      status: "READY",
      kitchenStatus: "READY",
      baristaStatus: "READY",
      hotDrinkStatus: "READY",
    });
    assert.equal(afterReady.length, 1);
    assert.equal(afterReady[0].status, "READY");

    const afterServed = reconcileStationPatchedOrder(afterReady, {
      _id: "ord-mix",
      status: "SERVED",
    });
    assert.equal(afterServed.length, 0);

    // 9-10. Source checks on KitchenDisplay.js: skips scheduleRefresh() when PATCH returns updated, reverts on error
    const kdsSrc = fs.readFileSync(
      new URL("../app/components/KitchenDisplay.js", import.meta.url),
      "utf8"
    );
    const updateStart = kdsSrc.indexOf("const updateOrder = useCallback(async (");
    const updateEnd = kdsSrc.indexOf("const handleArchiveOrder =", updateStart);
    assert.ok(updateStart > 0 && updateEnd > updateStart);
    const updateSlice = kdsSrc.slice(updateStart, updateEnd);

    assert.ok(updateSlice.includes("reconcileStationPatchedOrder(prev, updated)"));
    assert.ok(updateSlice.includes("recentSelfPatchRef.current.set(pid"));
    assert.ok(updateSlice.includes("} else {\n        // Fallback reconcile") || updateSlice.includes("} else {\r\n        // Fallback reconcile"));
    assert.ok(updateSlice.includes("if (prevOrdersRef.current) setOrders(prevOrdersRef.current)"));
  });

  test("11-18. SSE routing metadata scopes FOOD, DRINK, HOT_DRINK, WAITER, mixed orders, cancellations, and fails safe", () => {
    const mixedOrder = {
      _id: "ord-mix",
      waiterId: "w-1",
      status: "PENDING",
      items: [
        { lineId: "l1", type: "FOOD", station: "KITCHEN" },
        { lineId: "l2", type: "DRINK", station: "BARISTA" },
        { lineId: "l3", type: "HOT_DRINK", station: "HOT_DRINK" },
      ],
    };

    // 16. Mixed-station creation notifies all 3 stations and owning waiter
    assert.deepEqual(extractOrderStations(mixedOrder).sort(), ["DRINK", "FOOD", "HOT_DRINK"]);
    const createdMeta = buildOrderChangedEventMeta(mixedOrder, { reason: "created" });
    assert.equal(createdMeta.waiterId, "w-1");
    assert.deepEqual(createdMeta.stations.sort(), ["DRINK", "FOOD", "HOT_DRINK"]);

    // 11-14. Station status update scopes only to the acting station
    const kitchenMeta = buildOrderChangedEventMeta(mixedOrder, { actorRole: "KITCHEN", reason: "status" });
    assert.deepEqual(kitchenMeta.stations, ["FOOD"]);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...kitchenMeta }, "FOOD"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...kitchenMeta }, "DRINK"), false);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...kitchenMeta }, "HOT_DRINK"), false);

    const baristaMeta = buildOrderChangedEventMeta(mixedOrder, { actorRole: "BARISTA", reason: "status" });
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...baristaMeta }, "DRINK"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...baristaMeta }, "FOOD"), false);

    const jebenaMeta = buildOrderChangedEventMeta(mixedOrder, { actorRole: "HOT_DRINK", reason: "status" });
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...jebenaMeta }, "HOT_DRINK"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...jebenaMeta }, "FOOD"), false);

    // 17. Item cancellation scopes to the cancelled line's station; edit/waiter-cancel notifies all order stations
    const cancelMeta = buildOrderChangedEventMeta(mixedOrder, {
      actorRole: "BARISTA",
      reason: "item-cancelled",
      lineId: "l2",
    });
    assert.deepEqual(cancelMeta.stations, ["DRINK"]);
    const editMeta = buildOrderChangedEventMeta(mixedOrder, {
      actorRole: "WAITER",
      reason: "items-edited",
      preEditOrder: mixedOrder,
    });
    assert.deepEqual(editMeta.stations.sort(), ["DRINK", "FOOD", "HOT_DRINK"]);

    // 18. Missing/empty metadata fails safe -> refreshes
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed" }, "FOOD"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", stations: [] }, "DRINK"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "ORDER_READY" }, "HOT_DRINK"), true);

    // 15. Waiter SSE scoping + self-created echo suppression
    const known = new Set(["ord-mix"]);
    assert.equal(
      shouldWaiterRefreshForEvent({ type: "orders-changed", waiterId: "w-2", reason: "created", orderId: "ord-9" }, { ownWaiterId: "w-1", knownOrderIds: known }),
      false
    );
    assert.equal(
      shouldWaiterRefreshForEvent({ type: "orders-changed", waiterId: "w-1", reason: "created", orderId: "ord-mix" }, { ownWaiterId: "w-1", knownOrderIds: known }),
      false
    );
    assert.equal(
      shouldWaiterRefreshForEvent({ type: "orders-changed", waiterId: "w-1", reason: "status", orderId: "ord-mix" }, { ownWaiterId: "w-1", knownOrderIds: known }),
      true
    );
    assert.equal(
      shouldWaiterRefreshForEvent({ type: "orders-changed" }, { ownWaiterId: "w-1", knownOrderIds: known }),
      true
    );
  });

  test("19-22. Concurrency coalescing, stale-response guards, fallback polling, and drawer consistency preserved", () => {
    const kdsSrc = fs.readFileSync(
      new URL("../app/components/KitchenDisplay.js", import.meta.url),
      "utf8"
    );
    const waiterSrc = fs.readFileSync(
      new URL("../app/components/WaiterUI.js", import.meta.url),
      "utf8"
    );

    assert.ok(kdsSrc.includes("fetchInFlightRef.current"));
    assert.ok(kdsSrc.includes("fetchQueuedRef.current = true"));
    assert.ok(kdsSrc.includes("if (gen !== authGenRef.current) return;"));
    assert.ok(kdsSrc.includes("FALLBACK_POLL_MS"));

    assert.ok(waiterSrc.includes("setTimeout(pollActiveOrders, 150)"));
    assert.ok(waiterSrc.includes("if (gen !== authGenRef.current) return;"));
    assert.ok(waiterSrc.includes("ORDERS_FALLBACK_POLL_MS"));
    assert.ok(waiterSrc.includes("loadServedOrders"));
  });

  test("WP-ORDER-LIFECYCLE-PERFORMANCE-PHASE-1B: items-edited computes union of pre-edit and post-edit stations and fails safe when preEditOrder missing", () => {
    const food = { lineId: "l1", type: "FOOD", station: "KITCHEN" };
    const drink = { lineId: "l2", type: "DRINK", station: "BARISTA" };
    const hotDrink = { lineId: "l3", type: "HOT_DRINK", station: "HOT_DRINK" };

    // 1. FOOD + DRINK before edit, FOOD only after edit -> both notified
    const m1 = buildOrderChangedEventMeta(
      { _id: "o1", waiterId: "w-1", items: [food] },
      { actorRole: "WAITER", reason: "items-edited", preEditOrder: { items: [food, drink] } }
    );
    assert.deepEqual(m1.stations.sort(), ["DRINK", "FOOD"]);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...m1 }, "FOOD"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...m1 }, "DRINK"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...m1 }, "HOT_DRINK"), false);

    // 2. FOOD + HOT_DRINK before edit, FOOD only after edit -> both notified
    const m2 = buildOrderChangedEventMeta(
      { _id: "o2", waiterId: "w-1", items: [food] },
      { actorRole: "WAITER", reason: "items-edited", preEditOrder: { items: [food, hotDrink] } }
    );
    assert.deepEqual(m2.stations.sort(), ["FOOD", "HOT_DRINK"]);

    // 3. DRINK + HOT_DRINK before edit, HOT_DRINK only after edit -> both notified
    const m3 = buildOrderChangedEventMeta(
      { _id: "o3", waiterId: "w-1", items: [hotDrink] },
      { actorRole: "WAITER", reason: "items-edited", preEditOrder: { items: [drink, hotDrink] } }
    );
    assert.deepEqual(m3.stations.sort(), ["DRINK", "HOT_DRINK"]);

    // 4. Three stations before edit, one remaining -> all three notified
    const m4 = buildOrderChangedEventMeta(
      { _id: "o4", waiterId: "w-1", items: [food] },
      { actorRole: "WAITER", reason: "items-edited", preEditOrder: { items: [food, drink, hotDrink] } }
    );
    assert.deepEqual(m4.stations.sort(), ["DRINK", "FOOD", "HOT_DRINK"]);

    // 5. Adding a new station during edit -> new station notified
    const m5 = buildOrderChangedEventMeta(
      { _id: "o5", waiterId: "w-1", items: [food, drink] },
      { actorRole: "WAITER", reason: "items-edited", preEditOrder: { items: [food] } }
    );
    assert.deepEqual(m5.stations.sort(), ["DRINK", "FOOD"]);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...m5 }, "DRINK"), true);

    // 6. Removing a non-final line -> existing and resulting stations notified
    const m6 = buildOrderChangedEventMeta(
      { _id: "o6", waiterId: "w-1", items: [food, drink] },
      { actorRole: "WAITER", reason: "items-edited", preEditOrder: { items: [food, { ...food, lineId: "l1b" }, drink] } }
    );
    assert.deepEqual(m6.stations.sort(), ["DRINK", "FOOD"]);

    // 7. Missing pre-edit metadata -> safe broadcast without `stations` (all stations refresh)
    const m7 = buildOrderChangedEventMeta(
      { _id: "o7", waiterId: "w-1", items: [food] },
      { actorRole: "WAITER", reason: "items-edited" }
    );
    assert.equal(m7.stations, undefined);
    assert.equal(m7.waiterId, "w-1");
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...m7 }, "DRINK"), true);
    assert.equal(shouldStationRefreshForEvent({ type: "orders-changed", ...m7 }, "HOT_DRINK"), true);

    // 8-9. Route wires onPreEditOrder from editOrderItems without changing business logic
    const routeSrc = fs.readFileSync(
      new URL("../app/api/orders/[id]/route.js", import.meta.url),
      "utf8"
    );
    assert.ok(routeSrc.includes("onPreEditOrder:"));
    assert.ok(routeSrc.includes("preEditOrder,"));
  });
});
