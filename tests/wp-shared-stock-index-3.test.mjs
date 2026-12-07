import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { StockMovementSchema, getStockMovementModel } from "../lib/models/StockMovement.js";
import {
  buildSaleDeductionIdempotencyKey,
  validateSaleDeductionConsumingStation,
} from "../lib/menuStation.js";
import { consumeReservedStock, InventoryBalanceError } from "../lib/inventoryBalanceWriter.js";
import { buildIndexPlan, findLegacyConflicts } from "../lib/indexDeploymentPlan.js";

const ORDER_ID = "507f1f77bcf86cd799439011";
const ITEM_ID = "507f1f77bcf86cd799439022";

function makeMockConsumeConn({ onCreate } = {}) {
  const InventoryItemModel = {
    findById() {
      return {
        session() {
          return Promise.resolve({
            _id: ITEM_ID,
            stores: null,
            currentStock: 10,
            reservedStock: 5,
            cost: 20,
            unit: "pcs",
          });
        },
      };
    },
    async updateOne() {
      return { modifiedCount: 1 };
    },
  };
  const StockMovementModel = {
    async create(docs) {
      if (onCreate) onCreate(docs);
      return [{ _id: "mov-1", ...docs[0] }];
    },
  };
  return {
    models: {
      InventoryItem: InventoryItemModel,
      StockMovement: StockMovementModel,
    },
    model(name) {
      return this.models[name];
    },
  };
}

test("WP-SHARED-STOCK-INDEX-3A: StockMovement Index & Fail-Closed Station-Scoped Idempotency", async (t) => {
  await t.test("1-3. Schema declares 4-field compound unique index with exact partial filter and preserves idempotencyKey index", () => {
    const indexes = StockMovementSchema.indexes();

    const compoundIdx = indexes.find(
      ([key]) =>
        key.refOrderId === 1 &&
        key.reason === 1 &&
        key.item === 1 &&
        key.consumingStation === 1
    );
    assert.ok(compoundIdx, "Expected 4-field compound index on StockMovementSchema");
    assert.deepEqual(Object.keys(compoundIdx[0]), [
      "refOrderId",
      "reason",
      "item",
      "consumingStation",
    ]);
    assert.equal(compoundIdx[1].unique, true);
    assert.deepEqual(compoundIdx[1].partialFilterExpression, {
      refOrderId: { $type: "objectId" },
    });

    const old3Field = indexes.find(
      ([key]) =>
        key.refOrderId === 1 &&
        key.reason === 1 &&
        key.item === 1 &&
        key.consumingStation === undefined
    );
    assert.equal(old3Field, undefined, "Old 3-field compound index must be replaced");

    const idempIdx = indexes.find(([key]) => key.idempotencyKey === 1);
    assert.ok(idempIdx, "Expected idempotencyKey unique index to be preserved");
    assert.equal(idempIdx[1].unique, true);
    assert.deepEqual(idempIdx[1].partialFilterExpression, {
      idempotencyKey: { $type: "string" },
    });
  });

  await t.test("4-5. Canonical stations produce exact distinct deterministic keys; null/undefined use legacy key", () => {
    const k1 = buildSaleDeductionIdempotencyKey({
      orderId: ORDER_ID,
      itemId: ITEM_ID,
      consumingStation: "KITCHEN",
    });
    const k2 = buildSaleDeductionIdempotencyKey({
      orderId: ORDER_ID,
      itemId: ITEM_ID,
      consumingStation: " kitchen ",
    });
    assert.equal(k1, `sale:${ORDER_ID}:${ITEM_ID}:KITCHEN`);
    assert.equal(k1, k2);

    const b1 = buildSaleDeductionIdempotencyKey({
      orderId: ORDER_ID,
      itemId: ITEM_ID,
      consumingStation: "BARISTA",
    });
    const j1 = buildSaleDeductionIdempotencyKey({
      orderId: ORDER_ID,
      itemId: ITEM_ID,
      consumingStation: "HOT_DRINK",
    });
    assert.equal(b1, `sale:${ORDER_ID}:${ITEM_ID}:BARISTA`);
    assert.equal(j1, `sale:${ORDER_ID}:${ITEM_ID}:HOT_DRINK`);
    assert.equal(new Set([k1, b1, j1]).size, 3);

    assert.equal(
      buildSaleDeductionIdempotencyKey({ orderId: ORDER_ID, itemId: ITEM_ID, consumingStation: null }),
      `sale:${ORDER_ID}:${ITEM_ID}`
    );
    assert.equal(
      buildSaleDeductionIdempotencyKey({ orderId: ORDER_ID, itemId: ITEM_ID }),
      `sale:${ORDER_ID}:${ITEM_ID}`
    );
  });

  await t.test("6. Invalid non-null consumingStation values fail closed and never fall back to legacy key", () => {
    for (const invalid of ["", "   ", "MAIN", "JEBENA", "EXTRA", "UNKNOWN", "KITCHEN:SPOOF", 123]) {
      assert.throws(
        () => validateSaleDeductionConsumingStation(invalid),
        (err) => err?.code === "INVALID_CONSUMING_STATION" && err?.status === 400
      );
      assert.throws(
        () =>
          buildSaleDeductionIdempotencyKey({
            orderId: ORDER_ID,
            itemId: ITEM_ID,
            consumingStation: invalid,
          }),
        (err) => err?.code === "INVALID_CONSUMING_STATION" && err?.status === 400,
        `Invalid station '${String(invalid)}' must reject instead of returning legacy key`
      );
    }
  });

  await t.test("7. consumeReservedStock rejects invalid non-null station even when caller supplies a legacy/precomputed idempotencyKey", async () => {
    let dbWriteAttempted = false;
    const conn = makeMockConsumeConn({
      onCreate: () => {
        dbWriteAttempted = true;
      },
    });
    const fakeSession = { inTransaction: () => true };

    for (const invalid of ["", "MAIN", "JEBENA", "EXTRA", "UNKNOWN"]) {
      await assert.rejects(
        () =>
          consumeReservedStock(conn, {
            itemId: ITEM_ID,
            orderId: ORDER_ID,
            quantity: 1,
            consumingStation: invalid,
            idempotencyKey: `sale:${ORDER_ID}:${ITEM_ID}`, // precomputed legacy bypass attempt
            session: fakeSession,
          }),
        (err) =>
          err instanceof InventoryBalanceError &&
          err.code === "INVALID_CONSUMING_STATION" &&
          err.status === 400
      );
    }
    assert.equal(dbWriteAttempted, false, "No StockMovement may be created on invalid consumingStation");
  });

  await t.test("8. Valid precomputed station-scoped key is not double-suffixed in consumeReservedStock", async () => {
    let createdDocs = null;
    const conn = makeMockConsumeConn({
      onCreate: (docs) => {
        createdDocs = docs;
      },
    });
    const fakeSession = { inTransaction: () => true };
    const precomputed = `sale:${ORDER_ID}:${ITEM_ID}:KITCHEN`;

    const res = await consumeReservedStock(conn, {
      itemId: ITEM_ID,
      orderId: ORDER_ID,
      quantity: 1,
      consumingStation: "KITCHEN",
      idempotencyKey: precomputed,
      session: fakeSession,
    });
    assert.equal(res.success, true);
    assert.equal(createdDocs[0].idempotencyKey, precomputed);
  });

  await t.test("9. Both consumeOrderInventory and consumeReservedStock enforce identical validation without || null coercion", () => {
    const writerSrc = fs.readFileSync(
      path.join(process.cwd(), "lib", "inventoryBalanceWriter.js"),
      "utf8"
    );
    assert.ok(writerSrc.includes("validateSaleDeductionConsumingStation(consumingStation)"));
    assert.ok(writerSrc.includes("buildSaleDeductionIdempotencyKey({ orderId, itemId, consumingStation: validatedStation })"));
    const dupMatches = writerSrc.match(/DUPLICATE_SALE_DEDUCTION/g) || [];
    assert.equal(dupMatches.length, 2);

    const resSvcSrc = fs.readFileSync(
      path.join(process.cwd(), "lib", "inventoryReservationService.js"),
      "utf8"
    );
    const consumeSrc = resSvcSrc.slice(
      resSvcSrc.indexOf("export async function consumeOrderInventory")
    );
    const consumeCallSrc = consumeSrc.slice(
      consumeSrc.indexOf("const idempotencyKey = buildSaleDeductionIdempotencyKey"),
      consumeSrc.indexOf("if (consumeResult?.success)")
    );
    assert.ok(consumeCallSrc.includes("consumingStation: it.consumingStation,"));
    assert.equal(
      consumeCallSrc.includes("consumingStation: it.consumingStation || null"),
      false,
      "Empty string consumingStation must not be coerced to null in consumeOrderInventory"
    );
  });

  await t.test("10. Index deployment planner recognizes new 4-field index and fails closed if old 3-field prefix remains", () => {
    const mockConn = {
      models: {},
      model(name, schema) {
        this.models[name] = { schema };
        return this.models[name];
      },
    };
    const model = getStockMovementModel(mockConn);
    const plan = buildIndexPlan(model);
    const fourField = plan.find((p) => p.name === "refOrderId_1_reason_1_item_1_consumingStation_1");
    assert.ok(fourField);

    const conflictsOldPresent = findLegacyConflicts(
      [
        {
          name: "refOrderId_1_reason_1_item_1",
          key: { refOrderId: 1, reason: 1, item: 1 },
          options: { unique: true, partialFilterExpression: { refOrderId: { $type: "objectId" } } },
        },
        {
          name: "idempotencyKey_1",
          key: { idempotencyKey: 1 },
          options: { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
        },
      ],
      plan
    );
    assert.equal(conflictsOldPresent.length, 1);
    assert.equal(conflictsOldPresent[0].kind, "SUPERSEDED_PREFIX");
  });
});
