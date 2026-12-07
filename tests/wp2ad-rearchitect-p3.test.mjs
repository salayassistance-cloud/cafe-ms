import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildExtraCatalogUrl,
  validateWaiterExtraQuantity,
  validateWaiterExtraPrice,
  upsertExtraCartComponent,
  setExtraCartComponentQuantity,
  buildOrderExtraComponentPayload,
} from "../lib/waiterExtraHelpers.js";

const ROOT = process.cwd();
const waiterUi = fs.readFileSync(
  path.join(ROOT, "app", "components", "WaiterUI.js"),
  "utf8",
);

test("1-3. Global catalog URL has no menuItemId dependency and WaiterUI displays global active Extras", () => {
  assert.equal(buildExtraCatalogUrl(), "/api/extra-items/catalog");
  assert.equal(buildExtraCatalogUrl("ignored-id"), "/api/extra-items/catalog");
  assert.ok(waiterUi.includes("buildExtraCatalogUrl()"));
  assert.ok(!waiterUi.includes("menuItemId="));
  assert.ok(waiterUi.includes("cat.consumingStation"));
  assert.ok(!waiterUi.includes("cat.stockQuantity"));
  assert.ok(!waiterUi.includes("cat.price"));
});

test("4-6. Quantity validation supports g/ml decimals, whole-number pcs, P1 kg/L exactness, and 100000 bound", () => {
  assert.deepEqual(validateWaiterExtraQuantity("12.25", "ml", "ml"), { ok: true, quantity: 12.25 });
  assert.deepEqual(validateWaiterExtraQuantity("0.5", "g", "g"), { ok: true, quantity: 0.5 });
  assert.deepEqual(validateWaiterExtraQuantity("150", "g", "kg"), { ok: true, quantity: 150 });
  assert.deepEqual(validateWaiterExtraQuantity("5", "pcs", "pcs"), { ok: true, quantity: 5 });
  assert.deepEqual(validateWaiterExtraQuantity("100000", "ml", "L"), { ok: true, quantity: 100000 });

  // Fractional pcs rejected
  assert.equal(validateWaiterExtraQuantity("1.5", "pcs", "pcs").ok, false);
  // Fractional g/ml for kg/L rejected to match P1 3-decimal conversion exactness
  assert.equal(validateWaiterExtraQuantity("150.5", "g", "kg").ok, false);
  assert.equal(validateWaiterExtraQuantity("250.25", "ml", "L").ok, false);
  // Excessive precision, zero, negative, NaN, Infinity, malformed, > 100000 rejected
  for (const bad of ["0", "-1", "1.2345", "100001", "NaN", "Infinity", "abc", "", null]) {
    assert.equal(validateWaiterExtraQuantity(bad, "g", "g").ok, false);
  }
});

test("7-8. Waiter selling price validation enforces finite >= 0, <= 100000, max 2 decimals, and no cat.price dependency", () => {
  assert.deepEqual(validateWaiterExtraPrice("0"), { ok: true, price: 0 });
  assert.deepEqual(validateWaiterExtraPrice("45.5"), { ok: true, price: 45.5 });
  assert.deepEqual(validateWaiterExtraPrice("100000"), { ok: true, price: 100000 });

  for (const bad of ["", "-1", "12.345", "100001", "NaN", "Infinity", "abc", null]) {
    assert.equal(validateWaiterExtraPrice(bad).ok, false);
  }
});

test("9-11. Cart add/update/remove and submission payload preserve Extra ID, qty, and Waiter price without untrusted stock fields", () => {
  const cat = {
    extraItemId: "ex-milk",
    name: "Fresh Milk",
    nameText: "Fresh Milk",
    waiterUnit: "ml",
    unit: "ml",
    stockUnit: "L",
    consumingStation: "BARISTA",
    isAvailable: true,
  };

  let comps = upsertExtraCartComponent([], cat, 250, 35);
  assert.equal(comps.length, 1);
  assert.equal(comps[0].quantity, 250);
  assert.equal(comps[0].unitPrice, 35);
  assert.equal(comps[0].lineSum, 35);
  assert.equal(comps[0].waiterUnit, "ml");

  comps = setExtraCartComponentQuantity(comps, "ex-milk", 300);
  assert.equal(comps[0].quantity, 300);
  assert.equal(comps[0].unitPrice, 35);
  assert.equal(comps[0].lineSum, 35);

  const payload = buildOrderExtraComponentPayload(comps[0]);
  assert.deepEqual(payload, {
    kind: "PRICED_COMPONENT",
    extraItemId: "ex-milk",
    quantity: 300,
    unitPrice: 35,
  });
  assert.equal("inventoryItemId" in payload, false);
  assert.equal("stockQuantity" in payload, false);
  assert.equal("stockUnit" in payload, false);
  assert.equal("consumingStation" in payload, false);
  assert.equal("lineSum" in payload, false);
  assert.equal("cost" in payload, false);
});

test("12-13. Normal MenuItem ordering and cart submission remain preserved", () => {
  assert.ok(waiterUi.includes("function addToCart(item)"));
  assert.ok(waiterUi.includes("if ((cartEntries.length === 0 && !pendingOrderRef.current) || submitting || pendingOrderConflict) return;"));
  assert.ok(waiterUi.includes("buildOrderExtraComponentPayload(c)"));
  assert.ok(waiterUi.includes("removeComponentFromCart(cartKey, idx)"));
  assert.ok(waiterUi.includes("(Number(c.quantity) || 0) > 1 ? Math.round(((Number(c.quantity) || 0) - 1) * 1000) / 1000 : Number(c.quantity)"));
});
