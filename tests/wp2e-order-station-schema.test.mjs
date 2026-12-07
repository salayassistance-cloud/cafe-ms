// WP-2E-C1 — Mongoose OrderItem `station` schema boundary (DB-FREE, no Mongo).
// Uses a non-connected Mongoose model + validateSync only.

import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { register } from "node:module";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { getOrderModel } = await import("../lib/models/Order.js");
const { STATION_VALUES } = await import("../lib/menuStation.js");

function makeOrder(lineStation, omit = false) {
  const line = {
    name: "Dish",
    price: 10,
    quantity: 1,
    type: "FOOD",
  };
  if (!omit) line.station = lineStation;
  return {
    orderNumber: "ORD-STATION-1",
    tableNumber: 1,
    waiterName: "Waiter",
    items: [line],
  };
}

function Order() {
  return getOrderModel(mongoose);
}

function validate(lineStation, omit = false) {
  const O = Order();
  const doc = new O(makeOrder(lineStation, omit));
  return doc.validateSync();
}

test("station persists on OrderItem documents and is not stripped by strictness", () => {
  const O = Order();
  const doc = new O(makeOrder("BARISTA"));
  const json = doc.toObject();
  assert.equal(doc.items[0].station, "BARISTA");
  assert.equal(json.items[0].station, "BARISTA");
  assert.equal("station" in doc.items[0], true);
});

test("valid canonical stations are accepted", () => {
  for (const s of STATION_VALUES) {
    const err = validate(s);
    const stationErr = err && err.errors && Object.keys(err.errors).some((k) => k.includes("station"));
    assert.equal(stationErr, false, `station ${s} should be accepted: ${err ? err.message : ""}`);
  }
});

test("invalid station values are rejected", () => {
  for (const bad of ["FOO", "MAIN", "kitchen-station", "", 123, "kitchen"]) {
    const err = validate(bad);
    const keys = err ? Object.keys(err.errors || {}) : [];
    const hasStationErr = keys.some((k) => k.endsWith("station")) || keys.some((k) => k.includes("station"));
    if (bad === "kitchen") {
      // lowercase canonical input is normalized to uppercase by caller in prod; schema enum rejects non-canonical raw.
      assert.ok(err, `non-canonical '${bad}' rejected`);
    } else {
      assert.ok(err, `invalid '${String(bad)}' rejected`);
    }
    assert.ok(hasStationErr, `station error for '${String(bad)}': ${err ? err.message : "none"}`);
  }
});

test("legacy null station remains supported", () => {
  const err = validate(null);
  const hasStationErr = err ? Object.keys(err.errors || {}).some((k) => k.includes("station")) : false;
  assert.equal(hasStationErr, false);
  const O = Order();
  const doc = new O(makeOrder(null));
  assert.equal(doc.items[0].station, null);
});

test("order-level station is NOT a schema field; hydration strips it (no order-level persisted legacy)", () => {
  const O = Order();
  assert.equal(O.schema.paths["station"], undefined, "no order-level station schema path");
  const doc = new O({
    orderNumber: "ORD-X",
    tableNumber: 1,
    waiterName: "W",
    station: "KITCHEN", // not in OrderSchema; not persisted
    items: [{ name: "D", price: 1, quantity: 1, type: "FOOD", station: "BARISTA" }],
  });
  assert.equal(doc.station, undefined, "order-level station stripped by strictness");
  assert.equal(doc.toObject().station, undefined);
  // Per-line station is the supported snapshot; it is not stripped.
  assert.equal(doc.items[0].station, "BARISTA");
});

test("legacy missing station remains supported and defaults to null", () => {
  const err = validate(undefined, true);
  const hasStationErr = err ? Object.keys(err.errors || {}).some((k) => k.includes("station")) : false;
  assert.equal(hasStationErr, false);
  const O = Order();
  const doc = new O(makeOrder(undefined, true));
  assert.equal(doc.items[0].station, null);
});
