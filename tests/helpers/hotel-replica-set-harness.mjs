// Isolated Hotel MongoDB Replica-Set Test Harness (WP-HOTEL-OPS-2B).
//
// Strictly opt-in: never connects on module import, never reads .env files,
// never imports lib/hotel/db/connection.js, and never targets bono_hotel or
// any production/staging database. Every run generates a unique disposable
// database (hotel_ops_test_*) and drops only that exact database in finally.

import crypto from "node:crypto";
import mongoose from "mongoose";

import { redactSensitiveText } from "../../lib/hotel/errors.js";
import { getHotelAuditLogModel } from "../../lib/hotel/models/hotelAuditLog.js";
import { getHotelFolioChargeModel } from "../../lib/hotel/models/folioCharge.js";
import { getHotelPaymentModel } from "../../lib/hotel/models/hotelPayment.js";
import { getHotelUserModel } from "../../lib/hotel/models/hotelUser.js";
import { getGuestModel } from "../../lib/hotel/models/guest.js";
import { getReservationModel } from "../../lib/hotel/models/reservation.js";
import { getRoomModel } from "../../lib/hotel/models/room.js";
import { getRoomBookingLockModel } from "../../lib/hotel/models/roomBookingLock.js";
import { getRoomTypeModel } from "../../lib/hotel/models/roomType.js";
import { getStayModel } from "../../lib/hotel/models/stay.js";

export const HOTEL_RS_DB_PREFIX = "hotel_ops_test_";
export const HOTEL_RS_ENV = Object.freeze({
  OPT_IN: "HOTEL_REPLICA_TEST_OPT_IN",
  URI: "HOTEL_REPLICA_TEST_MONGODB_URI",
  ALLOW_CI_HOST: "HOTEL_REPLICA_TEST_ALLOW_CI_HOST",
  ALLOWED_HOSTS: "HOTEL_REPLICA_TEST_ALLOWED_HOSTS",
});

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const DEFAULT_MONGODB_PORT = 27017;

const PRODUCTION_MARKERS = Object.freeze([
  "VERCEL_ENV",
  "CONTEXT",
  "DEPLOY_ENV",
  "ENVIRONMENT",
  "APP_ENV",
]);

const INHERITED_ENV_VARS = Object.freeze([
  "ROOM_MONGODB_URI",
  "MONGODB_URI",
  "MONGO_URI",
  "AUTH_SECRET",
  "HOTEL_SESSION_SECRET",
  "HOTEL_PROVISION_MANAGER_PASSWORD",
  "HOTEL_PROVISION_MANAGER_PIN",
  "HOTEL_PROVISION_PIN",
]);

export const HOTEL_RS_MODEL_GETTERS = Object.freeze([
  { label: "HotelAuditLog", getModel: getHotelAuditLogModel },
  { label: "HotelFolioCharge", getModel: getHotelFolioChargeModel },
  { label: "HotelPayment", getModel: getHotelPaymentModel },
  { label: "HotelUser", getModel: getHotelUserModel },
  { label: "Guest", getModel: getGuestModel },
  { label: "Reservation", getModel: getReservationModel },
  { label: "Room", getModel: getRoomModel },
  { label: "RoomBookingLock", getModel: getRoomBookingLockModel },
  { label: "Stay", getModel: getStayModel },
  { label: "RoomType", getModel: getRoomTypeModel },
]);

export class HotelReplicaSetHarnessError extends Error {
  constructor(code, message) {
    super(redactSensitiveText(String(message || "Harness configuration error")));
    this.name = "HotelReplicaSetHarnessError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new HotelReplicaSetHarnessError(code, message);
}

function normalizeHost(hostname) {
  const raw = String(hostname || "").trim().toLowerCase();
  if (raw.startsWith("[") && raw.endsWith("]")) {
    return raw.slice(1, -1);
  }
  return raw;
}

export function generateHotelReplicaSetDbName() {
  const suffix = crypto.randomBytes(4).toString("hex");
  return `${HOTEL_RS_DB_PREFIX}${Date.now()}_${process.pid}_${suffix}`;
}

export function validateHotelReplicaSetConfig(env = process.env) {
  if (String(env?.NODE_ENV || "").trim() !== "test") {
    fail("ENV_NOT_TEST", "NODE_ENV must be 'test' for Hotel replica-set tests");
  }

  if (String(env?.[HOTEL_RS_ENV.OPT_IN] || "").trim() !== "1") {
    fail(
      "OPT_IN_REQUIRED",
      `${HOTEL_RS_ENV.OPT_IN}=1 is required for Hotel replica-set tests`
    );
  }

  for (const marker of PRODUCTION_MARKERS) {
    const val = String(env?.[marker] || "").trim().toLowerCase();
    if (["production", "prod", "live", "staging"].includes(val)) {
      fail(
        "PRODUCTION_MARKER",
        `Refusing Hotel replica-set tests when ${marker}=${val}`
      );
    }
  }

  for (const inherited of INHERITED_ENV_VARS) {
    if (String(env?.[inherited] || "").trim() !== "") {
      fail(
        "INHERITED_ENV_PRESENT",
        `Refusing Hotel replica-set tests while ${inherited} is set in environment`
      );
    }
  }

  const uri = String(env?.[HOTEL_RS_ENV.URI] || "").trim();
  if (!uri) {
    fail(
      "URI_REQUIRED",
      `${HOTEL_RS_ENV.URI} is required (no fallback URI is permitted)`
    );
  }

  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    fail("URI_INVALID", `${HOTEL_RS_ENV.URI} is not a valid URL`);
  }

  if (!["mongodb:", "mongodb+srv:"].includes(parsed.protocol)) {
    fail("URI_PROTOCOL", `Unsupported MongoDB protocol: ${parsed.protocol}`);
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    fail("URI_HOST_MISSING", `${HOTEL_RS_ENV.URI} is missing a hostname`);
  }

  const isLocal = LOCAL_HOSTS.has(host);
  if (isLocal) {
    const port = Number(parsed.port || DEFAULT_MONGODB_PORT);
    if (
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      port === DEFAULT_MONGODB_PORT
    ) {
      fail(
        "LOCAL_PORT_INVALID",
        "Local replica-set test port must be an explicit non-default port (not 27017)"
      );
    }
  } else {
    const allowCi =
      String(env?.[HOTEL_RS_ENV.ALLOW_CI_HOST] || "").trim() === "1";
    const allowedHosts = String(env?.[HOTEL_RS_ENV.ALLOWED_HOSTS] || "")
      .split(",")
      .map((h) => normalizeHost(h))
      .filter(Boolean);
    if (!allowCi || !allowedHosts.includes(host)) {
      fail(
        "HOST_NOT_ALLOWED",
        `Refusing non-local host without ${HOTEL_RS_ENV.ALLOW_CI_HOST}=1 and exact allowlist match`
      );
    }
  }

  const pathDb =
    parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.slice(1) : "";
  if (pathDb !== "") {
    fail(
      "URI_DB_PATH_FORBIDDEN",
      `${HOTEL_RS_ENV.URI} must not specify a database name; the harness generates an isolated per-run database`
    );
  }

  const dbName = generateHotelReplicaSetDbName();
  return Object.freeze({
    uri,
    host,
    isLocal,
    dbName,
  });
}

export async function verifyHotelReplicaSetConnection(connection, expectedDbName) {
  const actualDbName = connection?.db?.databaseName;
  if (actualDbName !== expectedDbName) {
    fail(
      "DB_NAME_MISMATCH",
      `Connected database "${actualDbName}" did not match expected disposable database "${expectedDbName}"`
    );
  }
  if (!String(actualDbName).startsWith(HOTEL_RS_DB_PREFIX)) {
    fail("DB_PREFIX_INVALID", "Connected database lacks safe disposable prefix");
  }

  const admin = connection.db.admin();
  let hello;
  try {
    hello = await admin.command({ hello: 1 });
  } catch {
    hello = await admin.command({ ismaster: 1 });
  }

  if (!hello?.setName || String(hello.setName).trim() === "") {
    fail(
      "TOPOLOGY_NOT_REPLICA_SET",
      "Connected MongoDB target is not a replica set (missing setName)"
    );
  }
  if (String(hello?.msg || "").toLowerCase() === "isdbgrid") {
    fail("TOPOLOGY_MONGOS", "Mongos sharded cluster is not supported by this harness");
  }
  if (hello.isWritablePrimary !== true && hello.ismaster !== true) {
    fail(
      "TOPOLOGY_NOT_WRITABLE",
      "Connected replica-set node is not a writable primary"
    );
  }

  return Object.freeze({
    dbName: actualDbName,
    setName: String(hello.setName),
  });
}

export async function withHotelReplicaSetHarness(options = {}) {
  const {
    env = process.env,
    createConnection = (uri, opts) => mongoose.createConnection(uri, opts),
    fn = typeof options === "function" ? options : undefined,
  } = typeof options === "function" ? {} : options ?? {};
  if (typeof fn !== "function") {
    throw new TypeError("withHotelReplicaSetHarness requires a callback function");
  }

  const config = validateHotelReplicaSetConfig(env);
  let connection = null;
  let verifiedDbName = null;

  try {
    connection = createConnection(config.uri, {
      dbName: config.dbName,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 30000,
      connectTimeoutMS: 10000,
      bufferCommands: false,
    });
    if (typeof connection.asPromise === "function") {
      await connection.asPromise();
    }

    await verifyHotelReplicaSetConnection(connection, config.dbName);
    verifiedDbName = config.dbName;

    const models = {};
    for (const { label, getModel } of HOTEL_RS_MODEL_GETTERS) {
      const model = getModel(connection);
      if (typeof model.createIndexes === "function") {
        await model.createIndexes();
      }
      models[label] = model;
    }

    return await fn({
      connection,
      dbName: verifiedDbName,
      models,
    });
  } catch (error) {
    if (error instanceof HotelReplicaSetHarnessError) throw error;
    const sanitized = new Error(
      redactSensitiveText(error?.message || "Hotel replica-set harness failed")
    );
    sanitized.name = error?.name || "Error";
    sanitized.code = error?.code;
    sanitized.status = error?.status;
    sanitized.details = error?.details;
    // Preserve the wrapped cause for diagnosis. The sanitized message is still
    // the only thing surfaced to callers; the stack keeps the failing line.
    if (error && typeof error === "object") {
      sanitized.cause = error;
      if (typeof error.stack === "string") {
        sanitized.stack = `${sanitized.stack}\nCaused by:\n${error.stack}`;
      }
    }
    throw sanitized;
  } finally {
    if (connection) {
      try {
        if (
          verifiedDbName &&
          verifiedDbName === config.dbName &&
          String(verifiedDbName).startsWith(HOTEL_RS_DB_PREFIX) &&
          connection?.db?.databaseName === verifiedDbName &&
          typeof connection.dropDatabase === "function"
        ) {
          await connection.dropDatabase();
        }
      } finally {
        if (typeof connection.close === "function") {
          await connection.close();
        }
      }
    }
  }
}
