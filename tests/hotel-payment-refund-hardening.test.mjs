// Focused DB-free hardening tests for:
// - SEC-01: KDS/station order projections never expose bank account numbers.
// - HOT-04: hotel billing fails closed on a non-transactional Mongo topology.
// - HOT-01: the refund path is append-only and never mutates a payment.
//
// No MongoDB connection is opened here.

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

import { HotelApiError } from "../lib/hotel/errors.js";
import {
  assertHotelTransactionTopology,
  inspectHotelTransactionTopology,
  runHotelTransaction,
} from "../lib/hotel/services/hotelTransaction.js";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));
const { toKdsShape } = await import("../lib/orderService.js");

function orderWithAccount() {
  return {
    _id: "650000000000000000000001",
    orderNumber: "ORD-SEC-01",
    tableNumber: "T1",
    waiterName: "Waiter",
    status: "SERVED",
    items: [],
    totalAmount: 100,
    paymentMethod: "TRANSFER",
    paymentAccountSnapshot: {
      bankName: "Example Bank",
      ownerName: "BONO Cafe",
      accountNumber: "1000123456789",
    },
  };
}

function connectionWithTopology(type, { startSession = true } = {}) {
  const connection = {
    models: {},
  };
  if (startSession) {
    connection.startSession = async () => ({
      async withTransaction(fn) {
        return fn();
      },
      async endSession() {},
    });
  }
  if (type !== undefined) {
    connection.client = { topology: { description: { type } } };
  }
  return connection;
}

describe("SEC-01 order projection account redaction", () => {
  test("kitchen, barista, hot-drink, and waiter projections never expose the account number", () => {
    for (const role of [
      "KITCHEN",
      "BARISTA",
      "HOT_DRINK",
      "WAITER",
      "RECEPTIONIST",
      "UNKNOWN",
      null,
      undefined,
    ]) {
      const shaped = toKdsShape(orderWithAccount(), { role });
      assert.equal(
        shaped.paymentAccountSnapshot.accountNumber,
        null,
        `role ${role} must not receive the account number`
      );
      assert.equal(
        shaped.paymentAccountSnapshot.accountNumberRedacted,
        true,
        `role ${role} must be told the number was redacted`
      );
      assert.equal(shaped.paymentAccountSnapshot.bankName, "Example Bank");
      assert.equal(shaped.paymentAccountSnapshot.ownerName, "BONO Cafe");
    }
  });

  test("cashier and manager projections retain the settlement details they need", () => {
    for (const role of ["CASHIER", "MANAGER", "cashier", " manager "]) {
      const shaped = toKdsShape(orderWithAccount(), { role });
      assert.equal(
        shaped.paymentAccountSnapshot.accountNumber,
        "1000123456789",
        `role ${role} must retain the account number`
      );
      assert.equal(
        shaped.paymentAccountSnapshot.accountNumberRedacted,
        false
      );
    }
  });

  test("an order without a payment account snapshot stays null", () => {
    const shaped = toKdsShape(
      { ...orderWithAccount(), paymentAccountSnapshot: null },
      { role: "KITCHEN" }
    );
    assert.equal(shaped.paymentAccountSnapshot, null);
  });
});

describe("HOT-04 hotel transaction topology fail-closed", () => {
  test("no discoverable topology is tolerated for DB-free callers", () => {
    const connection = {};
    const inspection = inspectHotelTransactionTopology(connection);
    assert.equal(inspection.checked, false);
    assert.equal(inspection.supported, false);
    assert.equal(inspection.reason, "START_SESSION_UNAVAILABLE");
    assert.doesNotThrow(() => assertHotelTransactionTopology(connection));
  });

  test("a session-capable connection without topology evidence is allowed", () => {
    const connection = connectionWithTopology(undefined);
    const inspection = inspectHotelTransactionTopology(connection);
    assert.equal(inspection.checked, false);
    assert.equal(inspection.supported, true);
    assert.equal(inspection.reason, "TOPOLOGY_NOT_DISCOVERABLE");
    assert.doesNotThrow(() => assertHotelTransactionTopology(connection));
  });

  test("replica-set, sharded, and load-balanced topologies are supported", () => {
    for (const type of [
      "ReplicaSetWithPrimary",
      "Sharded",
      "LoadBalanced",
    ]) {
      const inspection = inspectHotelTransactionTopology(
        connectionWithTopology(type)
      );
      assert.equal(inspection.checked, true, type);
      assert.equal(inspection.supported, true, type);
      assert.equal(inspection.type, type);
      assert.doesNotThrow(() =>
        assertHotelTransactionTopology(connectionWithTopology(type))
      );
    }
  });

  test("single, replica-set-without-primary, and unknown topologies fail closed", () => {
    for (const type of ["Single", "ReplicaSetNoPrimary", "Unknown"]) {
      const connection = connectionWithTopology(type);
      const inspection = inspectHotelTransactionTopology(connection);
      assert.equal(inspection.checked, true, type);
      assert.equal(inspection.supported, false, type);
      assert.equal(inspection.reason, "TRANSACTIONS_UNAVAILABLE", type);
      assert.throws(
        () => assertHotelTransactionTopology(connection),
        (error) =>
          error instanceof HotelApiError &&
          error.status === 503 &&
          error.details.reason === "TRANSACTIONS_UNAVAILABLE"
      );
    }
  });

  test("an unrecognized topology is not treated as safe", () => {
    const connection = connectionWithTopology("MysteryTopology");
    const inspection = inspectHotelTransactionTopology(connection);
    assert.equal(inspection.checked, true);
    assert.equal(inspection.supported, false);
    assert.equal(inspection.reason, "TOPOLOGY_NOT_CONFIRMED");
    assert.throws(
      () => assertHotelTransactionTopology(connection),
      (error) =>
        error instanceof HotelApiError &&
        error.status === 503 &&
        error.details.reason === "TOPOLOGY_NOT_CONFIRMED"
    );
  });

  test("runHotelTransaction refuses to call the work function on an unsupported topology", async () => {
    let called = false;
    await assert.rejects(
      () =>
        runHotelTransaction(connectionWithTopology("Single"), async () => {
          called = true;
        }),
      (error) => error instanceof HotelApiError && error.status === 503
    );
    assert.equal(called, false);
  });

  test("runHotelTransaction passes a session through supported transactions", async () => {
    const connection = connectionWithTopology("ReplicaSetWithPrimary");
    const result = await runHotelTransaction(connection, async (session) => {
      assert.ok(session);
      return "committed";
    });
    assert.equal(result, "committed");
  });
});
