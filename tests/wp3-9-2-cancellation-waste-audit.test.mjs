// tests/wp3-9-2-cancellation-waste-audit.test.mjs
//
// DB-free unit test suite for WP-3.9.2:
// Post-Preparation Whole-Order Cancellation -> WASTE InventoryAudit creation.
//
// Verifies:
// Test A — Pre-preparation cancellation (no consumed movements, holds released, zero WASTE audits)
// Test B — Whole-order post-preparation cancellation (qualifying movements reclassified & WASTE audits written)
// Test C — Quantity and identity integrity (audit records match qualifying movement items, quantities, and units)
// Test D — Multiple consumed movements across multiple stores
// Test E — Duplicate/retry behavior (idempotency: retries do not create duplicate audits)
// Test F — Audit session propagation (createInventoryAudit receives the active transaction session)
// Test G — Audit failure safety (audit persistence error aborts transaction cleanly)
// Test H — No physical stock restoration (consumed stock is not restored to onHand or currentStock)
// Test I — No qualifying movements (no fabricated audits when no SaleDeduction exists)
// Test J — Scope guard (line-level cancellations do not trigger whole-order movement reclassification or audits)

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { releaseOrderInventory } = await import("../lib/inventoryReservationService.js");

function createMockHarness({
  reservationDoc,
  movements = [],
  failAudit = false,
} = {}) {
  let committed = false;
  let aborted = false;
  let sessionEnded = false;
  const auditEntries = [];
  const updatedMovements = [];
  let currentReservation = { ...reservationDoc };
  const initialMovements = movements.map((m) => ({ ...m }));

  const session = {
    startTransaction() {},
    commitTransaction: async () => { committed = true; },
    abortTransaction: async () => {
      aborted = true;
      // In MongoDB, aborting a transaction rolls back all in-transaction document writes.
      // Revert in-memory movement mutations so the mock faithfully mirrors transaction rollback.
      for (let i = 0; i < movements.length; i++) {
        Object.keys(movements[i]).forEach((k) => delete movements[i][k]);
        Object.assign(movements[i], initialMovements[i]);
      }
    },
    endSession: async () => { sessionEnded = true; },
  };

  const ReservationModel = {
    findOne: (filter) => ({
      session: () => ({
        lean: async () => currentReservation,
      }),
    }),
    findOneAndUpdate: (filter, update) => {
      // Check CAS filter
      if (filter["voids.source"] && currentReservation.voids?.some((v) => v.source === "ORDER")) {
        return {
          lean: async () => null,
        };
      }
      if (filter["voids.lineId"]) {
        const lineOid = filter["voids.lineId"].$ne;
        if (currentReservation.voids?.some((v) => v.source === "LINE" && String(v.lineId) === String(lineOid))) {
          return {
            lean: async () => null,
          };
        }
      }

      const voidsList = [...(currentReservation.voids || [])];
      if (update.$push?.voids) {
        voidsList.push(update.$push.voids);
      }

      currentReservation = {
        ...currentReservation,
        ...(update.$set || {}),
        voids: voidsList,
      };

      return {
        lean: async () => currentReservation,
      };
    },
  };

  const StockMovementModel = {
    find: (filter) => ({
      session: (sess) => ({
        lean: async () => {
          return movements.filter((m) => {
            if (filter.refOrderId && String(m.refOrderId) !== String(filter.refOrderId)) return false;
            if (filter.reason && m.reason !== filter.reason) return false;
            return true;
          });
        },
      }),
    }),
    updateMany: async (filter, update, opts) => {
      for (const m of movements) {
        if (filter.refOrderId && String(m.refOrderId) !== String(filter.refOrderId)) continue;
        if (filter.reason && m.reason !== filter.reason) continue;
        Object.assign(m, update.$set);
        updatedMovements.push(m);
      }
      return { modifiedCount: updatedMovements.length };
    },
  };

  const InventoryAuditModel = {
    create: async ([entry], opts) => {
      if (failAudit) {
        throw new Error("Simulated database write failure for InventoryAudit");
      }
      if (!opts || !opts.session) {
        throw new Error("Audit create missing required transaction session!");
      }
      auditEntries.push({ ...entry, session: opts.session });
      return [{ _id: new mongoose.Types.ObjectId(), ...entry }];
    },
  };

  const InventoryItemModel = {
    findById: (id) => ({
      session: () => ({
        lean: async () => ({ _id: id, stores: null, reservedStock: 10, currentStock: 10 }),
        then: (resolve) => resolve({ _id: id, stores: null, reservedStock: 10, currentStock: 10 }),
      }),
    }),
    updateOne: async () => ({ modifiedCount: 1 }),
  };

  const conn = {
    models: {
      InventoryReservation: ReservationModel,
      StockMovement: StockMovementModel,
      InventoryAudit: InventoryAuditModel,
      InventoryItem: InventoryItemModel,
    },
    startSession: async () => session,
  };

  return {
    conn,
    session,
    getCommitted: () => committed,
    getAborted: () => aborted,
    getSessionEnded: () => sessionEnded,
    getAuditEntries: () => auditEntries,
    getUpdatedMovements: () => updatedMovements,
    getCurrentReservation: () => currentReservation,
  };
}

describe("WP-3.9.2 Post-Preparation Cancellation -> WASTE InventoryAudit Suite", () => {
  const orderId = new mongoose.Types.ObjectId();
  const managerId = new mongoose.Types.ObjectId();
  const itemA = new mongoose.Types.ObjectId();
  const itemB = new mongoose.Types.ObjectId();

  test("Test A — Pre-preparation cancellation releases holds and creates zero WASTE audits", async () => {
    const prePrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1001",
      status: "RESERVED",
      reservationRevision: 1,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 2, requiredQuantity: 2, consumedQuantity: 0 },
      ],
      operations: [],
      voids: [],
    };

    const h = createMockHarness({ reservationDoc: prePrepReservation, movements: [] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Customer cancelled before cooking",
      actorId: managerId,
      source: "ORDER",
    });

    assert.equal(h.getCommitted(), true);
    assert.equal(h.getAuditEntries().length, 0, "Pre-preparation cancellation must not write WASTE audit");
  });

  test("Test B — Whole-order post-preparation cancellation reclassifies movements and writes WASTE audits", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1002",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1.5, consumedQuantity: 1.5 },
      ],
      operations: [],
      voids: [],
    };

    const mov1 = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1.5,
      unit: "kg",
      unitCost: 150,
      totalCost: 225,
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov1] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Customer rejected dish",
      actorId: managerId,
      actorRole: "MANAGER",
      source: "ORDER",
    });

    assert.equal(h.getCommitted(), true);
    assert.equal(h.getAborted(), false);

    // Verify StockMovement reclassified
    assert.equal(mov1.reason, "Waste");
    assert.equal(mov1.voidReason, "Customer rejected dish");

    // Verify InventoryAudit created
    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(String(audits[0].item), String(itemA));
    assert.equal(audits[0].action, "WASTE");
    assert.equal(audits[0].quantityDelta, 1.5);
    assert.equal(audits[0].unit, "kg");
    assert.equal(audits[0].unitCost, 150);
    assert.equal(audits[0].totalCost, 225);
    assert.equal(String(audits[0].actorId), String(managerId));
    assert.equal(audits[0].actorRole, "MANAGER");
    assert.equal(String(audits[0].correlationId), String(mov1._id));
    assert.ok(audits[0].reason.includes("Order cancelled post-preparation: Customer rejected dish"));
    assert.ok(audits[0].reason.includes("store KITCHEN"));
  });

  test("Test C — Quantity and identity integrity between movement and audit", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1003",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemB, storeId: "BARISTA", reservedQuantity: 0, requiredQuantity: 0.25, consumedQuantity: 0.25 },
      ],
      operations: [],
      voids: [],
    };

    const movB = {
      _id: new mongoose.Types.ObjectId(),
      item: itemB,
      refOrderId: orderId,
      storeId: "BARISTA",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 0.25,
      unit: "kg",
      unitCost: 400,
      totalCost: 100,
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [movB] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Drink spilled at pickup",
      actorId: managerId,
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(String(audits[0].item), String(itemB));
    assert.equal(audits[0].quantityDelta, 0.25);
    assert.equal(audits[0].unit, "kg");
    assert.equal(String(audits[0].correlationId), String(movB._id));
  });

  test("Test D — Multiple consumed movements across multiple stores", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1004",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 2, consumedQuantity: 2 },
        { inventoryItemId: itemB, storeId: "BARISTA", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [],
    };

    const mov1 = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 2,
      unit: "kg",
      unitCost: 100,
      totalCost: 200,
    };

    const mov2 = {
      _id: new mongoose.Types.ObjectId(),
      item: itemB,
      refOrderId: orderId,
      storeId: "BARISTA",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "L",
      unitCost: 80,
      totalCost: 80,
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov1, mov2] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Table walked out",
      actorId: managerId,
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 2, "Both movements must have corresponding WASTE audit entries");
    assert.equal(mov1.reason, "Waste");
    assert.equal(mov2.reason, "Waste");
    assert.equal(String(audits[0].correlationId), String(mov1._id));
    assert.equal(String(audits[1].correlationId), String(mov2._id));
  });

  test("Test E — Duplicate/retry behavior: retries do not create duplicate audits", async () => {
    const alreadyVoidedReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1005",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [
        { source: "ORDER", reason: "First cancellation", at: new Date() },
      ],
    };

    const movAlreadyVoided = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "Waste", // Already reclassified on prior attempt
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: alreadyVoidedReservation, movements: [movAlreadyVoided] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Retry of cancellation",
      actorId: managerId,
      source: "ORDER",
    });

    assert.equal(h.getAuditEntries().length, 0, "Idempotent retry must not duplicate WASTE audits");
  });

  test("Test F — Audit session propagation: createInventoryAudit receives active transaction session", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1006",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Manager cancellation",
      actorId: managerId,
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].session, h.session, "Audit record must be created with the exact transaction session");
  });

  test("Test G — Audit failure safety: audit failure aborts transaction cleanly", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1007",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov], failAudit: true });
    await assert.rejects(
      async () => {
        await releaseOrderInventory(h.conn, orderId, {
          reason: "Cancellation test",
          actorId: managerId,
          source: "ORDER",
        });
      },
      (err) => {
        assert.ok(err.message.includes("Simulated database write failure for InventoryAudit"));
        return true;
      }
    );

    assert.equal(h.getCommitted(), false);
    assert.equal(h.getAborted(), true);
  });

  test("Test H — No physical stock restoration: consumed stock is never added back", async () => {
    let stockRestored = false;
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1008",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    // Spy on InventoryItem update
    h.conn.models.InventoryItem.updateOne = async () => {
      stockRestored = true;
      return { modifiedCount: 1 };
    };

    await releaseOrderInventory(h.conn, orderId, {
      reason: "Cancellation test",
      actorId: managerId,
      source: "ORDER",
    });

    assert.equal(stockRestored, false, "Physical stock must never be restored on post-preparation cancellation");
  });

  test("Test I — No qualifying movement: no fabricated audit when no SaleDeduction exists", async () => {
    const postPrepReservationNoMovements = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1009",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [],
    };

    // No StockMovement in DB
    const h = createMockHarness({ reservationDoc: postPrepReservationNoMovements, movements: [] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Cancellation test",
      actorId: managerId,
      source: "ORDER",
    });

    assert.equal(h.getAuditEntries().length, 0, "No audit records may be fabricated without actual qualifying movements");
  });

  test("Test J — Scope guard: line-level cancellation does not trigger whole-order reclassification or audits", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "1010",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    const lineId = new mongoose.Types.ObjectId();

    await releaseOrderInventory(h.conn, orderId, {
      reason: "Item out of stock",
      actorId: managerId,
      source: "LINE",
      lineId,
      station: "KITCHEN",
    });

    assert.equal(h.getAuditEntries().length, 0, "Line-level cancellation is strictly excluded from whole-order audits");
    assert.equal(mov.reason, "SaleDeduction", "Movement must not be reclassified by line-level cancel in this scope");
  });

  // -------------------------------------------------------------------------
  // F-01 & F-02 Regression Tests (WP-3.9.2R-Fix)
  // -------------------------------------------------------------------------

  test("Test K1 (F-01) — Movement with missing item throws and aborts transaction", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "2001",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const malformedMov = {
      _id: new mongoose.Types.ObjectId(),
      item: null, // Missing item!
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [malformedMov] });
    await assert.rejects(
      async () => {
        await releaseOrderInventory(h.conn, orderId, {
          reason: "Cancellation test",
          actorId: managerId,
          source: "ORDER",
        });
      },
      (err) => {
        assert.equal(err.name, "InventoryReservationError");
        assert.equal(err.status, 500);
        assert.equal(err.code, "INVALID_MOVEMENT_DATA");
        return true;
      }
    );

    assert.equal(h.getCommitted(), false);
    assert.equal(h.getAborted(), true);
    assert.equal(malformedMov.reason, "SaleDeduction", "Movement must not be reclassified when validation fails");
    assert.equal(h.getAuditEntries().length, 0);
  });

  test("Test K2 (F-01) — Movement with invalid item ObjectId string throws and aborts transaction", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "2002",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const malformedMov = {
      _id: new mongoose.Types.ObjectId(),
      item: "not-a-valid-object-id",
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [malformedMov] });
    await assert.rejects(
      async () => {
        await releaseOrderInventory(h.conn, orderId, {
          reason: "Cancellation test",
          actorId: managerId,
          source: "ORDER",
        });
      },
      (err) => {
        assert.equal(err.status, 500);
        assert.equal(err.code, "INVALID_MOVEMENT_DATA");
        return true;
      }
    );

    assert.equal(h.getCommitted(), false);
    assert.equal(h.getAborted(), true);
    assert.equal(malformedMov.reason, "SaleDeduction");
    assert.equal(h.getAuditEntries().length, 0);
  });

  test("Test K3 (F-01) — Movement with quantity: 0 throws and aborts transaction", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "2003",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const malformedMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 0,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [malformedMov] });
    await assert.rejects(
      async () => {
        await releaseOrderInventory(h.conn, orderId, {
          reason: "Cancellation test",
          actorId: managerId,
          source: "ORDER",
        });
      },
      (err) => {
        assert.equal(err.status, 500);
        assert.equal(err.code, "INVALID_MOVEMENT_DATA");
        return true;
      }
    );

    assert.equal(h.getCommitted(), false);
    assert.equal(h.getAborted(), true);
    assert.equal(malformedMov.reason, "SaleDeduction");
    assert.equal(h.getAuditEntries().length, 0);
  });

  test("Test K4 (F-01) — Movement with negative quantity throws and aborts transaction", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "2004",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const malformedMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: -2.5,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [malformedMov] });
    await assert.rejects(
      async () => {
        await releaseOrderInventory(h.conn, orderId, {
          reason: "Cancellation test",
          actorId: managerId,
          source: "ORDER",
        });
      },
      (err) => {
        assert.equal(err.status, 500);
        assert.equal(err.code, "INVALID_MOVEMENT_DATA");
        return true;
      }
    );

    assert.equal(h.getCommitted(), false);
    assert.equal(h.getAborted(), true);
    assert.equal(malformedMov.reason, "SaleDeduction");
  });

  test("Test K5 (F-01) — Movement with numeric string, NaN, Infinity, or null quantity throws and aborts transaction", async () => {
    for (const badQty of ["5", "0.25", NaN, Infinity, -Infinity, null, undefined, "not-a-number", true, false, [1], { qty: 1 }]) {
      const postPrepReservation = {
        _id: new mongoose.Types.ObjectId(),
        orderId,
        orderNumber: "2005",
        status: "CONSUMED",
        reservationRevision: 2,
        items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
        operations: [],
        voids: [],
      };

      const malformedMov = {
        _id: new mongoose.Types.ObjectId(),
        item: itemA,
        refOrderId: orderId,
        storeId: "KITCHEN",
        type: "OUT",
        reason: "SaleDeduction",
        quantity: badQty,
        unit: "kg",
      };

      const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [malformedMov] });
      await assert.rejects(
        async () => {
          await releaseOrderInventory(h.conn, orderId, {
            reason: "Cancellation test",
            actorId: managerId,
            source: "ORDER",
          });
        },
        (err) => {
          assert.equal(err.status, 500);
          assert.equal(err.code, "INVALID_MOVEMENT_DATA");
          return true;
        }
      );

      assert.equal(h.getCommitted(), false);
      assert.equal(h.getAborted(), true);
      assert.equal(malformedMov.reason, "SaleDeduction");
    }
  });

  test("Test K6 (F-01) — Multiple qualifying movements where one is malformed: none are reclassified", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "2006",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [
        { inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
        { inventoryItemId: itemB, storeId: "BARISTA", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 },
      ],
      operations: [],
      voids: [],
    };

    const goodMov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const badMov = {
      _id: new mongoose.Types.ObjectId(),
      item: null, // Malformed!
      refOrderId: orderId,
      storeId: "BARISTA",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "L",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [goodMov, badMov] });
    await assert.rejects(
      async () => {
        await releaseOrderInventory(h.conn, orderId, {
          reason: "Cancellation test",
          actorId: managerId,
          source: "ORDER",
        });
      },
      (err) => {
        assert.equal(err.status, 500);
        assert.equal(err.code, "INVALID_MOVEMENT_DATA");
        return true;
      }
    );

    assert.equal(h.getCommitted(), false);
    assert.equal(h.getAborted(), true);
    assert.equal(goodMov.reason, "SaleDeduction", "Good movement must not be partially reclassified");
    assert.equal(badMov.reason, "SaleDeduction");
    assert.equal(h.getAuditEntries().length, 0, "Zero audits must commit on partial validation failure");
  });

  test("Test K7 (F-01) — Valid fractional quantity is preserved accurately", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "2007",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 0.333, consumedQuantity: 0.333 }],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 0.333,
      unit: "kg",
      unitCost: 90,
      totalCost: 29.97,
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Customer cancellation",
      actorId: managerId,
      source: "ORDER",
    });

    assert.equal(h.getCommitted(), true);
    assert.equal(mov.reason, "Waste");
    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].quantityDelta, 0.333);
    assert.equal(audits[0].unit, "kg");
  });

  test("Test L1 (F-02) — Manager actorRole is attributed correctly", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "3001",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Manager void",
      actorId: managerId,
      actorRole: "MANAGER",
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actorRole, "MANAGER");
    assert.equal(String(audits[0].actorId), String(managerId));
  });

  test("Test L2 (F-02) — KITCHEN actorRole is attributed correctly", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "3002",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const kitchenStaffId = new mongoose.Types.ObjectId();
    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Burnt meal voided by chef",
      actorId: kitchenStaffId,
      actorRole: "KITCHEN",
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actorRole, "KITCHEN");
    assert.equal(String(audits[0].actorId), String(kitchenStaffId));
  });

  test("Test L3 (F-02) — BARISTA actorRole is attributed correctly", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "3003",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemB, storeId: "BARISTA", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemB,
      refOrderId: orderId,
      storeId: "BARISTA",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "L",
    };

    const baristaStaffId = new mongoose.Types.ObjectId();
    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Spilled latte voided by barista",
      actorId: baristaStaffId,
      actorRole: "BARISTA",
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actorRole, "BARISTA");
    assert.equal(String(audits[0].actorId), String(baristaStaffId));
  });

  test("Test L4 (F-02) — HOT_DRINK role is accepted and persisted as first-class audit role", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "3004",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemB, storeId: "JEBENA", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemB,
      refOrderId: orderId,
      storeId: "JEBENA",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "pcs",
    };

    const staffId = new mongoose.Types.ObjectId();
    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    // In InventoryAuditService, HOT_DRINK is now in STAFF_ROLES alongside KITCHEN and BARISTA.
    // It must be accepted and persisted as HOT_DRINK, not rejected or nullified.
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Jebena pot cracked",
      actorId: staffId,
      actorRole: "HOT_DRINK",
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actorRole, "HOT_DRINK", "Explicit HOT_DRINK role must be retained in InventoryAudit");
    assert.equal(String(audits[0].actorId), String(staffId));
  });

  test("Test L5 (F-02) — Missing/system actorRole is recorded as null, never defaulted to MANAGER", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "3005",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });
    await releaseOrderInventory(h.conn, orderId, {
      reason: "Automated cleanup",
      actorId: null,
      actorRole: null,
      source: "ORDER",
    });

    const audits = h.getAuditEntries();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actorRole, null, "Missing role must remain null");
    assert.equal(audits[0].actorId, null);
  });

  test("Test L6 — Explicit unknown actorRole fails closed and rejects whole-order cancellation", async () => {
    const postPrepReservation = {
      _id: new mongoose.Types.ObjectId(),
      orderId,
      orderNumber: "3006",
      status: "CONSUMED",
      reservationRevision: 2,
      items: [{ inventoryItemId: itemA, storeId: "KITCHEN", reservedQuantity: 0, requiredQuantity: 1, consumedQuantity: 1 }],
      operations: [],
      voids: [],
    };

    const mov = {
      _id: new mongoose.Types.ObjectId(),
      item: itemA,
      refOrderId: orderId,
      storeId: "KITCHEN",
      type: "OUT",
      reason: "SaleDeduction",
      quantity: 1,
      unit: "kg",
    };

    const staffId = new mongoose.Types.ObjectId();
    const h = createMockHarness({ reservationDoc: postPrepReservation, movements: [mov] });

    // 1. releaseOrderInventory() rejects with status 400 for unknown actorRole "SUPERVISOR"
    await assert.rejects(
      async () => {
        await releaseOrderInventory(h.conn, orderId, {
          reason: "Station cleanup",
          actorId: staffId,
          actorRole: "SUPERVISOR",
          source: "ORDER",
        });
      },
      (err) => {
        assert.equal(err.status, 400);
        assert.ok(err.message.includes("actorRole must be one of WAITER, KITCHEN, BARISTA, HOT_DRINK, MANAGER"));
        return true;
      }
    );

    // 2. The transaction aborts/rolls back
    assert.equal(h.getCommitted(), false, "Transaction must not be committed on validation failure");
    assert.equal(h.getAborted(), true, "Transaction must be aborted on validation failure");

    // 3. No qualifying StockMovement remains reclassified as Waste
    assert.equal(mov.reason, "SaleDeduction", "StockMovement must remain SaleDeduction when aborted");
    assert.equal(mov.voidReason, undefined, "StockMovement voidReason must not be set");

    // 4. No InventoryAudit record is persisted
    const audits = h.getAuditEntries();
    assert.equal(audits.length, 0, "No audit record must be persisted when audit validation fails");

    // 5. No unsupported role is attributed to HOT_DRINK, KITCHEN, BARISTA, or MANAGER
    assert.ok(!audits.some((a) => ["HOT_DRINK", "KITCHEN", "BARISTA", "MANAGER"].includes(a.actorRole)));
  });
});
