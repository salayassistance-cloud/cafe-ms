// Isolated POS MongoDB Replica-Set Test Harness (WP-2AD).
//
// Strictly opt-in: never connects on module import, never reads .env files,
// never falls back to production/hotel URIs, and never creates/syncs indexes.
import crypto from "crypto";
import mongoose from "mongoose";
import { getOrderModel } from "@/lib/models/Order";
import { getInventoryReservationModel } from "@/lib/models/InventoryReservation";
import { getInventoryItemModel } from "@/lib/models/InventoryItem";
import { getExtraItemModel } from "@/lib/models/ExtraItem";
import { getMenuItemModel } from "@/lib/models/MenuItem";
import { getStockMovementModel } from "@/lib/models/StockMovement";
import { getRecipeModel } from "@/lib/models/Recipe";
import { getStaffModel } from "@/lib/models/Staff";

const PRODUCTION_MARKERS = [
  "NODE_ENV",
  "VERCEL_ENV",
  "CONTEXT",
  "DEPLOY_ENV",
  "ENVIRONMENT",
  "APP_ENV",
];

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function normalizeHost(hostname) {
  const raw = String(hostname || "").trim().toLowerCase();
  if (raw.startsWith("[") && raw.endsWith("]")) {
    return raw.slice(1, -1);
  }
  return raw;
}

export function generateRunDbName() {
  return `bono_pos_test_rs_${Date.now()}_${process.pid}_${crypto.randomUUID().slice(0, 8)}`;
}

export function validateReplicaSetTestConfig(env = process.env) {
  for (const marker of PRODUCTION_MARKERS) {
    const val = String(env[marker] || "").trim().toLowerCase();
    if (["production", "prod", "live"].includes(val)) {
      throw new Error(`Refusing replica-set test execution when ${marker}=${val}`);
    }
  }

  const uri = String(env.POS_REPLICA_TEST_MONGODB_URI || "").trim();
  if (!uri) {
    throw new Error(
      "POS_REPLICA_TEST_MONGODB_URI is required for replica-set tests (no fallback URI is permitted)"
    );
  }

  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error("POS_REPLICA_TEST_MONGODB_URI is not a valid URL");
  }

  if (!["mongodb:", "mongodb+srv:"].includes(parsed.protocol)) {
    throw new Error(`Unsupported MongoDB protocol: ${parsed.protocol}`);
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    throw new Error("POS_REPLICA_TEST_MONGODB_URI is missing a hostname");
  }

  const isLocal = LOCAL_HOSTS.has(host);
  if (!isLocal) {
    const allowCi = String(env.POS_REPLICA_TEST_ALLOW_CI_HOST || "").trim() === "1";
    const allowedHosts = String(env.POS_REPLICA_TEST_ALLOWED_HOSTS || "")
      .split(",")
      .map((h) => normalizeHost(h))
      .filter(Boolean);
    if (!allowCi || !allowedHosts.includes(host)) {
      throw new Error(
        `Refusing non-local replica-set host "${host}" without POS_REPLICA_TEST_ALLOW_CI_HOST=1 and exact match in POS_REPLICA_TEST_ALLOWED_HOSTS`
      );
    }
  }

  const pathDb = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.slice(1) : "";
  if (pathDb && !/^bono_pos_test_rs_/.test(pathDb)) {
    throw new Error(
      `Refusing POS_REPLICA_TEST_MONGODB_URI with unexpected database path "/${pathDb}"`
    );
  }

  return Object.freeze({
    uri,
    host,
    runDbName: generateRunDbName(),
  });
}

export async function inspectRequiredIndexes(conn) {
  const orderIndexes = await conn.collection("orders").indexes();
  const hasIdemPartialIndex = orderIndexes.some((idx) => {
    const k = idx?.key || {};
    const pfe = idx?.partialFilterExpression || {};
    return (
      idx?.unique === true &&
      k.waiterId === 1 &&
      k.clientRequestId === 1 &&
      pfe?.clientRequestId?.$type === "string"
    );
  });

  if (!hasIdemPartialIndex) {
    throw new Error(
      "Missing required partial unique index { waiterId: 1, clientRequestId: 1 } (partialFilterExpression: { clientRequestId: { $type: 'string' } }) on orders collection. " +
        "Create schema indexes on this isolated test DB before executing replica-set tests."
    );
  }

  return { orderIndexes };
}

export async function openIsolatedReplicaSetConnection(env = process.env) {
  const config = validateReplicaSetTestConfig(env);
  const conn = mongoose.createConnection(config.uri, {
    dbName: config.runDbName,
    serverSelectionTimeoutMS: 5000,
  });

  try {
    await conn.asPromise();
    const hello = await conn.db.admin().command({ hello: 1 });
    if (!hello?.setName || hello?.isWritablePrimary !== true) {
      throw new Error(
        `Target MongoDB must be a writable replica-set primary (setName=${hello?.setName || "none"}, isWritablePrimary=${hello?.isWritablePrimary})`
      );
    }

    // Bind POS models onto the isolated connection instance.
    getOrderModel(conn);
    getInventoryReservationModel(conn);
    getInventoryItemModel(conn);
    getExtraItemModel(conn);
    getMenuItemModel(conn);
    getStockMovementModel(conn);
    getRecipeModel(conn);
    getStaffModel(conn);

    return Object.freeze({
      conn,
      runDbName: config.runDbName,
    });
  } catch (err) {
    try {
      await conn.close();
    } catch {}
    throw err;
  }
}

export async function closeIsolatedReplicaSetConnection(handle) {
  if (!handle || !handle.conn) return;
  const { conn, runDbName } = handle;
  try {
    if (conn.name === runDbName && typeof conn.dropDatabase === "function") {
      await conn.dropDatabase();
    }
  } finally {
    try {
      await conn.close();
    } catch {}
  }
}
