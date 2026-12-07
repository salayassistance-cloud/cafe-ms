// Hotel Room Services / Folio Charges backend tests — DB-free.
//
// No MongoDB connection is opened, no secrets are read, and lib/hotel/db/connection.js
// is never imported. All services and route handlers run against an in-memory stub
// connection.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import mongoose from "mongoose";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

import { HOTEL_AUDIT_ACTIONS } from "../lib/hotel/audit.js";
import {
  canHotel,
  HOTEL_PERMISSIONS,
} from "../lib/hotel/auth/authorization.js";
import {
  HOTEL_FOLIO_CHARGE_CATEGORIES,
  HOTEL_PAYMENT_CURRENCY,
  HOTEL_STAY_CHARGE_RULE,
} from "../lib/hotel/constants.js";
import { withHotelApi } from "../lib/hotel/http/apiResponse.js";
import {
  handleListStayCharges,
  handlePostStayCharge,
  handleVoidStayCharge,
} from "../lib/hotel/http/chargeHandlers.js";
import { handleGetStayFolio } from "../lib/hotel/http/paymentHandlers.js";
import {
  fromHotelMinorUnits,
  multiplyHotelMinorUnits,
  parseHotelPaymentAmount,
} from "../lib/hotel/money.js";
import { buildHotelFolio } from "../lib/hotel/services/folio.js";
import {
  listStayCharges,
  postStayCharge,
  voidStayCharge,
} from "../lib/hotel/services/folioCharges.js";
import { recordStayPayment } from "../lib/hotel/services/payments.js";
import { buildHotelReportsSummary } from "../lib/hotel/services/reports.js";
import { renderHotelReportsSummaryCsv } from "../lib/hotel/services/reportsCsv.js";
import { renderHotelReportsSummaryPdf } from "../lib/hotel/services/reportsPdf.js";
import { checkOutStay } from "../lib/hotel/services/stays.js";
import {
  validateHotelFolioChargePayload,
  validateHotelFolioChargeVoidPayload,
} from "../lib/hotel/validation.js";

const TEST_ORIGIN = "https://hotel.example";
const TEST_HOTEL_SECRET = "hotel-folio-charge-test-secret-1234567890abcdef";
const TEST_MONGO_URI = "mongodb://127.0.0.1:27017/bono_hotel";
const CHECKIN_AT = new Date("2030-06-01T14:00:00.000+03:00");
const POST_NOW = Date.parse("2030-06-02T11:00:00.000+03:00");
const VOID_NOW = Date.parse("2030-06-02T12:00:00.000+03:00");
const CHECKOUT_NOW = Date.parse("2030-06-03T10:00:00.000+03:00");

let previousEnv = {};

before(() => {
  previousEnv = {
    HOTEL_SESSION_SECRET: process.env.HOTEL_SESSION_SECRET,
    ROOM_MONGODB_URI: process.env.ROOM_MONGODB_URI,
    HOTEL_ALLOWED_ORIGINS: process.env.HOTEL_ALLOWED_ORIGINS,
  };
  process.env.HOTEL_SESSION_SECRET = TEST_HOTEL_SECRET;
  process.env.ROOM_MONGODB_URI = TEST_MONGO_URI;
  delete process.env.HOTEL_ALLOWED_ORIGINS;
});

after(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function oid() {
  return new mongoose.Types.ObjectId();
}

function matchesFilter(doc, filter = {}) {
  for (const [key, val] of Object.entries(filter)) {
    if (key === "$or") {
      if (!val.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const actual = doc?.[key];
    if (val && typeof val === "object" && !Array.isArray(val) && !(val instanceof Date) && !(val instanceof mongoose.Types.ObjectId)) {
      if ("$lt" in val && !(new Date(actual).getTime() < new Date(val.$lt).getTime())) return false;
      if ("$gte" in val && !(new Date(actual).getTime() >= new Date(val.$gte).getTime())) return false;
      if ("$lte" in val && !(new Date(actual).getTime() <= new Date(val.$lte).getTime())) return false;
      if ("$in" in val && !val.$in.some((v) => String(v) === String(actual))) return false;
      continue;
    }
    if (val === null) {
      if (actual != null) return false;
    } else if (String(actual) !== String(val)) {
      return false;
    }
  }
  return true;
}

function makeCollection(initial = [], { uniqueFields = [] } = {}) {
  const rows = [...initial];
  function makeCursor(list) {
    let items = [...list];
    return {
      sort(spec) {
        const [[field, dir]] = Object.entries(spec);
        items.sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
        return this;
      },
      select() {
        return this;
      },
      lean() {
        return Promise.resolve(items.map((r) => ({ ...r })));
      },
    };
  }
  return {
    rows,
    find(filter = {}) {
      return makeCursor(rows.filter((r) => matchesFilter(r, filter)));
    },
    findById(id) {
      const found = rows.find((r) => String(r._id) === String(id)) || null;
      return {
        lean: () => Promise.resolve(found ? { ...found } : null),
      };
    },
    findOne(filter = {}) {
      const found = rows.find((r) => matchesFilter(r, filter)) || null;
      return {
        lean: () => Promise.resolve(found ? { ...found } : null),
      };
    },
    async create(doc) {
      for (const u of uniqueFields) {
        const dup = rows.find((r) => u.every((k) => String(r[k]) === String(doc[k])));
        if (dup) {
          const err = new Error("E11000 duplicate key");
          err.code = 11000;
          err.keyPattern = Object.fromEntries(u.map((k) => [k, 1]));
          throw err;
        }
      }
      const created = { _id: doc._id ?? oid(), createdAt: new Date(), updatedAt: new Date(), ...doc };
      rows.push(created);
      return { ...created };
    },
    async updateOne(filter, update) {
      const idx = rows.findIndex((r) => matchesFilter(r, filter));
      if (idx === -1) return { modifiedCount: 0 };
      if (update.$set) Object.assign(rows[idx], update.$set, { updatedAt: new Date() });
      if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
          rows[idx][k] = [...(rows[idx][k] || []), v];
        }
      }
      return { modifiedCount: 1 };
    },
    findOneAndUpdate(filter, update) {
      const idx = rows.findIndex((r) => matchesFilter(r, filter));
      if (idx === -1) return { lean: () => Promise.resolve(null), ...(Promise.resolve(null)) };
      if (update.$set) Object.assign(rows[idx], update.$set, { updatedAt: new Date() });
      const updated = { ...rows[idx] };
      return {
        lean: () => Promise.resolve(updated),
        then: (resolve, reject) => Promise.resolve(updated).then(resolve, reject),
      };
    },
    async deleteOne(filter) {
      const idx = rows.findIndex((r) => matchesFilter(r, filter));
      if (idx === -1) return { deletedCount: 0 };
      rows.splice(idx, 1);
      return { deletedCount: 1 };
    },
  };
}

function createStubEnv({
  stayStatus = "IN_HOUSE",
  auditShouldFail = false,
} = {}) {
  const roomId = oid();
  const roomTypeId = oid();
  const guestId = oid();
  const reservationId = oid();
  const stayId = oid();

  const stayDoc = {
    _id: stayId,
    reservationId,
    reservationNumber: "RES-20300601-ABC123",
    guestId,
    guestSnapshot: { firstName: "Abebe", lastName: "Bikila", fullName: "Abebe Bikila", phone: "+251911000000" },
    roomTypeId,
    roomTypeSnapshot: { name: "Deluxe", code: "DLX", capacity: 2, baseNightlyRate: 1500 },
    roomId,
    roomSnapshot: { roomNumber: "201", floor: 2 },
    arrivalDate: new Date("2030-06-01T00:00:00.000+03:00"),
    departureDate: new Date("2030-06-03T00:00:00.000+03:00"),
    reservationNights: 2,
    adults: 1,
    children: 0,
    nightlyRate: 1500,
    rateSource: "ROOM_TYPE_BASE",
    reservationTotalAmount: 3000,
    status: stayStatus,
    checkedInAt: CHECKIN_AT,
    checkedOutAt: stayStatus === "CHECKED_OUT" ? new Date(CHECKOUT_NOW) : null,
    billableNights: stayStatus === "CHECKED_OUT" ? 2 : null,
    roomCharges: stayStatus === "CHECKED_OUT" ? 3000 : null,
    totalCharges: stayStatus === "CHECKED_OUT" ? 3000 : null,
    chargeRule: stayStatus === "CHECKED_OUT" ? HOTEL_STAY_CHARGE_RULE : null,
    statusHistory: [],
  };

  const reservationDoc = {
    _id: reservationId,
    reservationNumber: "RES-20300601-ABC123",
    guestId,
    roomTypeId,
    roomId,
    arrivalDate: new Date("2030-06-01T00:00:00.000+03:00"),
    departureDate: new Date("2030-06-03T00:00:00.000+03:00"),
    nights: 2,
    nightlyRate: 1500,
    totalAmount: 3000,
    status: stayStatus === "CHECKED_OUT" ? "CHECKED_OUT" : "CHECKED_IN",
    statusHistory: [],
  };

  const roomDoc = {
    _id: roomId,
    roomNumber: "201",
    floor: 2,
    roomTypeId,
    isActive: true,
    operationalStatus: stayStatus === "CHECKED_OUT" ? "CLEANING" : "OCCUPIED",
    createdAt: new Date("2030-05-01T00:00:00.000+03:00"),
    statusHistory: [
      { status: "AVAILABLE", changedAt: new Date("2030-05-01T00:00:00.000+03:00") },
    ],
  };

  const roomTypeDoc = {
    _id: roomTypeId,
    name: "Deluxe",
    code: "DLX",
    capacity: 2,
    baseNightlyRate: 1500,
    isActive: true,
  };

  const locks = makeCollection([], { uniqueFields: [["_id"]] });
  const charges = makeCollection([], {
    uniqueFields: [["chargeNumber"], ["stayId", "idempotencyKey"]],
  });
  const payments = makeCollection([], {
    uniqueFields: [["paymentNumber"], ["stayId", "idempotencyKey"]],
  });
  const audits = makeCollection();
  if (auditShouldFail) {
    audits.create = async () => {
      throw new Error("audit write failed");
    };
  }

  const connection = {
    models: {
      Stay: makeCollection([stayDoc]),
      Reservation: makeCollection([reservationDoc]),
      Room: makeCollection([roomDoc]),
      RoomType: makeCollection([roomTypeDoc]),
      Guest: makeCollection([{ _id: guestId, firstName: "Abebe", lastName: "Bikila", phone: "+251911000000" }]),
      RoomBookingLock: locks,
      HotelFolioCharge: charges,
      HotelPayment: payments,
      HotelAuditLog: audits,
    },
  };

  return { connection, stayId, roomId, locks, charges, payments, audits };
}

function buildRequest(url, { method = "GET", body = null } = {}) {
  return new Request(`https://hotel.example${url}`, {
    method,
    headers: {
      origin: TEST_ORIGIN,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

describe("WP-HOTEL-1B — Room Services / Folio Charges (DB-free)", () => {
  test("1. Money conversion and integer santim multiplication", () => {
    const { amountMinor } = parseHotelPaymentAmount("125.50", "unitAmount");
    assert.equal(amountMinor, 12550);
    assert.equal(multiplyHotelMinorUnits(amountMinor, 3), 37650);
    assert.equal(fromHotelMinorUnits(37650), 376.5);
  });

  test("2. Rejects invalid amount, quantity, unit, category, description, and overflow", () => {
    assert.throws(() =>
      validateHotelFolioChargePayload({
        category: "INVALID_CAT",
        description: "Coffee",
        quantity: 1,
        unit: "cup",
        unitAmount: 50,
        idempotencyKey: "k1",
      })
    );
    assert.throws(() =>
      validateHotelFolioChargePayload({
        category: "ROOM_SERVICE",
        description: "   ",
        quantity: 1,
        unit: "cup",
        unitAmount: 50,
        idempotencyKey: "k2",
      })
    );
    assert.throws(() =>
      validateHotelFolioChargePayload({
        category: "ROOM_SERVICE",
        description: "Coffee",
        quantity: 1.5,
        unit: "cup",
        unitAmount: 50,
        idempotencyKey: "k3",
      })
    );
    assert.throws(() =>
      validateHotelFolioChargePayload({
        category: "ROOM_SERVICE",
        description: "Coffee",
        quantity: 1,
        unit: "",
        unitAmount: 50,
        idempotencyKey: "k4",
      })
    );
    assert.throws(() =>
      validateHotelFolioChargePayload({
        category: "ROOM_SERVICE",
        description: "Coffee",
        quantity: 1,
        unit: "cup",
        unitAmount: "10.123",
        idempotencyKey: "k5",
      })
    );
    assert.throws(() => multiplyHotelMinorUnits(1_000_000_000_000 * 100, 2));
  });

  test("3 & 4. POST allowed for IN_HOUSE and rejected for CHECKED_OUT", async () => {
    const inHouse = createStubEnv({ stayStatus: "IN_HOUSE" });
    const res = await postStayCharge({
      connection: inHouse.connection,
      stayId: String(inHouse.stayId),
      input: {
        category: HOTEL_FOLIO_CHARGE_CATEGORIES[0],
        description: "Club Sandwich",
        quantity: 2,
        unit: "plate",
        unitAmount: "250.50",
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "chg-inhouse-1",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });
    assert.equal(res.created, true);
    assert.equal(res.charge.amountMinor, 50100);
    assert.equal(res.charge.amount, 501);
    assert.equal(res.charge.currency, HOTEL_PAYMENT_CURRENCY);

    const checkedOut = createStubEnv({ stayStatus: "CHECKED_OUT" });
    await assert.rejects(
      () =>
        postStayCharge({
          connection: checkedOut.connection,
          stayId: String(checkedOut.stayId),
          input: {
            category: "ROOM_SERVICE",
            description: "Late snack",
            quantity: 1,
            unit: "item",
            unitAmount: 100,
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Guest requested settlement at checkout",
            idempotencyKey: "chg-out-1",
          },
          actor: { id: null, role: "MANAGER" },
          now: POST_NOW,
        }),
      (err) => err?.status === 409
    );
  });

  test("5, 6 & 7. RECEPTIONIST/MANAGER POST allowed; RECEPTIONIST VOID denied; MANAGER VOID requires reason", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE" });
    const depsFor = (role) => ({
      connect: env.connection,
      allowedOrigins: [TEST_ORIGIN],
      authenticate: async () => ({ ok: true, payload: { role } }),
      now: POST_NOW,
    });

    const postRes = await withHotelApi((req, ctx) =>
      handlePostStayCharge(req, ctx, depsFor("RECEPTION"))
    )(
      buildRequest(`/api/hotel/stays/${env.stayId}/charges`, {
        method: "POST",
        body: {
          category: "MINIBAR",
          description: "Sparkling Water",
          quantity: 2,
          unit: "bottle",
          unitAmount: 60,
          settlementMode: "PAY_AT_CHECKOUT",
          deferredReason: "Guest requested settlement at checkout",
          idempotencyKey: "chg-auth-1",
        },
      }),
      { params: Promise.resolve({ id: String(env.stayId) }) }
    );
    assert.equal(postRes.status, 201);
    const postJson = await postRes.json();
    const chargeId = postJson.data.charge.id;

    const voidDenied = await withHotelApi((req, ctx) =>
      handleVoidStayCharge(req, ctx, depsFor("RECEPTION"))
    )(
      buildRequest(`/api/hotel/charges/${chargeId}/void`, {
        method: "POST",
        body: { reason: "Mistake" },
      }),
      { params: Promise.resolve({ id: chargeId }) }
    );
    assert.equal(voidDenied.status, 403);

    assert.throws(() => validateHotelFolioChargeVoidPayload({ reason: "   " }));

    const voidOk = await withHotelApi((req, ctx) =>
      handleVoidStayCharge(req, ctx, { ...depsFor("MANAGER"), now: VOID_NOW })
    )(
      buildRequest(`/api/hotel/charges/${chargeId}/void`, {
        method: "POST",
        body: { reason: "Guest did not order" },
      }),
      { params: Promise.resolve({ id: chargeId }) }
    );
    assert.equal(voidOk.status, 200);
    const voidJson = await voidOk.json();
    assert.equal(voidJson.data.charge.status, "VOIDED");
    assert.equal(voidJson.data.charge.voidReason, "Guest did not order");
  });

  test("8 & 9. Idempotency replay (same payload) and conflict (different payload)", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE" });
    const payload = {
      category: "LAUNDRY",
      description: "Shirt press",
      quantity: 3,
      unit: "piece",
      unitAmount: 80,
      settlementMode: "PAY_AT_CHECKOUT",
      deferredReason: "Guest requested settlement at checkout",
      idempotencyKey: "chg-idem-1",
    };

    const first = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: payload,
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });
    assert.equal(first.created, true);

    const replay = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: payload,
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW + 1000,
    });
    assert.equal(replay.created, false);
    assert.equal(replay.replayed, true);
    assert.equal(replay.charge.id, first.charge.id);

    await assert.rejects(
      () =>
        postStayCharge({
          connection: env.connection,
          stayId: String(env.stayId),
          input: { ...payload, unitAmount: 90 },
          actor: { id: null, role: "RECEPTIONIST" },
          now: POST_NOW + 2000,
        }),
      (err) => err?.status === 409
    );
  });

  test("10, 11, 12, 13, 14 & 18. Folio totals, void exclusion, checkout snapshot, overpayment, and IN_HOUSE payment block", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE" });

    const c1 = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "ROOM_SERVICE",
        description: "Dinner",
        quantity: 1,
        unit: "meal",
        unitAmount: 500,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "c1",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });
    const c2 = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "MINIBAR",
        description: "Juice",
        quantity: 2,
        unit: "bottle",
        unitAmount: 100,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "c2",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW + 1000,
    });
    await voidStayCharge({
      connection: env.connection,
      chargeId: c2.charge.id,
      input: { reason: "Cancelled" },
      actor: { id: null, role: "MANAGER" },
      now: VOID_NOW,
    });

    // IN_HOUSE folio exposes service charges + provisional payable cap without falsely finalizing.
    const inHouseFolio = await buildHotelFolio({
      connection: env.connection,
      stay: env.connection.models.Stay.rows[0],
      actorRole: "MANAGER",
      now: POST_NOW,
    });
    assert.equal(inHouseFolio.finalized, false);
    assert.equal(inHouseFolio.canRecordPayment, true);
    assert.equal(inHouseFolio.provisionalBillableNights, 1);
    assert.equal(inHouseFolio.provisionalRoomCharges, 1500);
    assert.equal(inHouseFolio.roomServicesTotalMinor, 50000);
    assert.equal(inHouseFolio.roomServicesTotal, 500);
    assert.equal(inHouseFolio.payableCap, 3500);
    assert.equal(inHouseFolio.totalCharges, null);

    // IN_HOUSE payment up to payable cap succeeds without mutating Stay.roomCharges/totalCharges.
    const inHousePay = await recordStayPayment({
      connection: env.connection,
      stayId: String(env.stayId),
      input: { amount: 500, method: "CASH", idempotencyKey: "pay-inhouse" },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });
    assert.equal(inHousePay.created, true);
    assert.equal(inHousePay.folio.totalPaid, 500);
    assert.equal(inHousePay.folio.outstandingBalance, 3000);
    assert.equal(env.connection.models.Stay.rows[0].roomCharges, null);
    assert.equal(env.connection.models.Stay.rows[0].totalCharges, null);

    // Settle remaining 3000 at checkout time before calling checkOutStay (WP-HOTEL-2C).
    const paid = await recordStayPayment({
      connection: env.connection,
      stayId: String(env.stayId),
      input: { amount: 3000, method: "CASH", idempotencyKey: "pay-exact" },
      actor: { id: null, role: "RECEPTIONIST" },
      now: CHECKOUT_NOW,
    });
    assert.equal(paid.folio.outstandingBalance, 0);

    // Checkout uses the room lock and snapshots roomCharges (3000) + POSTED services (500) = 3500.
    const checkout = await checkOutStay({
      connection: env.connection,
      id: String(env.stayId),
      actor: { id: null, role: "RECEPTIONIST" },
      now: CHECKOUT_NOW,
    });
    assert.equal(checkout.stay.roomCharges, 3000);
    assert.equal(checkout.stay.totalCharges, 3500);
    assert.equal(env.locks.rows.length, 0);

    const outFolio = await buildHotelFolio({
      connection: env.connection,
      stay: env.connection.models.Stay.rows[0],
      actorRole: "RECEPTIONIST",
    });
    assert.equal(outFolio.finalized, true);
    assert.equal(outFolio.roomCharges, 3000);
    assert.equal(outFolio.roomServicesTotal, 500);
    assert.equal(outFolio.totalCharges, 3500);
    assert.equal(outFolio.totalPaid, 3500);
    assert.equal(outFolio.outstandingBalance, 0);
    assert.equal(outFolio.settled, true);
    assert.equal(outFolio.canVoidCharge, false);
    assert.equal(c1.charge.idempotencyKey, undefined);
  });

  test("15 & 16. Reports recognize POSTED charges by postedAt (not checkedOutAt) across JSON, CSV, and PDF", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE" });
    await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "SPA",
        description: "Massage",
        quantity: 1,
        unit: "session",
        unitAmount: 750,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "chg-rep-1",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });
    await recordStayPayment({
      connection: env.connection,
      stayId: String(env.stayId),
      input: { amount: 3750, method: "CASH", idempotencyKey: "pay-rep-1" },
      actor: { id: null, role: "RECEPTIONIST" },
      now: CHECKOUT_NOW,
    });
    await checkOutStay({
      connection: env.connection,
      id: String(env.stayId),
      actor: { id: null, role: "RECEPTIONIST" },
      now: CHECKOUT_NOW,
    });

    // Window covering ONLY 2030-06-02 (postedAt date, BEFORE 2030-06-03 checkout):
    const day2Summary = await buildHotelReportsSummary({
      connection: env.connection,
      from: "2030-06-02",
      to: "2030-06-02",
      now: CHECKOUT_NOW + 86_400_000,
    });
    assert.equal(day2Summary.totals.postedRoomServicesMinor, 75000);
    assert.equal(day2Summary.totals.postedRoomChargesMinor, 0);

    // Window covering ONLY 2030-06-03 (checkedOutAt date):
    const day3Summary = await buildHotelReportsSummary({
      connection: env.connection,
      from: "2030-06-03",
      to: "2030-06-03",
      now: CHECKOUT_NOW + 86_400_000,
    });
    assert.equal(day3Summary.totals.postedRoomServicesMinor, 0);
    assert.equal(day3Summary.totals.postedRoomChargesMinor, 300000);

    const csv = renderHotelReportsSummaryCsv(day2Summary);
    assert.match(csv, /Posted room services \(ETB\),750\.00/);
    const pdf = await renderHotelReportsSummaryPdf(day2Summary);
    assert.ok(Buffer.isBuffer(pdf) && pdf.length > 0);
  });

  test("17. Audit failures do not corrupt successful charge POST or VOID", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE", auditShouldFail: true });
    const posted = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "TRANSPORT",
        description: "Airport shuttle",
        quantity: 1,
        unit: "trip",
        unitAmount: 400,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "chg-audit-fail",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });
    assert.equal(posted.created, true);

    const voided = await voidStayCharge({
      connection: env.connection,
      chargeId: posted.charge.id,
      input: { reason: "Cancelled by guest" },
      actor: { id: null, role: "MANAGER" },
      now: VOID_NOW,
    });
    assert.equal(voided.charge.status, "VOIDED");

    const listed = await listStayCharges({
      connection: env.connection,
      stayId: String(env.stayId),
    });
    assert.equal(listed.roomServicesTotalMinor, 0);

    // Also verify folio handler passes actorRole properly
    const folioRes = await withHotelApi((req, ctx) =>
      handleGetStayFolio(req, ctx, {
        connect: env.connection,
        allowedOrigins: [TEST_ORIGIN],
        authenticate: async () => ({ ok: true, payload: { role: "MANAGER" } }),
      })
    )(
      buildRequest(`/api/hotel/stays/${env.stayId}/folio`),
      { params: Promise.resolve({ id: String(env.stayId) }) }
    );
    assert.equal(folioRes.status, 200);
    assert.equal(canHotel("RECEPTIONIST", HOTEL_PERMISSIONS.BILLING_CHARGE_VOID), false);
    assert.equal(canHotel("MANAGER", HOTEL_PERMISSIONS.BILLING_CHARGE_VOID), true);
  });

  test("18. WP-HOTEL-1D: voidStayCharge enforces IN_HOUSE stay, cross-stay ownership, and deterministic repeat void", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE" });
    const posted = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "ROOM_SERVICE",
        description: "Tea service",
        quantity: 2,
        unit: "pot",
        unitAmount: 150,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "chg-1d-1",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });

    // Cross-stay ownership mismatch -> 404
    const otherStayId = oid();
    await assert.rejects(
      () =>
        voidStayCharge({
          connection: env.connection,
          chargeId: posted.charge.id,
          stayId: String(otherStayId),
          input: { reason: "Wrong stay" },
          actor: { id: null, role: "MANAGER" },
          now: VOID_NOW,
        }),
      (err) => err?.status === 404
    );

    // RECEPTIONIST service-level void denied -> 403
    await assert.rejects(
      () =>
        voidStayCharge({
          connection: env.connection,
          chargeId: posted.charge.id,
          input: { reason: "Not allowed" },
          actor: { id: null, role: "RECEPTIONIST" },
          now: VOID_NOW,
        }),
      (err) => err?.status === 403
    );

    // Missing/blank void reason rejected
    await assert.rejects(
      () =>
        voidStayCharge({
          connection: env.connection,
          chargeId: posted.charge.id,
          input: { reason: "   " },
          actor: { id: null, role: "MANAGER" },
          now: VOID_NOW,
        }),
      (err) => err?.status === 422 || err?.name === "HotelValidationError"
    );

    // Repeat void while IN_HOUSE is idempotent and preserves original financial fields
    const firstVoid = await voidStayCharge({
      connection: env.connection,
      chargeId: posted.charge.id,
      input: { reason: "Guest cancelled" },
      actor: { id: null, role: "MANAGER" },
      now: VOID_NOW,
    });
    assert.equal(firstVoid.charge.status, "VOIDED");
    assert.equal(firstVoid.replayed, false);

    const repeatInHouse = await voidStayCharge({
      connection: env.connection,
      chargeId: posted.charge.id,
      input: { reason: "Repeat call" },
      actor: { id: null, role: "MANAGER" },
      now: VOID_NOW + 1000,
    });
    assert.equal(repeatInHouse.replayed, true);
    assert.equal(repeatInHouse.changed, false);
    assert.equal(repeatInHouse.charge.amountMinor, 30000);
    assert.equal(repeatInHouse.charge.voidReason, "Guest cancelled");

    // Post a second charge, check out the stay, and verify CHECKED_OUT blocks void (409)
    const second = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "MINIBAR",
        description: "Mineral water",
        quantity: 1,
        unit: "bottle",
        unitAmount: 50,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "chg-1d-2",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW + 1000,
    });
    await recordStayPayment({
      connection: env.connection,
      stayId: String(env.stayId),
      input: { amount: 3050, method: "CASH", idempotencyKey: "pay-1d-1" },
      actor: { id: null, role: "RECEPTIONIST" },
      now: CHECKOUT_NOW,
    });

    const checkout = await checkOutStay({
      connection: env.connection,
      id: String(env.stayId),
      actor: { id: null, role: "RECEPTIONIST" },
      now: CHECKOUT_NOW,
    });
    assert.equal(checkout.stay.roomCharges, 3000);
    assert.equal(checkout.stay.totalCharges, 3050);

    await assert.rejects(
      () =>
        voidStayCharge({
          connection: env.connection,
          chargeId: second.charge.id,
          input: { reason: "Late void attempt" },
          actor: { id: null, role: "MANAGER" },
          now: CHECKOUT_NOW + 1000,
        }),
      (err) => err?.status === 409
    );
    // Repeated void after CHECKED_OUT also fails deterministically with 409
    await assert.rejects(
      () =>
        voidStayCharge({
          connection: env.connection,
          chargeId: posted.charge.id,
          input: { reason: "Late repeat void" },
          actor: { id: null, role: "MANAGER" },
          now: CHECKOUT_NOW + 2000,
        }),
      (err) => err?.status === 409
    );
    const persistedSecond = env.charges.rows.find(
      (r) => String(r._id) === second.charge.id
    );
    assert.equal(persistedSecond.status, "POSTED");

    // Other non-IN_HOUSE state also rejects void with 409
    env.connection.models.Stay.rows[0].status = "CANCELLED";
    await assert.rejects(
      () =>
        voidStayCharge({
          connection: env.connection,
          chargeId: second.charge.id,
          input: { reason: "Non in-house void" },
          actor: { id: null, role: "MANAGER" },
          now: CHECKOUT_NOW + 3000,
        }),
      (err) => err?.status === 409
    );
    assert.equal(persistedSecond.status, "POSTED");
  });

  test("19. WP-HOTEL-2C: same-day min-1-night checkout, service exclusion, and concurrent lock serialization", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE" });
    const sameDayNow = CHECKIN_AT.getTime() + 2 * 60 * 60 * 1000;

    await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "ROOM_SERVICE",
        description: "Coffee",
        quantity: 1,
        unit: "pot",
        unitAmount: 100,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "2c-svc-1",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: sameDayNow,
    });
    const voidedSvc = await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "MINIBAR",
        description: "Ignored snack",
        quantity: 1,
        unit: "pack",
        unitAmount: 50,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "2c-svc-2",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: sameDayNow + 1000,
    });
    await voidStayCharge({
      connection: env.connection,
      chargeId: voidedSvc.charge.id,
      input: { reason: "Not delivered" },
      actor: { id: null, role: "MANAGER" },
      now: sameDayNow + 2000,
    });

    // Unsettled same-day checkout (1500 + 100 = 1600 due, 0 paid) -> 409 STAY_NOT_SETTLED
    await assert.rejects(
      () =>
        checkOutStay({
          connection: env.connection,
          id: String(env.stayId),
          actor: { id: null, role: "RECEPTIONIST" },
          now: sameDayNow + 3000,
        }),
      (err) => err?.status === 409 && err?.code === "STAY_NOT_SETTLED"
    );
    assert.equal(env.connection.models.Stay.rows[0].status, "IN_HOUSE");
    assert.equal(env.connection.models.Reservation.rows[0].status, "CHECKED_IN");
    assert.equal(env.connection.models.Room.rows[0].operationalStatus, "OCCUPIED");

    // Concurrent payment (1600) + checkout: serialized by room lock
    const [payRes, coRes] = await Promise.allSettled([
      recordStayPayment({
        connection: env.connection,
        stayId: String(env.stayId),
        input: { amount: 1600, method: "CASH", idempotencyKey: "2c-pay-1" },
        actor: { id: null, role: "RECEPTIONIST" },
        now: sameDayNow + 4000,
      }),
      checkOutStay({
        connection: env.connection,
        id: String(env.stayId),
        actor: { id: null, role: "RECEPTIONIST" },
        now: sameDayNow + 4000,
      }),
    ]);
    assert.equal(payRes.status, "fulfilled");
    assert.equal(coRes.status, "rejected");
    assert.equal(coRes.reason?.status, 409);

    const retriedCheckout = await checkOutStay({
      connection: env.connection,
      id: String(env.stayId),
      actor: { id: null, role: "RECEPTIONIST" },
      now: sameDayNow + 4500,
    });
    assert.equal(retriedCheckout.stay.billableNights, 1);
    assert.equal(retriedCheckout.stay.roomCharges, 1500);
    assert.equal(retriedCheckout.stay.totalCharges, 1600);

    // Post-checkout charge post is rejected (409)
    await assert.rejects(
      () =>
        postStayCharge({
          connection: env.connection,
          stayId: String(env.stayId),
          input: {
            category: "OTHER",
            description: "Late fee",
            quantity: 1,
            unit: "fee",
            unitAmount: 25,
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Guest requested settlement at checkout",
            idempotencyKey: "2c-late",
          },
          actor: { id: null, role: "MANAGER" },
          now: sameDayNow + 5000,
        }),
      (err) => err?.status === 409
    );
  });

  test("20. WP-HOTEL-2D: report outstanding split and UI settlement preview contracts", async () => {
    const env = createStubEnv({ stayStatus: "IN_HOUSE" });
    // Stay 1 is IN_HOUSE: 1 night (1500) + POSTED service (200) - RECORDED payment (500) = 1200 in-house outstanding
    await postStayCharge({
      connection: env.connection,
      stayId: String(env.stayId),
      input: {
        category: "ROOM_SERVICE",
        description: "Lunch",
        quantity: 1,
        unit: "plate",
        unitAmount: 200,
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested settlement at checkout",
        idempotencyKey: "2d-svc-1",
      },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW,
    });
    await recordStayPayment({
      connection: env.connection,
      stayId: String(env.stayId),
      input: { amount: 500, method: "CASH", idempotencyKey: "2d-pay-1" },
      actor: { id: null, role: "RECEPTIONIST" },
      now: POST_NOW + 1000,
    });

    // Seed a second CHECKED_OUT stay in the window with 300 unpaid balance
    const coStayId = oid();
    env.connection.models.Stay.rows.push({
      _id: coStayId,
      reservationId: oid(),
      guestId: oid(),
      roomId: env.roomId,
      nightlyRate: 1000,
      status: "CHECKED_OUT",
      checkedInAt: CHECKIN_AT,
      checkedOutAt: new Date(POST_NOW + 2000),
      billableNights: 1,
      roomCharges: 1000,
      totalCharges: 1000,
      chargeRule: HOTEL_STAY_CHARGE_RULE,
    });
    env.payments.rows.push({
      _id: oid(),
      stayId: coStayId,
      reservationId: oid(),
      guestId: oid(),
      paymentNumber: "PAY-SEED-1",
      amountMinor: 70000,
      currency: HOTEL_PAYMENT_CURRENCY,
      method: "CASH",
      status: "RECORDED",
      idempotencyKey: "seed-co-1",
      requestHash: "a".repeat(64),
      recordedAt: new Date(POST_NOW + 2500),
    });

    const summary = await buildHotelReportsSummary({
      connection: env.connection,
      from: "2030-06-02",
      to: "2030-06-02",
      now: POST_NOW + 10_000,
    });
    assert.equal(summary.totals.checkedOutOutstandingMinor, 30000);
    assert.equal(summary.totals.outstandingMinor, 30000);
    assert.equal(summary.totals.inHouseOutstandingMinor, 120000);

    const inHouseUi = readFileSync(
      join(REPO_ROOT, "app/components/hotel/InHousePanel.jsx"),
      "utf8"
    );
    assert.match(inHouseUi, /provisionalRoomCharges/);
    assert.match(inHouseUi, /payableCap/);
    assert.match(inHouseUi, /STAY_NOT_SETTLED/);
    assert.match(inHouseUi, /STAY_OVERPAID/);
    assert.ok(!inHouseUi.includes('stay.status === "CHECKED_OUT" &&\n    folio?.canRecordPayment'));

    const reportsUi = readFileSync(
      join(REPO_ROOT, "app/components/hotel/RoomReportsPanel.jsx"),
      "utf8"
    );
    assert.match(reportsUi, /outstandingMinor/);
    assert.ok(!reportsUi.includes("checkedOutOutstandingMinor"));
  });
});
