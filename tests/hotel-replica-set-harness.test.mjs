import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  HOTEL_RS_DB_PREFIX,
  HOTEL_RS_MODEL_GETTERS,
  HotelReplicaSetHarnessError,
  generateHotelReplicaSetDbName,
  validateHotelReplicaSetConfig,
  verifyHotelReplicaSetConnection,
  withHotelReplicaSetHarness,
} from "./helpers/hotel-replica-set-harness.mjs";

function baseValidEnv(overrides = {}) {
  return {
    NODE_ENV: "test",
    HOTEL_REPLICA_TEST_OPT_IN: "1",
    HOTEL_REPLICA_TEST_MONGODB_URI: "mongodb://127.0.0.1:27019/?replicaSet=rs0",
    ...overrides,
  };
}

function createFakeConnection({
  dbName,
  helloResponse = { setName: "rs0", isWritablePrimary: true },
} = {}) {
  const createdIndexes = [];
  let droppedCount = 0;
  let closedCount = 0;

  const fakeConnection = {
    models: {},
    db: {
      databaseName: dbName,
      admin() {
        return {
          async command(cmd) {
            if (cmd?.hello === 1) return helloResponse;
            return {};
          },
        };
      },
    },
    model(name) {
      if (!fakeConnection.models[name]) {
        fakeConnection.models[name] = {
          modelName: name,
          async createIndexes() {
            createdIndexes.push(name);
          },
        };
      }
      return fakeConnection.models[name];
    },
    async asPromise() {
      return fakeConnection;
    },
    async dropDatabase() {
      droppedCount += 1;
    },
    async close() {
      closedCount += 1;
    },
    getStats() {
      return {
        createdIndexes: [...createdIndexes],
        droppedCount,
        closedCount,
      };
    },
  };

  return fakeConnection;
}

describe("Hotel isolated replica-set harness (DB-free unit tests)", () => {
  test("generates isolated hotel_ops_test_<ts>_<pid>_<hex> database names", () => {
    const a = generateHotelReplicaSetDbName();
    const b = generateHotelReplicaSetDbName();
    assert.ok(a.startsWith(HOTEL_RS_DB_PREFIX));
    assert.ok(b.startsWith(HOTEL_RS_DB_PREFIX));
    assert.notEqual(a, b);
    assert.match(a, /^hotel_ops_test_\d+_\d+_[a-f0-9]+$/);
  });

  test("rejects missing opt-in, wrong NODE_ENV, missing URI, and inherited app env vars", () => {
    assert.throws(
      () => validateHotelReplicaSetConfig(baseValidEnv({ NODE_ENV: "development" })),
      HotelReplicaSetHarnessError
    );
    assert.throws(
      () => validateHotelReplicaSetConfig(baseValidEnv({ HOTEL_REPLICA_TEST_OPT_IN: "0" })),
      HotelReplicaSetHarnessError
    );
    assert.throws(
      () => validateHotelReplicaSetConfig(baseValidEnv({ HOTEL_REPLICA_TEST_MONGODB_URI: "" })),
      HotelReplicaSetHarnessError
    );

    for (const forbidden of [
      "ROOM_MONGODB_URI",
      "MONGODB_URI",
      "MONGO_URI",
      "AUTH_SECRET",
      "HOTEL_SESSION_SECRET",
    ]) {
      assert.throws(
        () =>
          validateHotelReplicaSetConfig(
            baseValidEnv({ [forbidden]: "mongodb://forbidden.local/prod" })
          ),
        HotelReplicaSetHarnessError,
        `Expected ${forbidden} to be rejected`
      );
    }
  });

  test("rejects production markers, DB path in URI, default port 27017, and unauthorized non-loopback hosts", () => {
    assert.throws(
      () =>
        validateHotelReplicaSetConfig(
          baseValidEnv({
            HOTEL_REPLICA_TEST_MONGODB_URI: "mongodb://127.0.0.1:27019/hotelms?replicaSet=rs0",
          })
        ),
      HotelReplicaSetHarnessError
    );
    assert.throws(
      () =>
        validateHotelReplicaSetConfig(
          baseValidEnv({
            HOTEL_REPLICA_TEST_MONGODB_URI: "mongodb://127.0.0.1:27017/?replicaSet=rs0",
          })
        ),
      HotelReplicaSetHarnessError
    );
    assert.throws(
      () =>
        validateHotelReplicaSetConfig(
          baseValidEnv({
            VERCEL_ENV: "production",
          })
        ),
      HotelReplicaSetHarnessError
    );
    assert.throws(
      () =>
        validateHotelReplicaSetConfig(
          baseValidEnv({
            APP_ENV: "staging",
          })
        ),
      HotelReplicaSetHarnessError
    );
    assert.throws(
      () =>
        validateHotelReplicaSetConfig(
          baseValidEnv({
            HOTEL_REPLICA_TEST_MONGODB_URI: "mongodb://mongo-ci:27019/?replicaSet=rs0",
          })
        ),
      HotelReplicaSetHarnessError
    );
  });

  test("accepts valid local loopback URI and explicit CI allowlisted host", () => {
    const localCfg = validateHotelReplicaSetConfig(baseValidEnv());
    assert.ok(localCfg.dbName.startsWith(HOTEL_RS_DB_PREFIX));

    const ciCfg = validateHotelReplicaSetConfig(
      baseValidEnv({
        HOTEL_REPLICA_TEST_MONGODB_URI: "mongodb://mongo-ci:27017/?replicaSet=rs0",
        HOTEL_REPLICA_TEST_ALLOW_CI_HOST: "1",
        HOTEL_REPLICA_TEST_ALLOWED_HOSTS: "mongo-ci",
      })
    );
    assert.ok(ciCfg.dbName.startsWith(HOTEL_RS_DB_PREFIX));
  });

  test("verifies replica-set topology and rejects standalone, mongos, non-primary, and dbName mismatch", async () => {
    const dbName = generateHotelReplicaSetDbName();

    await assert.rejects(
      () =>
        verifyHotelReplicaSetConnection(
          createFakeConnection({ dbName: "wrong_db" }),
          dbName
        ),
      HotelReplicaSetHarnessError
    );

    await assert.rejects(
      () =>
        verifyHotelReplicaSetConnection(
          createFakeConnection({
            dbName,
            helloResponse: { isWritablePrimary: true },
          }),
          dbName
        ),
      HotelReplicaSetHarnessError
    );

    await assert.rejects(
      () =>
        verifyHotelReplicaSetConnection(
          createFakeConnection({
            dbName,
            helloResponse: { setName: "rs0", msg: "isdbgrid", isWritablePrimary: true },
          }),
          dbName
        ),
      HotelReplicaSetHarnessError
    );

    await assert.rejects(
      () =>
        verifyHotelReplicaSetConnection(
          createFakeConnection({
            dbName,
            helloResponse: { setName: "rs0", isWritablePrimary: false, ismaster: false },
          }),
          dbName
        ),
      HotelReplicaSetHarnessError
    );

    const verified = await verifyHotelReplicaSetConnection(
      createFakeConnection({ dbName }),
      dbName
    );
    assert.equal(verified.dbName, dbName);
    assert.equal(verified.setName, "rs0");
  });

  test("registers all 10 Hotel models, builds indexes, drops exact dbName, and closes connection in finally", async () => {
    assert.equal(HOTEL_RS_MODEL_GETTERS.length, 10);

    let capturedFake = null;
    let capturedDbName = null;

    const result = await withHotelReplicaSetHarness({
      env: baseValidEnv(),
      createConnection(_uri, opts) {
        capturedFake = createFakeConnection({ dbName: opts.dbName });
        return capturedFake;
      },
      async fn({ dbName, models }) {
        capturedDbName = dbName;
        assert.equal(Object.keys(models).length, 10);
        return "ok";
      },
    });

    assert.equal(result, "ok");
    assert.ok(capturedDbName.startsWith(HOTEL_RS_DB_PREFIX));
    const stats = capturedFake.getStats();
    assert.equal(stats.createdIndexes.length, 10);
    assert.equal(stats.droppedCount, 1);
    assert.equal(stats.closedCount, 1);
  });

  test("drops disposable DB, closes connection, and redacts URIs on callback failure", async () => {
    let capturedFake = null;

    await assert.rejects(
      () =>
        withHotelReplicaSetHarness({
          env: baseValidEnv(),
          createConnection(_uri, opts) {
            capturedFake = createFakeConnection({ dbName: opts.dbName });
            return capturedFake;
          },
          async fn() {
            throw new Error(
              "Failed connecting mongodb://admin:secret@127.0.0.1:27019/?replicaSet=rs0"
            );
          },
        }),
      (error) => {
        assert.equal(error.message.includes("secret"), false);
        assert.equal(error.message.includes("127.0.0.1:27019"), false);
        return true;
      }
    );

    const stats = capturedFake.getStats();
    assert.equal(stats.droppedCount, 1);
    assert.equal(stats.closedCount, 1);
  });
});
