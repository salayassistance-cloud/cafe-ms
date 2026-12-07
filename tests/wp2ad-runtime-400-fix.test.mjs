// BONO WP-2AD-RUNTIME-400-FIX — Extra API Boundary Contract Regression Suite
//
// DB-FREE ONLY. Tests the real validateCreateOrderPayload -> createOrder
// boundary using an in-memory Mongoose connection stub (no MongoDB connection,
// no .env read).
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";
import { validateCreateOrderPayload } from "../lib/validate.js";
import { addPolicyVersionSupport } from "./helpers/policy-version-fakes.mjs";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));
const { createOrder } = await import("../lib/orderService.js");

const MENU_ID = "507f1f77bcf86cd7994390b1";
const EXTRA_KG_ID = "507f1f77bcf86cd7994390c1";
const EXTRA_G_ID = "507f1f77bcf86cd7994390c2";
const EXTRA_ML_ID = "507f1f77bcf86cd7994390c3";
const EXTRA_PCS_ID = "507f1f77bcf86cd7994390c4";

const INV_KG_ID = "507f1f77bcf86cd7994390d1";
const INV_G_ID = "507f1f77bcf86cd7994390d2";
const INV_ML_ID = "507f1f77bcf86cd7994390d3";
const INV_PCS_ID = "507f1f77bcf86cd7994390d4";

const MENU_ITEM = {
  _id: MENU_ID,
  name: { en: "Grilled Beef" },
  price: 250,
  categoryType: "FOOD",
  station: "KITCHEN",
  targetStation: "KITCHEN",
  isAvailable: true,
  inventoryPolicy: "UNTRACKED",
};

const EXTRA_DOCS = [
  { _id: EXTRA_KG_ID, name: "Extra Cheese", category: "KITCHEN", inventoryItemId: INV_KG_ID, isAvailable: true },
  { _id: EXTRA_G_ID, name: "Extra Spice", category: "KITCHEN", inventoryItemId: INV_G_ID, isAvailable: true },
  { _id: EXTRA_ML_ID, name: "Extra Syrup", category: "BARISTA", inventoryItemId: INV_ML_ID, isAvailable: true },
  { _id: EXTRA_PCS_ID, name: "Extra Egg", category: "KITCHEN", inventoryItemId: INV_PCS_ID, isAvailable: true },
];

const INVENTORY_DOCS = [
  { _id: INV_KG_ID, name: "Cheese", unit: "kg", cost: 400, currentStock: 10, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
  { _id: INV_G_ID, name: "Spice", unit: "g", cost: 0.5, currentStock: 5000, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
  { _id: INV_ML_ID, name: "Syrup", unit: "ml", cost: 0.2, currentStock: 5000, reservedStock: 0, stockGroup: "BARISTA", isDeleted: false, isActive: true },
  { _id: INV_PCS_ID, name: "Egg", unit: "pcs", cost: 12, currentStock: 100, reservedStock: 0, stockGroup: "KITCHEN", isDeleted: false, isActive: true },
];

function makeConn() {
  const saved = [];
  const reservations = [];
  const MenuItem = {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      return { lean: async () => (ids.includes(MENU_ID) ? [MENU_ITEM] : []) };
    },
  };
  const ExtraItem = {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      return {
        select() {
          return { lean: async () => EXTRA_DOCS.filter((e) => ids.includes(String(e._id))) };
        },
      };
    },
  };
  const InventoryItem = {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      const rows = INVENTORY_DOCS.filter((i) => ids.includes(String(i._id)));
      const chain = {
        select() { return chain; },
        session() { return chain; },
        lean: async () => rows,
      };
      return chain;
    },
    findById(id) {
      const doc = INVENTORY_DOCS.find((i) => String(i._id) === String(id)) || null;
      return {
        session: async () => doc,
        lean: async () => doc,
      };
    },
    async updateOne() {
      return { modifiedCount: 1 };
    },
    findOneAndUpdate(filter) {
      const doc = INVENTORY_DOCS.find((i) => String(i._id) === String(filter?._id)) || null;
      return {
        session() { return { lean: async () => doc }; },
        lean: async () => doc,
      };
    },
  };
  const InventoryReservation = {
    findOne(filter) {
      const match = reservations.find((r) => String(r.orderId) === String(filter?.orderId)) || null;
      return {
        session() { return { lean: async () => match }; },
        lean: async () => match,
      };
    },
    findOneAndUpdate() {
      return {
        session() { return { lean: async () => null }; },
        lean: async () => null,
      };
    },
    async create(docs) {
      const arr = Array.isArray(docs) ? docs : [docs];
      const created = arr.map((d) => {
        const rec = { ...d, _id: new mongoose.Types.ObjectId(), toObject() { return rec; } };
        reservations.push(rec);
        return rec;
      });
      return created;
    },
  };

  class FakeOrder {
    constructor(data) {
      Object.assign(this, data);
      this._id = new mongoose.Types.ObjectId();
    }
    async save() {
      saved.push(this);
      return this;
    }
  }

  const conn = {
    models: { MenuItem, ExtraItem, InventoryItem, InventoryReservation, Order: FakeOrder },
    model(name) {
      if (!this.models[name]) throw new Error(`Unexpected model ${name}`);
      return this.models[name];
    },
  };
  addPolicyVersionSupport(conn);
  return { conn, saved };
}

function basePayload(overrides = {}) {
  return {
    tableNumber: 4,
    items: [
      {
        itemId: MENU_ID,
        name: "Grilled Beef",
        price: 250,
        quantity: 1,
        type: "FOOD",
        ...overrides,
      },
    ],
  };
}

describe("WP-2AD-RUNTIME-400-FIX — validateCreateOrderPayload -> createOrder Extra boundary", () => {
  test("1. MenuItem-only order remains accepted", async () => {
    const v = validateCreateOrderPayload(basePayload());
    assert.equal(v.ok, true);
    const { conn, saved } = makeConn();
    const doc = await createOrder(conn, v.data);
    assert.equal(saved.length, 1);
    assert.equal(doc.totalAmount, 250);
  });

  test("2 & 14. MenuItem + Extra with integer quantity 50 and valid unitPrice reaches createOrder intact", async () => {
    const v = validateCreateOrderPayload(
      basePayload({
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_KG_ID, quantity: 50, unitPrice: 30 }],
      })
    );
    assert.equal(v.ok, true);
    assert.deepEqual(v.data.items[0].components, [
      { kind: "PRICED_COMPONENT", extraItemId: EXTRA_KG_ID, quantity: 50, unitPrice: 30 },
    ]);

    const { conn, saved } = makeConn();
    const doc = await createOrder(conn, v.data);
    assert.equal(saved.length, 1);
    const comp = doc.items[0].components[0];
    assert.equal(String(comp.extraItemId), EXTRA_KG_ID);
    assert.equal(comp.waiterQuantity, 50);
    assert.equal(comp.stockQuantity, 0.05);
    assert.equal(comp.stockUnit, "kg");
    assert.equal(comp.unitPrice, 30);
    assert.equal(comp.lineSum, 30);
    assert.equal(doc.totalAmount, 280);
  });

  test("3. Extra quantity 150 is accepted when valid under P1 rules", async () => {
    const v = validateCreateOrderPayload(
      basePayload({
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_KG_ID, quantity: 150, unitPrice: 45 }],
      })
    );
    assert.equal(v.ok, true);
    const { conn } = makeConn();
    const doc = await createOrder(conn, v.data);
    const comp = doc.items[0].components[0];
    assert.equal(comp.waiterQuantity, 150);
    assert.equal(comp.stockQuantity, 0.15);
    assert.equal(comp.stockUnit, "kg");
  });

  test("4. Decimal g and ml quantities are accepted when valid under P1 rules", async () => {
    const v = validateCreateOrderPayload(
      basePayload({
        components: [
          { kind: "PRICED_COMPONENT", extraItemId: EXTRA_G_ID, quantity: 150.5, unitPrice: 12 },
          { kind: "PRICED_COMPONENT", extraItemId: EXTRA_ML_ID, quantity: 250.25, unitPrice: 18 },
        ],
      })
    );
    assert.equal(v.ok, true);
    const { conn } = makeConn();
    const doc = await createOrder(conn, v.data);
    assert.equal(doc.items[0].components[0].stockQuantity, 150.5);
    assert.equal(doc.items[0].components[0].stockUnit, "g");
    assert.equal(doc.items[0].components[1].stockQuantity, 250.25);
    assert.equal(doc.items[0].components[1].stockUnit, "ml");
    assert.equal(doc.totalAmount, 280);
  });

  test("5. pcs fractional quantity is rejected", async () => {
    const v = validateCreateOrderPayload(
      basePayload({
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_PCS_ID, quantity: 1.5, unitPrice: 20 }],
      })
    );
    assert.equal(v.ok, true);
    const { conn, saved } = makeConn();
    await assert.rejects(() => createOrder(conn, v.data), /whole number/i);
    assert.equal(saved.length, 0);
  });

  test("6. Invalid precision / incompatible canonical conversion is rejected consistently with P1", async () => {
    // >3 decimals rejected at boundary
    const tooManyDecimals = validateCreateOrderPayload(
      basePayload({
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_G_ID, quantity: 1.1234, unitPrice: 10 }],
      })
    );
    assert.equal(tooManyDecimals.ok, undefined);
    assert.match(tooManyDecimals.error, /3 decimal places/);

    // 150.5 g -> 0.1505 kg rejected at service conversion
    const inexactKg = validateCreateOrderPayload(
      basePayload({
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_KG_ID, quantity: 150.5, unitPrice: 10 }],
      })
    );
    assert.equal(inexactKg.ok, true);
    const { conn, saved } = makeConn();
    await assert.rejects(() => createOrder(conn, inexactKg.data), /max 3 decimals in kg/i);
    assert.equal(saved.length, 0);
  });

  test("7. Extra quantity 0, negative, malformed, scientific notation, non-finite, or > 100000 is rejected", () => {
    for (const badQty of [0, -5, "abc", "1e2", "1.2e3", NaN, Infinity, -Infinity, 100000.1, 100001, null, ""]) {
      const res = validateCreateOrderPayload(
        basePayload({
          components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_G_ID, quantity: badQty, unitPrice: 10 }],
        })
      );
      assert.equal(res.ok, undefined, `Expected rejection for quantity=${String(badQty)}`);
    }
  });

  test("8. Extra price 0 is accepted", async () => {
    const v = validateCreateOrderPayload(
      basePayload({
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_G_ID, quantity: 20, unitPrice: 0 }],
      })
    );
    assert.equal(v.ok, true);
    assert.equal(v.data.items[0].components[0].unitPrice, 0);
    const { conn } = makeConn();
    const doc = await createOrder(conn, v.data);
    assert.equal(doc.items[0].components[0].unitPrice, 0);
    assert.equal(doc.items[0].components[0].lineSum, 0);
    assert.equal(doc.totalAmount, 250);
  });

  test("9. Missing, negative, malformed, non-finite, or excessive Extra price is rejected", () => {
    for (const badPrice of [undefined, null, "", "   ", -1, -0.01, "free", NaN, Infinity, 100000.01, 100001, false]) {
      const comp = { kind: "PRICED_COMPONENT", extraItemId: EXTRA_G_ID, quantity: 10 };
      if (badPrice !== undefined) comp.unitPrice = badPrice;
      const res = validateCreateOrderPayload(basePayload({ components: [comp] }));
      assert.equal(res.ok, undefined, `Expected rejection for unitPrice=${String(badPrice)}`);
    }
  });

  test("10. Client-supplied stock identity, stock quantity, stock unit, cost, lineSum, and totalAmount are never authoritative", async () => {
    const forgedId = "507f1f77bcf86cd7994390ff";
    const payload = {
      tableNumber: 3,
      totalAmount: 1,
      items: [
        {
          itemId: MENU_ID,
          name: "Forged Dish",
          price: 1,
          quantity: 1,
          type: "FOOD",
          components: [
            {
              kind: "PRICED_COMPONENT",
              extraItemId: EXTRA_KG_ID,
              quantity: 50,
              unitPrice: 35,
              lineSum: 9999,
              costSnapshot: 1,
              totalCost: 1,
              inventoryItemId: forgedId,
              stockQuantity: 999,
              stockUnit: "pcs",
              consumingStation: "BARISTA",
            },
          ],
        },
      ],
    };
    const v = validateCreateOrderPayload(payload);
    assert.equal(v.ok, true);
    assert.equal("totalAmount" in v.data, false);
    assert.deepEqual(Object.keys(v.data.items[0].components[0]).sort(), [
      "extraItemId",
      "kind",
      "quantity",
      "unitPrice",
    ]);

    const { conn } = makeConn();
    const doc = await createOrder(conn, v.data);
    const comp = doc.items[0].components[0];
    assert.equal(String(comp.inventoryItemId), INV_KG_ID);
    assert.equal(comp.stockQuantity, 0.05);
    assert.equal(comp.stockUnit, "kg");
    assert.equal(comp.consumingStation, "KITCHEN");
    assert.equal(comp.costSnapshot, 400);
    assert.equal(comp.totalCost, 20);
    assert.equal(comp.lineSum, 35);
    assert.equal(doc.totalAmount, 285);
  });

  test("11. Parent MenuItem quantity 100 remains rejected", () => {
    const res = validateCreateOrderPayload(basePayload({ quantity: 100 }));
    assert.equal(res.ok, undefined);
    assert.match(res.error, /quantity must be integer 1-99/);
  });

  test("12. NOTE component behavior remains unchanged", async () => {
    const v = validateCreateOrderPayload(
      basePayload({
        components: [{ kind: "NOTE", note: "Extra spicy please" }],
      })
    );
    assert.equal(v.ok, true);
    assert.deepEqual(v.data.items[0].components, [{ kind: "NOTE", note: "Extra spicy please" }]);
    const { conn } = makeConn();
    const doc = await createOrder(conn, v.data);
    assert.equal(doc.items[0].components[0].kind, "NOTE");
    assert.equal(doc.items[0].components[0].note, "Extra spicy please");
    assert.equal(doc.totalAmount, 250);
  });

  test("13. Parent MenuItem quantity does not multiply Extra stock quantity or selling price", async () => {
    const v = validateCreateOrderPayload(
      basePayload({
        quantity: 3,
        components: [{ kind: "PRICED_COMPONENT", extraItemId: EXTRA_KG_ID, quantity: 50, unitPrice: 25 }],
      })
    );
    assert.equal(v.ok, true);
    const { conn } = makeConn();
    const doc = await createOrder(conn, v.data);
    const comp = doc.items[0].components[0];
    assert.equal(comp.stockQuantity, 0.05);
    assert.equal(comp.unitPrice, 25);
    assert.equal(comp.lineSum, 25);
    // 3 * 250 + 25 = 775 (NOT 3 * 250 + 3 * 25)
    assert.equal(doc.totalAmount, 775);
  });
});
