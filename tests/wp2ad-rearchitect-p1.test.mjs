import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { register } from "node:module";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  ExtraItemError,
  assertExtraItemSourceEligible,
  assertExtraStockReserved,
  buildExtraComponent,
  convertWaiterExtraQuantityToStockUnit,
  listExtraItemCatalog,
  serializeExtraItem,
  toCatalogEntry,
  validateExtraItemPayload,
  validateWaiterExtraSellingPrice,
} = await import("../lib/extraItemService.js");
const { prepareInventoryDeduction } = await import("../lib/inventoryDeductionService.js");
const { buildReport } = await import("../lib/analytics.js");
const { OrderSchema } = await import("../lib/models/Order.js");
const { ExtraItemSchema } = await import("../lib/models/ExtraItem.js");

const ROOT = process.cwd();
const postRouteSrc = fs.readFileSync(path.join(ROOT, "app", "api", "extra-items", "route.js"), "utf8");
const patchRouteSrc = fs.readFileSync(path.join(ROOT, "app", "api", "extra-items", "[id]", "route.js"), "utf8");
const catalogRouteSrc = fs.readFileSync(path.join(ROOT, "app", "api", "extra-items", "catalog", "route.js"), "utf8");
const orderServiceSrc = fs.readFileSync(path.join(ROOT, "lib", "orderService.js"), "utf8");

function makeInv(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    name: "Fresh Milk",
    unit: "L",
    cost: 40,
    stockGroup: "BARISTA",
    currentStock: 10,
    reservedStock: 0,
    isActive: true,
    isDeleted: false,
    ...overrides,
  };
}

function makeExtra(invId, overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    name: "Fresh Milk",
    category: "Extra Items",
    inventoryItemId: invId,
    isAvailable: true,
    ...overrides,
  };
}

function makeCatalogConn(extras, inventoryDocs) {
  return {
    models: {
      ExtraItem: {
        find(filter) {
          const rows = extras.filter((ex) => {
            if (filter?.isAvailable?.$ne === false && ex.isAvailable === false) return false;
            return true;
          });
          return {
            select() { return this; },
            lean: async () => rows,
          };
        },
      },
      InventoryItem: {
        find() {
          return {
            select() { return this; },
            lean: async () => inventoryDocs,
          };
        },
      },
    },
    model() {
      throw new Error("Unexpected model registration");
    },
  };
}

test("1. Eligible KITCHEN, BARISTA, JEBENA (recipe-backed & DIRECT_ITEM) accepted; EXTRA/unassigned/deleted/inactive rejected", () => {
  assert.equal(assertExtraItemSourceEligible(makeInv({ stockGroup: "KITCHEN", unit: "kg" })), "KITCHEN");
  assert.equal(assertExtraItemSourceEligible(makeInv({ stockGroup: "BARISTA", unit: "L" })), "BARISTA");
  assert.equal(assertExtraItemSourceEligible(makeInv({ stockGroup: "JEBENA", unit: "pcs", isDirectItem: true })), "HOT_DRINK");

  for (const badInv of [
    null,
    makeInv({ stockGroup: "EXTRA" }),
    makeInv({ stockGroup: null }),
    makeInv({ isActive: false }),
    makeInv({ isDeleted: true }),
    makeInv({ unit: "cup" }),
  ]) {
    assert.throws(() => assertExtraItemSourceEligible(badInv), ExtraItemError);
  }
});

test("2. Manager designation validation & serialization do not require sellingPrice, stockQuantity, or menuItemIds", () => {
  const invId = String(new mongoose.Types.ObjectId());
  const created = validateExtraItemPayload({ inventoryItemId: invId }, { partial: false });
  assert.equal(created.ok, true);
  assert.deepEqual(created.data, {
    inventoryItemId: invId,
    category: "Extra Items",
    isAvailable: true,
  });

  const patched = validateExtraItemPayload({ isAvailable: false }, { partial: true });
  assert.equal(patched.ok, true);
  assert.deepEqual(patched.data, { isAvailable: false });

  assert.ok(validateExtraItemPayload({}, { partial: true }).error);

  const inv = makeInv({ _id: new mongoose.Types.ObjectId(invId), unit: "kg", stockGroup: "KITCHEN", cost: 99 });
  const serialized = serializeExtraItem(makeExtra(inv._id), inv);
  assert.equal(serialized.waiterUnit, "g");
  assert.equal(serialized.stockUnit, "kg");
  assert.equal(serialized.consumingStation, "KITCHEN");
  assert.equal("cost" in serialized.inventory, false);
});

test("3. Global Waiter catalog returns all active eligible Extras without menuItemId filtering", async () => {
  const invK = makeInv({ name: "Cheese", unit: "kg", stockGroup: "KITCHEN" });
  const invB = makeInv({ name: "Milk", unit: "L", stockGroup: "BARISTA" });
  const invJ = makeInv({ name: "Ginger", unit: "pcs", stockGroup: "JEBENA" });

  const conn = makeCatalogConn(
    [
      makeExtra(invK._id, { menuItemIds: [new mongoose.Types.ObjectId()] }),
      makeExtra(invB._id, { menuItemIds: [] }),
      makeExtra(invJ._id, { isAvailable: false }),
    ],
    [invK, invB, invJ],
  );

  const catalog = await listExtraItemCatalog(conn);
  assert.equal(catalog.length, 2);
  assert.deepEqual(
    catalog.map((c) => ({ name: c.nameText, waiterUnit: c.waiterUnit, stockUnit: c.stockUnit, station: c.consumingStation })),
    [
      { name: "Cheese", waiterUnit: "g", stockUnit: "kg", station: "KITCHEN" },
      { name: "Milk", waiterUnit: "ml", stockUnit: "L", station: "BARISTA" },
    ],
  );
  assert.equal("cost" in catalog[0], false);
  assert.equal("currentStock" in catalog[0], false);
  assert.ok(!catalogRouteSrc.includes("menuItemId"));
});

test("4. Exact unit conversions (150 g -> 0.15 kg, 250 ml -> 0.25 L), decimal g/ml, integer-only pcs, and precision/bounds", () => {
  assert.deepEqual(convertWaiterExtraQuantityToStockUnit(150, "kg"), {
    waiterQuantity: 150,
    waiterUnit: "g",
    stockQuantity: 0.15,
    stockUnit: "kg",
  });
  assert.deepEqual(convertWaiterExtraQuantityToStockUnit("250", "L"), {
    waiterQuantity: 250,
    waiterUnit: "ml",
    stockQuantity: 0.25,
    stockUnit: "L",
  });
  assert.deepEqual(convertWaiterExtraQuantityToStockUnit("12.25", "ml"), {
    waiterQuantity: 12.25,
    waiterUnit: "ml",
    stockQuantity: 12.25,
    stockUnit: "ml",
  });
  assert.deepEqual(convertWaiterExtraQuantityToStockUnit("5", "pcs"), {
    waiterQuantity: 5,
    waiterUnit: "pcs",
    stockQuantity: 5,
    stockUnit: "pcs",
  });

  // Inexact kg/L conversion (150.5 g = 0.1505 kg > 3 decimals in kg) must fail closed
  assert.throws(
    () => convertWaiterExtraQuantityToStockUnit("150.5", "kg"),
    (err) => err instanceof ExtraItemError && err.code === "EXTRA_ITEM_QUANTITY_PRECISION_UNSUPPORTED",
  );

  // Fractional pcs must fail closed
  assert.throws(
    () => convertWaiterExtraQuantityToStockUnit("1.5", "pcs"),
    (err) => err instanceof ExtraItemError && err.code === "EXTRA_ITEM_QUANTITY_INVALID",
  );

  // Zero, negative, NaN, Infinity, malformed, excessive precision, upper bound > 100000
  for (const bad of [0, "0", -10, "-1", NaN, Infinity, -Infinity, "abc", "1.2345", "100001", null, undefined, true]) {
    assert.throws(() => convertWaiterExtraQuantityToStockUnit(bad, "g"), ExtraItemError);
  }
});

test("5. Waiter-entered sellingPrice validation, component snapshot, and historical immutability", () => {
  assert.equal(validateWaiterExtraSellingPrice(45.555), 45.56);
  assert.equal(validateWaiterExtraSellingPrice("0"), 0);
  for (const badPrice of [-1, "-0.01", NaN, Infinity, "", null, undefined, "100001"]) {
    assert.throws(() => validateWaiterExtraSellingPrice(badPrice), ExtraItemError);
  }

  const inv = makeInv({ name: "Cheese", unit: "kg", cost: 200, stockGroup: "KITCHEN" });
  const extra = makeExtra(inv._id);
  const comp = buildExtraComponent(extra, inv, 150, 75);

  assert.equal(comp.quantity, 1);
  assert.equal(comp.unitPrice, 75);
  assert.equal(comp.lineSum, 75);
  assert.equal(comp.stockQuantity, 0.15);
  assert.equal(comp.stockUnit, "kg");
  assert.equal(comp.waiterQuantity, 150);
  assert.equal(comp.waiterUnit, "g");
  assert.equal(comp.consumingStation, "KITCHEN");
  assert.equal(comp.costSnapshot, 200);
  assert.equal(comp.totalCost, 30);

  // Mutating/deactivating Extra later never alters the persisted snapshot
  extra.isAvailable = false;
  extra.name = "Renamed";
  assert.equal(comp.unitPrice, 75);
  assert.equal(comp.lineSum, 75);
  assert.equal(comp.stockQuantity, 0.15);
});

test("6. Deduction excludes parent MenuItem quantity and counts Extra revenue exactly once", async () => {
  const inv = makeInv({ name: "Milk", unit: "L", cost: 40, stockGroup: "BARISTA" });
  const extra = makeExtra(inv._id);
  const comp = buildExtraComponent(extra, inv, 250, 30);

  const order = {
    _id: new mongoose.Types.ObjectId(),
    status: "PAID",
    totalAmount: 530, // 5 * 100 + 30
    createdAt: new Date("2026-12-01T10:00:00Z"),
    items: [
      {
        itemId: new mongoose.Types.ObjectId(),
        name: "Burger",
        price: 100,
        quantity: 5, // parent qty 5 must NOT multiply 0.25 L deduction
        type: "FOOD",
        inventoryPolicySnapshot: "UNTRACKED",
        cancelled: false,
        components: [comp],
      },
    ],
  };

  const plan = await prepareInventoryDeduction(order);
  assert.deepEqual(plan.ingredients, [
    {
      inventoryItemId: String(inv._id),
      quantity: 0.25,
      unit: "L",
    },
  ]);

  const report = buildReport(
    [order],
    new Date("2026-12-01T00:00:00Z"),
    new Date("2026-12-02T00:00:00Z"),
    "day",
  );
  assert.equal(report.kpis.revenue, 530);
  assert.equal(report.kpis.componentRevenue, 30);
  assert.equal(report.kpis.baseRevenue, 500);
});

test("7. Stock insufficiency & reservation failure fail closed; duplicate guard present in routes; legacy docs readable", async () => {
  const invId = new mongoose.Types.ObjectId();
  const order = {
    _id: new mongoose.Types.ObjectId(),
    items: [{ cancelled: false, components: [{ kind: "PRICED_COMPONENT", inventoryItemId: invId }] }],
  };
  const fakeConn = {
    models: {
      InventoryReservation: {
        findOne() {
          return { lean: async () => ({ status: "INSUFFICIENT_STOCK", items: [] }) };
        },
      },
    },
  };
  await assert.rejects(
    () => assertExtraStockReserved(fakeConn, order),
    (err) => err instanceof ExtraItemError && err.code === "EXTRA_ITEM_INSUFFICIENT_STOCK",
  );

  // Legacy ExtraItem with old fields still projects cleanly in global catalog
  const legacyInv = makeInv({ _id: invId, unit: "pcs", stockGroup: "JEBENA" });
  const legacyExtra = makeExtra(invId, {
    sellingPrice: 20,
    stockQuantity: 1,
    menuItemIds: [new mongoose.Types.ObjectId()],
  });
  const entry = toCatalogEntry(legacyExtra, legacyInv);
  assert.equal(entry.waiterUnit, "pcs");
  assert.equal(entry.consumingStation, "HOT_DRINK");

  // Schema & route contracts
  assert.ok(OrderSchema.path("items").schema.path("components").schema.path("waiterQuantity"));
  assert.ok(OrderSchema.path("items").schema.path("components").schema.path("waiterUnit"));
  assert.equal(Boolean(ExtraItemSchema.path("sellingPrice").isRequired), false);
  assert.ok(postRouteSrc.includes("EXTRA_ITEM_DUPLICATE_INVENTORY"));
  assert.ok(patchRouteSrc.includes("EXTRA_ITEM_DUPLICATE_INVENTORY"));
  assert.ok(!orderServiceSrc.includes("_parentMenuItemId"));
});
