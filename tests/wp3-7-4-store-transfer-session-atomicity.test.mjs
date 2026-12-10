// tests/wp3-7-4-store-transfer-session-atomicity.test.mjs
//
// Focused regression suite for the reported MANAGER Store Transfer failure:
//
//   "Cannot call create() with a session and multiple documents unless
//    ordered: true is set"
//
// Reproduction: MAIN -> BARISTA, item Bedale (pcs), quantity 5.
//
// This suite is DB-free. The mock StockMovement.create intentionally enforces
// Mongoose's real rule (session + multiple docs => ordered: true) so the suite
// fails against the pre-fix code and passes only when the two transfer
// movements are written transactionally with ordered inserts.

import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { describe, test } from "node:test";
import mongoose from "mongoose";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { transferInventory, TransferServiceError } = await import(
  "../lib/inventoryTransferService.js"
);

const { ObjectId } = mongoose.Types;
const STORES = ["MAIN", "KITCHEN", "BARISTA", "JEBENA"];

const clone = (value) => JSON.parse(JSON.stringify(value));

function makeHarness(options = {}) {
  const {
    mainOnHand = 20,
    mainReserved = 0,
    mainGeneration = 3,
    baristaOnHand = 1,
    baristaReserved = 0,
    baristaGeneration = 0,
    failWith = null,
    failAfterFirstWrite = null,
    existingMovement = null,
  } = options;

  const itemId = new ObjectId();

  const initialBalances = {
    MAIN: { onHand: mainOnHand, reserved: mainReserved, generation: mainGeneration },
    KITCHEN: { onHand: 0, reserved: 0, generation: 0 },
    BARISTA: { onHand: baristaOnHand, reserved: baristaReserved, generation: baristaGeneration },
    JEBENA: { onHand: 0, reserved: 0, generation: 0 },
  };

  let balances = clone(initialBalances);
  let committedBalances = clone(initialBalances);

  let movementsWorking = [];
  let movementsCommitted = [];
  let auditsWorking = [];
  let auditsCommitted = [];

  const movementCreateCalls = [];
  const auditCreateCalls = [];
  const sessionCalls = { start: 0, commit: 0, abort: 0, end: 0 };
  let lastUpdate = null;

  const sumOnHand = () =>
    STORES.reduce((total, store) => total + balances[store].onHand, 0);

  function itemDoc() {
    const stores = clone(balances);
    return {
      _id: itemId,
      name: "Bedale",
      status: "In Stock",
      unit: "pcs",
      currentStock: STORES.reduce((total, store) => total + stores[store].onHand, 0),
      reservedStock: STORES.reduce((total, store) => total + stores[store].reserved, 0),
      cost: 0,
      stores,
    };
  }

  // Chainable, awaitable query stub supporting the shapes used by the service
  // and the balance writer: .session(), .select(), .lean(), and direct await.
  function makeQuery(result) {
    return {
      session() {
        return this;
      },
      select() {
        return this;
      },
      lean: async () => clone(result),
      then: (resolve, reject) => Promise.resolve(clone(result)).then(resolve, reject),
      catch: (reject) => Promise.resolve(clone(result)).catch(reject),
      finally: (fn) => Promise.resolve(clone(result)).finally(fn),
    };
  }

  const conn = {
    startSession: async () => {
      sessionCalls.start += 1;
      return {
        startTransaction() {},
        async commitTransaction() {
          sessionCalls.commit += 1;
          committedBalances = clone(balances);
          movementsCommitted = clone(movementsWorking);
          auditsCommitted = clone(auditsWorking);
        },
        async abortTransaction() {
          sessionCalls.abort += 1;
          balances = clone(committedBalances);
          movementsWorking = clone(movementsCommitted);
          auditsWorking = clone(auditsCommitted);
        },
        async endSession() {
          sessionCalls.end += 1;
        },
      };
    },
    models: {
      InventoryItem: {
        findById: () => makeQuery(itemDoc()),
        updateOne: async (filter, update, opts = {}) => {
          lastUpdate = {
            filter: clone(filter),
            update: clone(update),
            hasSession: !!opts.session,
          };
          for (const store of STORES) {
            const expected = filter[`stores.${store}.generation`];
            if (expected != null && Number(expected) !== balances[store].generation) {
              return { modifiedCount: 0 };
            }
          }
          for (const [path, delta] of Object.entries(update.$inc || {})) {
            const match = /^stores\.(\w+)\.(onHand|reserved|generation)$/.exec(path);
            if (match) {
              balances[match[1]][match[2]] += delta;
            }
          }
          return { modifiedCount: 1 };
        },
      },
      StockMovement: {
        findOne: () => makeQuery(existingMovement),
        find: () =>
          makeQuery(
            existingMovement
              ? [
                  existingMovement,
                  {
                    _id: new ObjectId(),
                    item: itemId,
                    type: "IN",
                    transferId: existingMovement.transferId,
                  },
                ]
              : []
          ),
        create: async (docs, opts = {}) => {
          const arr = Array.isArray(docs) ? docs : [docs];
          movementCreateCalls.push({
            documents: clone(arr),
            hasSession: !!opts.session,
            ordered: opts.ordered,
          });

          // Mirror Mongoose: a session with multiple documents requires
          // ordered inserts. This is the exact production failure.
          if (opts.session && arr.length > 1 && opts.ordered !== true) {
            throw new Error(
              "Cannot call create() with a session and multiple documents unless ordered: true is set"
            );
          }

          if (failWith) throw failWith;

          const created = [];
          for (let index = 0; index < arr.length; index += 1) {
            if (failAfterFirstWrite && index === 1) throw failAfterFirstWrite;
            const doc = { ...arr[index], _id: new ObjectId() };
            movementsWorking.push(doc);
            created.push(doc);
          }
          return created;
        },
      },
      InventoryAudit: {
        create: async (docs, opts = {}) => {
          const arr = Array.isArray(docs) ? docs : [docs];
          auditCreateCalls.push({ documents: clone(arr), hasSession: !!opts.session });
          const created = arr.map((doc) => ({ ...doc, _id: new ObjectId() }));
          auditsWorking.push(...created);
          return created;
        },
      },
    },
  };

  return {
    conn,
    itemId,
    sessionCalls,
    movementCreateCalls,
    auditCreateCalls,
    get balances() {
      return balances;
    },
    get lastUpdate() {
      return lastUpdate;
    },
    get movementsCommitted() {
      return movementsCommitted;
    },
    get auditsCommitted() {
      return auditsCommitted;
    },
    sumOnHand,
  };
}

function transferPayload(itemId, overrides = {}) {
  return {
    itemId: String(itemId),
    fromStore: "MAIN",
    toStore: "BARISTA",
    quantity: 5,
    unit: "pcs",
    actorRole: "MANAGER",
    idempotencyKey: "bedale-transfer-default-key",
    ...overrides,
  };
}

describe("WP-3.7.4 Store Transfer — session create atomicity", () => {
  test("MAIN -> BARISTA (Bedale, pcs, 5) succeeds with ordered, session-scoped movements", async () => {
    const harness = makeHarness();
    const body = transferPayload(harness.itemId, {
      actorId: new ObjectId(),
      idempotencyKey: "bedale-transfer-success-0001",
    });

    const result = await transferInventory(harness.conn, body);

    assert.equal(result.replayed, false);
    assert.equal(result.fromStore, "MAIN");
    assert.equal(result.toStore, "BARISTA");
    assert.equal(result.quantity, 5);
    assert.equal(result.movementIds.length, 2);

    // Source deduction + destination addition, both generations advanced.
    assert.equal(harness.balances.MAIN.onHand, 15);
    assert.equal(harness.balances.BARISTA.onHand, 6);
    assert.equal(harness.balances.MAIN.generation, 4);
    assert.equal(harness.balances.BARISTA.generation, 1);
    // Net-root conservation: moving stock does not change total on-hand.
    assert.equal(harness.sumOnHand(), 21);

    assert.equal(harness.sessionCalls.commit, 1);
    assert.equal(harness.sessionCalls.abort, 0);

    // The transfer movement insert must be ordered and transaction-scoped.
    const createCall = harness.movementCreateCalls.at(-1);
    assert.ok(createCall, "StockMovement.create must be called");
    assert.equal(createCall.hasSession, true, "movements must use the transaction session");
    assert.equal(createCall.ordered, true, "multi-document create must set ordered: true");
    assert.equal(createCall.documents.length, 2);

    const out = createCall.documents.find((doc) => doc.type === "OUT");
    const inflow = createCall.documents.find((doc) => doc.type === "IN");
    assert.ok(out && inflow, "both OUT and IN movements must be created");

    for (const doc of [out, inflow]) {
      assert.equal(doc.reason, "Transfer");
      assert.equal(doc.fromStore, "MAIN");
      assert.equal(doc.toStore, "BARISTA");
      assert.equal(doc.quantity, 5);
      assert.equal(doc.transferId, "bedale-transfer-success-0001");
    }
    assert.equal(out.storeId, "MAIN");
    assert.equal(inflow.storeId, "BARISTA");
    assert.equal(out.idempotencyKey, "bedale-transfer-success-0001:OUT");
    assert.equal(inflow.idempotencyKey, "bedale-transfer-success-0001:IN");

    // Both linked movements are committed together.
    assert.equal(harness.movementsCommitted.length, 2);
    assert.ok(harness.movementsCommitted.every((m) => m.transferId === "bedale-transfer-success-0001"));

    // Audit row is part of the same transaction.
    assert.equal(harness.auditCreateCalls.length, 1);
    assert.equal(harness.auditsCommitted.length, 1);
    assert.equal(harness.auditsCommitted[0].action, "TRANSFER");

    // CAS fencing: both store generations participate in the atomic update.
    assert.equal(harness.lastUpdate.filter["stores.MAIN.generation"], 3);
    assert.equal(harness.lastUpdate.filter["stores.BARISTA.generation"], 0);
    assert.equal(harness.lastUpdate.update.$inc["stores.MAIN.onHand"], -5);
    assert.equal(harness.lastUpdate.update.$inc["stores.BARISTA.onHand"], 5);
  });

  test("insert failure aborts the transaction with no partial stock or movement changes", async () => {
    const harness = makeHarness({
      failWith: new Error(
        "Cannot call create() with a session and multiple documents unless ordered: true is set"
      ),
    });

    await assert.rejects(
      () =>
        transferInventory(
          harness.conn,
          transferPayload(harness.itemId, {
            idempotencyKey: "bedale-transfer-failure-0001",
          })
        ),
      (err) => {
        assert.ok(err instanceof TransferServiceError);
        assert.equal(err.status, 500);
        assert.equal(err.code, "TRANSFER_FAILED");
        // Raw driver/Mongoose text must never reach the user.
        assert.doesNotMatch(err.message, /create\(\)|session|multiple documents|ordered/i);
        assert.match(err.message, /Transfer could not be completed/i);
        return true;
      }
    );

    assert.equal(harness.sessionCalls.commit, 0, "failed transfer must not commit");
    assert.ok(harness.sessionCalls.abort >= 1, "failed transfer must abort");

    // Rolled back: balances identical to their pre-transfer values.
    assert.equal(harness.balances.MAIN.onHand, 20);
    assert.equal(harness.balances.BARISTA.onHand, 1);
    assert.equal(harness.balances.MAIN.generation, 3);
    assert.equal(harness.balances.BARISTA.generation, 0);
    assert.equal(harness.sumOnHand(), 21);

    // No movement row is persisted from the aborted attempt.
    assert.equal(harness.movementsCommitted.length, 0);
    assert.equal(harness.auditsCommitted.length, 0);
  });

  test("a failure after the first insert still rolls back both movements", async () => {
    const harness = makeHarness({
      failAfterFirstWrite: new Error("simulated failure on second insert"),
    });

    await assert.rejects(() =>
      transferInventory(
        harness.conn,
        transferPayload(harness.itemId, {
          idempotencyKey: "bedale-transfer-partial-0001",
        })
      )
    );

    assert.equal(harness.sessionCalls.commit, 0);
    assert.ok(harness.sessionCalls.abort >= 1);
    assert.equal(harness.movementsCommitted.length, 0, "partial movement writes must roll back");
    assert.equal(harness.balances.MAIN.onHand, 20);
    assert.equal(harness.balances.BARISTA.onHand, 1);
  });

  test("replaying the same idempotency key returns the original transfer without re-writing", async () => {
    const existingMovement = {
      _id: new ObjectId(),
      item: new ObjectId(),
      fromStore: "MAIN",
      toStore: "BARISTA",
      quantity: 5,
      unit: "pcs",
      reason: "Transfer",
      transferId: "bedale-transfer-replay-0001",
      idempotencyKey: "bedale-transfer-replay-0001:OUT",
    };
    const harness = makeHarness({ existingMovement });
    const payload = transferPayload(harness.itemId, {
      idempotencyKey: "bedale-transfer-replay-0001",
    });
    existingMovement.item = String(harness.itemId);

    const result = await transferInventory(harness.conn, payload);

    assert.equal(result.replayed, true);
    assert.equal(result.transferId, "bedale-transfer-replay-0001");
    assert.equal(result.movementIds.length, 2);
    // A replay is a pure read: no session, no insert, no stock movement.
    assert.equal(harness.sessionCalls.start, 0);
    assert.equal(harness.movementCreateCalls.length, 0);
    assert.equal(harness.balances.MAIN.onHand, 20);
    assert.equal(harness.balances.BARISTA.onHand, 1);
  });

  test("the transfer movement insert and generic error handling are wired correctly in source", () => {
    const writer = fs.readFileSync("lib/inventoryBalanceWriter.js", "utf8");
    const transferBlock = writer.slice(writer.indexOf("export async function transferStock"));

    // The dual-movement create must be ordered within the session.
    assert.match(
      transferBlock,
      /StockMovement\.create\(\s*\[[\s\S]*?\{ session, ordered: true \}\s*\)/
    );

    const service = fs.readFileSync("lib/inventoryTransferService.js", "utf8");
    assert.match(service, /Transfer could not be completed\. Please retry\./);
    assert.doesNotMatch(
      service,
      /err\.message \|\| "Failed to transfer inventory"/,
      "service generic fallback must not forward raw exception text"
    );

    const route = fs.readFileSync("app/api/inventory/transfer/route.js", "utf8");
    assert.match(route, /Transfer could not be completed\. Please retry\./);
    assert.doesNotMatch(
      route,
      /return fail\(err\?\.message/,
      "route fallback must not forward raw exception text"
    );
  });
});
