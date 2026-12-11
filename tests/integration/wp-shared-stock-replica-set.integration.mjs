// BONO WP-SHARED-STOCK-RS-1 — Isolated Replica-Set Integration Test Suite
//
// NOT RUN BY DEFAULT. Requires an isolated MongoDB replica set via
// POS_REPLICA_TEST_MONGODB_URI and never falls back to MONGODB_URI,
// ROOM_MONGODB_URI, or .env files.
//
// Execute only with explicit authorization:
//   npm run test:shared-stock:rs
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import mongoose from "mongoose";
import {
  closeIsolatedReplicaSetConnection,
  openIsolatedReplicaSetConnection,
} from "../helpers/pos-replica-set-harness.mjs";
import { getOrderModel } from "@/lib/models/Order";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getInventoryReservationModel } from "@/lib/models/InventoryReservation";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { getRecipeModel } from "@/lib/models/Recipe";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getStaffModel } from "@/lib/models/Staff";
import { getInventoryAuditModel } from "@/lib/models/InventoryAudit";
import { hashPin } from "@/lib/pinCrypto";
import {
  validateInventoryItemCreate,
  validateInventoryItemUpdate,
  STOCK_ACCESS_INELIGIBLE_CODE,
} from "@/lib/inventoryValidation";
import { updateInventoryItem } from "@/lib/inventoryItemWriteService";
import { createRecipe } from "@/lib/recipeWriteService";
import {
  ensureOrderInventoryReservation,
  reconcileOrderInventory,
  consumeOrderInventory,
  releaseOrderInventory,
} from "@/lib/inventoryReservationService";
import { consumeReservedStock } from "@/lib/inventoryBalanceWriter";
import { buildSaleDeductionIdempotencyKey } from "@/lib/menuStation";

const hasTestUri = Boolean(String(process.env.POS_REPLICA_TEST_MONGODB_URI || "").trim());

describe("WP-SHARED-STOCK-RS-1 Replica-Set Integration Suite", { skip: !hasTestUri }, () => {
  let handle = null;
  let conn = null;
  let manager;

  before(async () => {
    handle = await openIsolatedReplicaSetConnection(process.env);
    conn = handle.conn;
    await Promise.all([
      getOrderModel(conn).createIndexes(),
      getInventoryItemModel(conn).createIndexes(),
      getInventoryReservationModel(conn).createIndexes(),
      getStockMovementModel(conn).createIndexes(),
      getRecipeModel(conn).createIndexes(),
      getMenuItemModel(conn).createIndexes(),
      getInventoryAuditModel(conn).createIndexes(),
    ]);
  });

  after(async () => {
    await closeIsolatedReplicaSetConnection(handle);
  });

  beforeEach(async () => {
    await Promise.all([
      getOrderModel(conn).deleteMany({}),
      getInventoryItemModel(conn).deleteMany({}),
      getInventoryReservationModel(conn).deleteMany({}),
      getStockMovementModel(conn).deleteMany({}),
      getRecipeModel(conn).deleteMany({}),
      getMenuItemModel(conn).deleteMany({}),
      getStaffModel(conn).deleteMany({}),
      getInventoryAuditModel(conn).deleteMany({}),
    ]);

    manager = await getStaffModel(conn).create({
      name: "RS Manager",
      role: "MANAGER",
      pinHash: hashPin("9999"),
      isActive: true,
    });
  });

  describe("B. StockMovement 3-Field -> 4-Field Index Coexistence & Enforcement", () => {
    test("3-field blocks coexistence even with 4-field built; dropping 3-field enables multi-station coexistence while preserving same-station & legacy null E11000", async () => {
      const StockMovement = getStockMovementModel(conn);
      const col = conn.collection("stockmovements");

      // 1. Replace schema 4-field index with legacy 3-field index on isolated test collection
      await col.dropIndex("refOrderId_1_reason_1_item_1_consumingStation_1").catch(() => {});
      await col.createIndex(
        { refOrderId: 1, reason: 1, item: 1 },
        {
          name: "refOrderId_1_reason_1_item_1",
          unique: true,
          partialFilterExpression: { refOrderId: { $type: "objectId" } },
        }
      );

      const orderId = new mongoose.Types.ObjectId();
      const itemId = new mongoose.Types.ObjectId();

      // 2. Legacy 3-field index rejects second station row for same (order, SaleDeduction, item)
      await StockMovement.create({
        item: itemId,
        type: "OUT",
        quantity: 1,
        reason: "SaleDeduction",
        refOrderId: orderId,
        consumingStation: "KITCHEN",
        idempotencyKey: buildSaleDeductionIdempotencyKey({ orderId, itemId, consumingStation: "KITCHEN" }),
      });

      await assert.rejects(
        () =>
          StockMovement.create({
            item: itemId,
            type: "OUT",
            quantity: 1,
            reason: "SaleDeduction",
            refOrderId: orderId,
            consumingStation: "BARISTA",
            idempotencyKey: buildSaleDeductionIdempotencyKey({ orderId, itemId, consumingStation: "BARISTA" }),
          }),
        (err) => err?.code === 11000
      );

      // 3. Build 4-field index while 3-field remains -> 3-field STILL blocks multi-station coexistence
      await col.createIndex(
        { refOrderId: 1, reason: 1, item: 1, consumingStation: 1 },
        {
          name: "refOrderId_1_reason_1_item_1_consumingStation_1",
          unique: true,
          partialFilterExpression: { refOrderId: { $type: "objectId" } },
        }
      );
      await assert.rejects(
        () =>
          StockMovement.create({
            item: itemId,
            type: "OUT",
            quantity: 1,
            reason: "SaleDeduction",
            refOrderId: orderId,
            consumingStation: "BARISTA",
            idempotencyKey: buildSaleDeductionIdempotencyKey({ orderId, itemId, consumingStation: "BARISTA" }),
          }),
        (err) => err?.code === 11000
      );

      // 4. Drop ONLY the legacy 3-field index
      await col.dropIndex("refOrderId_1_reason_1_item_1");

      // 5. Multi-station (KITCHEN + BARISTA) now coexist
      await StockMovement.create({
        item: itemId,
        type: "OUT",
        quantity: 1,
        reason: "SaleDeduction",
        refOrderId: orderId,
        consumingStation: "BARISTA",
        idempotencyKey: buildSaleDeductionIdempotencyKey({ orderId, itemId, consumingStation: "BARISTA" }),
      });

      // 6. Same-station duplicate rejects with E11000
      await assert.rejects(
        () =>
          StockMovement.create({
            item: itemId,
            type: "OUT",
            quantity: 1,
            reason: "SaleDeduction",
            refOrderId: orderId,
            consumingStation: "KITCHEN",
            idempotencyKey: `alt-key-${Date.now()}`,
          }),
        (err) => err?.code === 11000
      );

      // 7. Legacy null/missing consumingStation uniqueness preserved
      const legacyOrderId = new mongoose.Types.ObjectId();
      await StockMovement.create({
        item: itemId,
        type: "OUT",
        quantity: 1,
        reason: "SaleDeduction",
        refOrderId: legacyOrderId,
        idempotencyKey: buildSaleDeductionIdempotencyKey({ orderId: legacyOrderId, itemId, consumingStation: null }),
      });
      await assert.rejects(
        () =>
          StockMovement.create({
            item: itemId,
            type: "OUT",
            quantity: 1,
            reason: "SaleDeduction",
            refOrderId: legacyOrderId,
            consumingStation: null,
            idempotencyKey: `alt-legacy-${Date.now()}`,
          }),
        (err) => err?.code === 11000
      );

      // 8. idempotencyKey unique index remains enforced
      const otherOrderId = new mongoose.Types.ObjectId();
      await assert.rejects(
        () =>
          StockMovement.create({
            item: itemId,
            type: "OUT",
            quantity: 1,
            reason: "SaleDeduction",
            refOrderId: otherOrderId,
            consumingStation: "HOT_DRINK",
            idempotencyKey: buildSaleDeductionIdempotencyKey({ orderId, itemId, consumingStation: "KITCHEN" }),
          }),
        (err) => err?.code === 11000
      );
    });
  });

  describe("C. Stock Access, Recipe Validation & Active Reservation Downgrade Protection", () => {
    test("Legacy missing stockAccess behaves as OWN_STATION; SHARED enables all 3 stations; active Recipe & Reservation block downgrade", async () => {
      const InventoryItem = getInventoryItemModel(conn);
      const MenuItem = getMenuItemModel(conn);
      const Recipe = getRecipeModel(conn);

      // Validation rejects unsupported stockGroup, invalid stockAccess, and SHARED without eligible stockGroup
      const unsupportedGroupRes = validateInventoryItemCreate({
        name: "Bad Group",
        category: "Misc",
        unit: "pcs",
        stockGroup: "EXTRA",
        stockAccess: "SHARED",
      });
      assert.equal(typeof unsupportedGroupRes.error, "string");
      assert.equal(unsupportedGroupRes.data, undefined);

      const invalidAccessRes = validateInventoryItemCreate({
        name: "Bad Access",
        category: "Dairy",
        unit: "l",
        stockGroup: "KITCHEN",
        stockAccess: "GLOBAL",
      });
      assert.equal(typeof invalidAccessRes.error, "string");
      assert.equal(invalidAccessRes.data, undefined);

      const ineligibleSharedRes = validateInventoryItemCreate({
        name: "No Group Shared",
        category: "Dairy",
        unit: "l",
        stockAccess: "SHARED",
      });
      assert.equal(typeof ineligibleSharedRes.error, "string");
      assert.equal(ineligibleSharedRes.code, STOCK_ACCESS_INELIGIBLE_CODE);

      // Legacy item without stockAccess
      const milk = await InventoryItem.create({
        name: "Whole Milk",
        category: "Dairy",
        stockGroup: "KITCHEN",
        unit: "l",
        currentStock: 10,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 10, reserved: 0, generation: 0 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      });
      await InventoryItem.updateOne({ _id: milk._id }, { $unset: { stockAccess: 1 } });

      const [menuK, menuB, menuJ] = await MenuItem.create([
        { name: { en: "Pasta" }, price: 200, categoryType: "FOOD", station: "KITCHEN", targetStation: "KITCHEN", inventoryPolicy: "TRACKED" },
        { name: { en: "Latte" }, price: 120, categoryType: "DRINK", station: "BARISTA", targetStation: "BARISTA", inventoryPolicy: "TRACKED" },
        { name: { en: "Spiced Tea" }, price: 90, categoryType: "HOT_DRINK", station: "HOT_DRINK", targetStation: "HOT_DRINK", inventoryPolicy: "TRACKED" },
      ]);

      // OWN_STATION blocks BARISTA recipe
      await assert.rejects(
        () =>
          createRecipe(conn, {
            menuItemId: String(menuB._id),
            ingredients: [{ inventoryItemId: String(milk._id), quantity: 0.2, unit: "l" }],
          }),
        (err) => err?.code === "RECIPE_STOCK_AREA_MISMATCH"
      );

      // Upgrade to SHARED via updateInventoryItem -> allows KITCHEN, BARISTA, HOT_DRINK
      const upgradeCheck = validateInventoryItemUpdate({ stockAccess: "SHARED" });
      assert.equal(upgradeCheck.ok, true);
      await updateInventoryItem(conn, {
        itemId: String(milk._id),
        data: upgradeCheck.data,
        actor: { staffId: String(manager._id), role: "MANAGER" },
      });

      await createRecipe(conn, {
        menuItemId: String(menuK._id),
        ingredients: [{ inventoryItemId: String(milk._id), quantity: 0.3, unit: "l" }],
      });
      const baristaRecipe = await createRecipe(conn, {
        menuItemId: String(menuB._id),
        ingredients: [{ inventoryItemId: String(milk._id), quantity: 0.2, unit: "l" }],
      });
      await createRecipe(conn, {
        menuItemId: String(menuJ._id),
        ingredients: [{ inventoryItemId: String(milk._id), quantity: 0.1, unit: "l" }],
      });

      // Active BARISTA recipe blocks SHARED -> OWN_STATION downgrade (409)
      const downgradeData = validateInventoryItemUpdate({ stockAccess: "OWN_STATION" }).data;
      await assert.rejects(
        () =>
          updateInventoryItem(conn, {
            itemId: String(milk._id),
            data: downgradeData,
            actor: { staffId: String(manager._id), role: "MANAGER" },
          }),
        (err) => err?.status === 409 && err?.code === "STOCK_ACCESS_IN_USE"
      );

      // Reserve BARISTA order, then deactivate BARISTA/JEBENA recipes -> active reservation STILL blocks downgrade
      const orderId = new mongoose.Types.ObjectId();
      const res = await ensureOrderInventoryReservation(conn, {
        _id: orderId,
        items: [{ itemId: menuB._id, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" }],
        inventoryRecipeSnapshot: {
          recipes: [{ menuItemId: menuB._id, ingredients: [{ inventoryItemId: milk._id, quantity: 0.2, unit: "l" }] }],
        },
      });
      assert.equal(res.status, "RESERVED");

      await Recipe.updateMany(
        { menuItemId: { $in: [menuB._id, menuJ._id] } },
        { $set: { isActive: false } }
      );
      await assert.rejects(
        () =>
          updateInventoryItem(conn, {
            itemId: String(milk._id),
            data: downgradeData,
            actor: { staffId: String(manager._id), role: "MANAGER" },
          }),
        (err) => err?.status === 409 && err?.code === "ACTIVE_CROSS_STATION_RESERVATION"
      );

      // Persisted state unchanged after failed downgrade
      const afterMilk = await InventoryItem.findById(milk._id).lean();
      assert.equal(afterMilk.stockAccess, "SHARED");
      assert.equal(afterMilk.reservedStock, 0.2);

      // Suppress unused variable warning for baristaRecipe
      assert.ok(baristaRecipe);
    });

    test("Concurrent downgrade vs reservation serializes safely without invariant violation", async () => {
      const InventoryItem = getInventoryItemModel(conn);
      const InventoryReservation = getInventoryReservationModel(conn);
      const MenuItem = getMenuItemModel(conn);

      const milk = await InventoryItem.create({
        name: "Concurrent Milk",
        category: "Dairy",
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        unit: "l",
        currentStock: 5,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 5, reserved: 0, generation: 0 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      });
      const menuB = await MenuItem.create({
        name: { en: "Latte" },
        price: 120,
        categoryType: "DRINK",
        station: "BARISTA",
        targetStation: "BARISTA",
        inventoryPolicy: "TRACKED",
      });

      const orderId = new mongoose.Types.ObjectId();
      const downgradeData = validateInventoryItemUpdate({ stockAccess: "OWN_STATION" }).data;

      // Note: Promise.allSettled without production fault-injection hooks cannot guarantee
      // deterministic interleaving on every execution; we strictly assert both winner/loser
      // contracts and persisted invariants.
      const [resOutcome, downOutcome] = await Promise.allSettled([
        ensureOrderInventoryReservation(conn, {
          _id: orderId,
          items: [{ itemId: menuB._id, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" }],
          inventoryRecipeSnapshot: {
            recipes: [{ menuItemId: menuB._id, ingredients: [{ inventoryItemId: milk._id, quantity: 0.5, unit: "l" }] }],
          },
        }),
        updateInventoryItem(conn, {
          itemId: String(milk._id),
          data: downgradeData,
          actor: { staffId: String(manager._id), role: "MANAGER" },
        }),
      ]);

      const finalMilk = await InventoryItem.findById(milk._id).lean();
      const finalRes = await InventoryReservation.findOne({ orderId }).lean();
      assert.ok(finalMilk.currentStock >= finalMilk.reservedStock);
      assert.ok(finalMilk.reservedStock >= 0);

      if (resOutcome.status === "rejected") {
        assert.equal(resOutcome.reason?.status, 409);
      }
      if (downOutcome.status === "rejected") {
        assert.equal(downOutcome.reason?.status, 409);
        assert.ok(
          ["ACTIVE_CROSS_STATION_RESERVATION", "INVENTORY_ITEM_CHANGED"].includes(downOutcome.reason?.code),
          `Unexpected downgrade rejection code: ${downOutcome.reason?.code}`
        );
      }

      if (resOutcome.status === "fulfilled" && resOutcome.value?.status === "RESERVED") {
        assert.equal(downOutcome.status, "rejected");
        assert.equal(finalMilk.stockAccess, "SHARED");
        assert.equal(finalMilk.reservedStock, 0.5);
        assert.equal(finalRes?.status, "RESERVED");
      } else {
        assert.equal(downOutcome.status, "fulfilled");
        assert.equal(finalMilk.stockAccess, "OWN_STATION");
        assert.ok(Math.abs(finalMilk.reservedStock) < 1e-9, `reservedStock=${finalMilk.reservedStock}`);
        if (resOutcome.status === "fulfilled") {
          assert.equal(resOutcome.value?.status, "INSUFFICIENT_STOCK");
        }
        assert.ok(!finalRes || finalRes.status !== "RESERVED");
      }
    });
  });

  describe("D & E. Multi-Station Lifecycle, All-or-Nothing, Rollback, Consumption & Idempotency", () => {
    test("Multi-station KITCHEN + BARISTA + HOT_DRINK reserve, reconcile, consume, idempotent retry, and void", async () => {
      const InventoryItem = getInventoryItemModel(conn);
      const InventoryReservation = getInventoryReservationModel(conn);
      const StockMovement = getStockMovementModel(conn);
      const InventoryAudit = getInventoryAuditModel(conn);
      const milk = await InventoryItem.create({
        name: "Shared Milk",
        category: "Dairy",
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        unit: "l",
        cost: 60,
        currentStock: 5,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 2, reserved: 0, generation: 0 },
          KITCHEN: { onHand: 1.5, reserved: 0, generation: 0 },
          BARISTA: { onHand: 1.5, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      });

      const orderId = new mongoose.Types.ObjectId();
      const mK = new mongoose.Types.ObjectId();
      const mB = new mongoose.Types.ObjectId();
      const mJ = new mongoose.Types.ObjectId();

      const order = {
        _id: orderId,
        items: [
          { itemId: mK, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
          { itemId: mB, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
          { itemId: mJ, name: "Tea", quantity: 1, station: "HOT_DRINK", inventoryPolicySnapshot: "TRACKED" },
        ],
        inventoryRecipeSnapshot: {
          recipes: [
            { menuItemId: mK, ingredients: [{ inventoryItemId: milk._id, quantity: 0.5, unit: "l" }] },
            { menuItemId: mB, ingredients: [{ inventoryItemId: milk._id, quantity: 0.4, unit: "l" }] },
            { menuItemId: mJ, ingredients: [{ inventoryItemId: milk._id, quantity: 0.3, unit: "l" }] },
          ],
        },
      };

      const reserved = await ensureOrderInventoryReservation(conn, order);
      assert.equal(reserved.status, "RESERVED");
      assert.equal(reserved.items.length, 3);

      // Verify persisted reservation & item store balances after reserve (0.5 + 0.4 + 0.3 = 1.2)
      const persistedAfterReserve = await InventoryReservation.findOne({ orderId }).lean();
      assert.equal(persistedAfterReserve.status, "RESERVED");
      assert.equal(persistedAfterReserve.items.length, 3);
      const itemAfterReserve = await InventoryItem.findById(milk._id).lean();
      assert.equal(itemAfterReserve.reservedStock, 1.2);
      const storeReservedAfterReserve =
        itemAfterReserve.stores.MAIN.reserved +
        itemAfterReserve.stores.KITCHEN.reserved +
        itemAfterReserve.stores.BARISTA.reserved +
        itemAfterReserve.stores.JEBENA.reserved;
      assert.equal(Math.round(storeReservedAfterReserve * 1000) / 1000, 1.2);

      // Reconcile increasing KITCHEN demand (0.5 -> 1.0; total 1.0 + 0.4 + 0.3 = 1.7)
      order.items[0].quantity = 2;
      const reconciled = await reconcileOrderInventory(conn, order);
      assert.equal(reconciled.status, "RESERVED");

      const persistedAfterReconcile = await InventoryReservation.findOne({ orderId }).lean();
      assert.equal(persistedAfterReconcile.items.length, 3);
      const kitchenRow = persistedAfterReconcile.items.find((it) => it.consumingStation === "KITCHEN");
      const baristaRow = persistedAfterReconcile.items.find((it) => it.consumingStation === "BARISTA");
      const hotDrinkRow = persistedAfterReconcile.items.find((it) => it.consumingStation === "HOT_DRINK");
      assert.equal(kitchenRow.requiredQuantity, 1);
      assert.equal(kitchenRow.reservedQuantity, 1);
      assert.equal(baristaRow.reservedQuantity, 0.4);
      assert.equal(hotDrinkRow.reservedQuantity, 0.3);
      const itemAfterReconcile = await InventoryItem.findById(milk._id).lean();
      assert.equal(itemAfterReconcile.reservedStock, 1.7);

      // Consume -> 3 distinct SaleDeduction movements attributed to KITCHEN, BARISTA, HOT_DRINK
      const consumed = await consumeOrderInventory(conn, order, { actorId: manager._id, trigger: "PREPARING" });
      assert.equal(consumed.success, true);
      assert.equal(consumed.movements, 3);

      const movements = await StockMovement.find({ refOrderId: orderId, reason: "SaleDeduction" }).lean();
      assert.equal(movements.length, 3);
      assert.deepEqual(movements.map((m) => m.consumingStation).sort(), ["BARISTA", "HOT_DRINK", "KITCHEN"]);
      const qtyByStation = new Map(movements.map((m) => [m.consumingStation, m.quantity]));
      assert.equal(qtyByStation.get("KITCHEN"), 1);
      assert.equal(qtyByStation.get("BARISTA"), 0.4);
      assert.equal(qtyByStation.get("HOT_DRINK"), 0.3);

      const itemAfterConsume = await InventoryItem.findById(milk._id).lean();
      assert.equal(Math.round(itemAfterConsume.currentStock * 1000) / 1000, 3.3);
      // Float subtraction of 1.2/1.7 can leave a ~1e-16 residue; the product
      // treats |reserved| below its QTY_EPSILON as zero, so assert the same.
      assert.ok(Math.abs(itemAfterConsume.reservedStock) < 1e-9, `reservedStock=${itemAfterConsume.reservedStock}`);
      assert.ok(Math.abs(itemAfterConsume.stores.MAIN.reserved) < 1e-9);
      assert.ok(Math.abs(itemAfterConsume.stores.KITCHEN.reserved) < 1e-9);
      assert.ok(Math.abs(itemAfterConsume.stores.BARISTA.reserved) < 1e-9);
      assert.ok(Math.abs(itemAfterConsume.stores.JEBENA.reserved) < 1e-9);

      const resAfterConsume = await InventoryReservation.findOne({ orderId }).lean();
      assert.equal(resAfterConsume.status, "CONSUMED");

      // Retry consumption is idempotent (no new movements or stock mutations)
      const retry = await consumeOrderInventory(conn, order, { actorId: manager._id, trigger: "PAYMENT" });
      assert.equal(retry.success, true);
      assert.equal(retry.skipped, true);
      assert.equal(await StockMovement.countDocuments({ refOrderId: orderId, reason: "SaleDeduction" }), 3);
      const itemAfterRetry = await InventoryItem.findById(milk._id).lean();
      assert.equal(Math.round(itemAfterRetry.currentStock * 1000) / 1000, 3.3);

      // Invalid non-null station fails closed before mutation
      const session = await conn.startSession();
      try {
        await session.withTransaction(async () => {
          await assert.rejects(
            () =>
              consumeReservedStock(conn, {
                itemId: milk._id,
                storeId: "MAIN",
                quantity: 0.1,
                orderId: new mongoose.Types.ObjectId(),
                consumingStation: "UNKNOWN",
                session,
              }),
            (err) => err?.code === "INVALID_CONSUMING_STATION"
          );
        });
      } finally {
        await session.endSession();
      }
      assert.equal(await StockMovement.countDocuments({ refOrderId: orderId }), 3);

      // Post-preparation void reclassifies all 3 SaleDeduction movements to Waste
      const voided = await releaseOrderInventory(conn, order, {
        reason: "CUSTOMER_CANCELLED",
        actorId: manager._id,
        source: "ORDER",
      });
      assert.ok(voided.voidedAt);
      assert.equal(await StockMovement.countDocuments({ refOrderId: orderId, reason: "SaleDeduction" }), 0);

      const wasteRows = await StockMovement.find({ refOrderId: orderId, reason: "Waste" }).lean();
      assert.equal(wasteRows.length, 3);
      assert.deepEqual(wasteRows.map((m) => m.consumingStation).sort(), ["BARISTA", "HOT_DRINK", "KITCHEN"]);
      for (const w of wasteRows) {
        assert.equal(String(w.item), String(milk._id));
        assert.equal(w.unit, "l");
        assert.ok(w.storeId);
        assert.ok(w.voidedAt);
        assert.equal(w.voidReason, "CUSTOMER_CANCELLED");
        assert.equal(String(w.voidedBy), String(manager._id));
      }

      const wasteAudits = await InventoryAudit.find({
        item: milk._id,
        action: "WASTE",
      }).lean();
      assert.equal(wasteAudits.length, 3);
      const auditCorrIds = new Set(wasteAudits.map((a) => String(a.correlationId)));
      for (const w of wasteRows) {
        assert.ok(auditCorrIds.has(String(w._id)));
      }

      const itemAfterVoid = await InventoryItem.findById(milk._id).lean();
      assert.equal(Math.round(itemAfterVoid.currentStock * 1000) / 1000, 3.3);
      // 0.5 + 0.4 + 0.3 releases can leave a ~1e-16 float residue.
      assert.ok(Math.abs(itemAfterVoid.reservedStock) < 1e-9, `reservedStock=${itemAfterVoid.reservedStock}`);

      const resAfterVoid = await InventoryReservation.findOne({ orderId }).lean();
      assert.equal(resAfterVoid.voids.length, 1);
      assert.equal(resAfterVoid.voids[0].source, "ORDER");

      // Idempotent retry of post-preparation void creates no duplicate Waste or Audit rows
      await releaseOrderInventory(conn, order, {
        reason: "CUSTOMER_CANCELLED",
        actorId: manager._id,
        source: "ORDER",
      });
      assert.equal(await StockMovement.countDocuments({ refOrderId: orderId, reason: "Waste" }), 3);
      assert.equal(await InventoryAudit.countDocuments({ item: milk._id, action: "WASTE" }), 3);
      const resAfterSecondVoid = await InventoryReservation.findOne({ orderId }).lean();
      assert.equal(resAfterSecondVoid.voids.length, 1);
      const itemAfterSecondVoid = await InventoryItem.findById(milk._id).lean();
      assert.equal(Math.round(itemAfterSecondVoid.currentStock * 1000) / 1000, 3.3);
    });

    test("All-or-nothing insufficient stock leaves zero partial holds on canonical item and stores", async () => {
      const InventoryItem = getInventoryItemModel(conn);
      const InventoryReservation = getInventoryReservationModel(conn);
      const StockMovement = getStockMovementModel(conn);

      const milk = await InventoryItem.create({
        name: "Constrained Milk",
        category: "Dairy",
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        unit: "l",
        currentStock: 1,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 1, reserved: 0, generation: 0 },
          KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      });

      const orderId = new mongoose.Types.ObjectId();
      const mK = new mongoose.Types.ObjectId();
      const mB = new mongoose.Types.ObjectId();

      // Individual station demands (0.6 each) fit in 1.0 L, but combined (1.2 L) exceeds 1.0 L
      const res = await ensureOrderInventoryReservation(conn, {
        _id: orderId,
        items: [
          { itemId: mK, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
          { itemId: mB, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
        ],
        inventoryRecipeSnapshot: {
          recipes: [
            { menuItemId: mK, ingredients: [{ inventoryItemId: milk._id, quantity: 0.6, unit: "l" }] },
            { menuItemId: mB, ingredients: [{ inventoryItemId: milk._id, quantity: 0.6, unit: "l" }] },
          ],
        },
      });

      assert.equal(res.status, "INSUFFICIENT_STOCK");

      const persistedRes = await InventoryReservation.findOne({ orderId }).lean();
      assert.equal(persistedRes.status, "INSUFFICIENT_STOCK");
      assert.ok(persistedRes.items.every((it) => it.reservedQuantity === 0));

      const persistedItem = await InventoryItem.findById(milk._id).lean();
      assert.equal(persistedItem.currentStock, 1);
      assert.equal(persistedItem.reservedStock, 0);
      assert.equal(persistedItem.stores.MAIN.reserved, 0);
      assert.equal(persistedItem.stores.KITCHEN.reserved, 0);
      assert.equal(persistedItem.stores.BARISTA.reserved, 0);
      assert.equal(persistedItem.stores.JEBENA.reserved, 0);
      assert.equal(await StockMovement.countDocuments({ refOrderId: orderId }), 0);
    });

    test("Mid-transaction failure rolls back earlier Reservation write in replica-set transaction", async () => {
      const InventoryItem = getInventoryItemModel(conn);
      const InventoryReservation = getInventoryReservationModel(conn);
      const StockMovement = getStockMovementModel(conn);
      const InventoryAudit = getInventoryAuditModel(conn);

      const milk = await InventoryItem.create({
        name: "Rollback Milk",
        category: "Dairy",
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        unit: "l",
        currentStock: 5,
        reservedStock: 0,
      });

      const orderId = new mongoose.Types.ObjectId();
      await InventoryReservation.create({
        orderId,
        status: "CONSUMED",
        items: [
          {
            inventoryItemId: milk._id,
            consumingStation: "KITCHEN",
            unit: "l",
            requiredQuantity: 1,
            reservedQuantity: 0,
            consumedQuantity: 1,
          },
        ],
        voids: [],
      });

      // Test-owned invalid movement fixture: appendPostPreparationVoid writes Reservation.findOneAndUpdate
      // first, then validates SaleDeduction movements and throws INVALID_MOVEMENT_DATA, aborting the tx.
      await StockMovement.create({
        item: milk._id,
        type: "OUT",
        quantity: 0,
        reason: "SaleDeduction",
        refOrderId: orderId,
        consumingStation: "KITCHEN",
        idempotencyKey: buildSaleDeductionIdempotencyKey({ orderId, itemId: milk._id, consumingStation: "KITCHEN" }),
      });

      await assert.rejects(
        () =>
          releaseOrderInventory(conn, orderId, {
            reason: "ROLLBACK_TEST",
            actorId: manager._id,
            source: "ORDER",
          }),
        (err) => err?.code === "INVALID_MOVEMENT_DATA"
      );

      const persistedRes = await InventoryReservation.findOne({ orderId }).lean();
      assert.deepEqual(persistedRes.voids, []);
      assert.equal(persistedRes.voidedAt ?? null, null);
      assert.equal(persistedRes.voidReason ?? null, null);

      const persistedMovement = await StockMovement.findOne({ refOrderId: orderId }).lean();
      assert.equal(persistedMovement.reason, "SaleDeduction");
      assert.equal(await InventoryAudit.countDocuments({ item: milk._id }), 0);
    });

    test("Unit mismatch fails closed and Store-splitting refusal + cumulative Store feasibility hold", async () => {
      const InventoryItem = getInventoryItemModel(conn);
      const InventoryReservation = getInventoryReservationModel(conn);

      const milk = await InventoryItem.create({
        name: "Split-Guarded Milk",
        category: "Dairy",
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        unit: "l",
        currentStock: 1.4,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 0.7, reserved: 0, generation: 0 },
          KITCHEN: { onHand: 0.7, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      });

      // 1. Incompatible unit (pcs vs l) -> INSUFFICIENT_STOCK with 0 holds
      const badUnitOrderId = new mongoose.Types.ObjectId();
      const mBad = new mongoose.Types.ObjectId();
      const badUnitRes = await ensureOrderInventoryReservation(conn, {
        _id: badUnitOrderId,
        items: [{ itemId: mBad, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" }],
        inventoryRecipeSnapshot: {
          recipes: [{ menuItemId: mBad, ingredients: [{ inventoryItemId: milk._id, quantity: 2, unit: "pcs" }] }],
        },
      });
      assert.equal(badUnitRes.status, "INSUFFICIENT_STOCK");
      assert.equal((await InventoryItem.findById(milk._id).lean()).reservedStock, 0);

      // 2. Single 0.8 L requirement cannot split across MAIN (0.7) + KITCHEN (0.7)
      const splitOrderId = new mongoose.Types.ObjectId();
      const mSplit = new mongoose.Types.ObjectId();
      const splitRes = await ensureOrderInventoryReservation(conn, {
        _id: splitOrderId,
        items: [{ itemId: mSplit, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" }],
        inventoryRecipeSnapshot: {
          recipes: [{ menuItemId: mSplit, ingredients: [{ inventoryItemId: milk._id, quantity: 0.8, unit: "l" }] }],
        },
      });
      assert.equal(splitRes.status, "INSUFFICIENT_STOCK");
      const itemAfterSplit = await InventoryItem.findById(milk._id).lean();
      // Policy A rule 5: no single store can cover 0.8 L, so a partial hold is
      // placed ONLY in the preferred store (KITCHEN, 0.7 L). Stock must never be
      // split across MAIN + KITCHEN, and the hold must not exceed the best single
      // store. Assert exactly one held store with 0.7 L.
      const storesWithHold = ["MAIN", "KITCHEN", "BARISTA", "JEBENA"].filter(
        (store) => Math.abs(itemAfterSplit.stores[store].reserved || 0) > 1e-9
      );
      assert.deepEqual(storesWithHold, ["KITCHEN"], "a single requirement is never split across stores");
      assert.ok(
        Math.abs(itemAfterSplit.reservedStock - 0.7) < 1e-9,
        `preferred-store partial hold must be 0.7 L; got ${itemAfterSplit.reservedStock}`
      );

      // 3. Cumulative multi-station: KITCHEN (0.6 L) + BARISTA (0.6 L) fits across
      // KITCHEN (0.7) + MAIN (0.7). Use a fresh item so the step-2 partial hold
      // does not consume this item's availability.
      const milkCumulative = await InventoryItem.create({
        name: "Cumulative Milk",
        category: "Dairy",
        stockGroup: "KITCHEN",
        stockAccess: "SHARED",
        unit: "l",
        currentStock: 1.4,
        reservedStock: 0,
        stores: {
          MAIN: { onHand: 0.7, reserved: 0, generation: 0 },
          KITCHEN: { onHand: 0.7, reserved: 0, generation: 0 },
          BARISTA: { onHand: 0, reserved: 0, generation: 0 },
          JEBENA: { onHand: 0, reserved: 0, generation: 0 },
        },
      });
      const okOrderId = new mongoose.Types.ObjectId();
      const mK = new mongoose.Types.ObjectId();
      const mB = new mongoose.Types.ObjectId();
      const okRes = await ensureOrderInventoryReservation(conn, {
        _id: okOrderId,
        items: [
          { itemId: mK, name: "Pasta", quantity: 1, station: "KITCHEN", inventoryPolicySnapshot: "TRACKED" },
          { itemId: mB, name: "Latte", quantity: 1, station: "BARISTA", inventoryPolicySnapshot: "TRACKED" },
        ],
        inventoryRecipeSnapshot: {
          recipes: [
            { menuItemId: mK, ingredients: [{ inventoryItemId: milkCumulative._id, quantity: 0.6, unit: "l" }] },
            { menuItemId: mB, ingredients: [{ inventoryItemId: milkCumulative._id, quantity: 0.6, unit: "l" }] },
          ],
        },
      });
      assert.equal(okRes.status, "RESERVED");
      const persistedOk = await InventoryReservation.findOne({ orderId: okOrderId }).lean();
      assert.equal(persistedOk.status, "RESERVED");
      const persistedMilk = await InventoryItem.findById(milkCumulative._id).lean();
      assert.equal(persistedMilk.reservedStock, 1.2);
      assert.equal(
        Math.round((persistedMilk.stores.MAIN.reserved + persistedMilk.stores.KITCHEN.reserved) * 1000) / 1000,
        1.2
      );
    });
  });
});
