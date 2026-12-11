import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { HOTEL_AUDIT_ACTIONS } from "../lib/hotel/audit.js";
import { parseHotelLocalDate } from "../lib/hotel/dates.js";
import { buildHotelFolio } from "../lib/hotel/services/folio.js";
import { postStayCharge, voidStayCharge } from "../lib/hotel/services/folioCharges.js";
import { recordStayPayment, reverseHotelPayment } from "../lib/hotel/services/payments.js";
import { checkOutStay, extendStay } from "../lib/hotel/services/stays.js";
import { HOTEL_UI_TRANSLATIONS } from "../lib/hotel/uiTranslations.js";

const OID = (n) => `65000000000000000000${String(n).padStart(4, "0")}`;

function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

function makeQuery(rowsPromise) {
  return {
    _sort: null,
    sort(s) {
      this._sort = s;
      return this;
    },
    session() {
      return this;
    },
    async lean() {
      const rows = await rowsPromise();
      if (Array.isArray(rows)) return rows.map(clone);
      return clone(rows);
    },
  };
}

function matchesFilter(doc, filter = {}) {
  for (const [k, v] of Object.entries(filter)) {
    if (k.includes(".")) {
      const [arrField, subField] = k.split(".");
      const arr = Array.isArray(doc[arrField]) ? doc[arrField] : [];
      if (!arr.some((item) => item && String(item[subField]) === String(v))) return false;
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      if ("$ne" in v && String(doc[k]) === String(v.$ne)) return false;
      if ("$in" in v && !v.$in.map(String).includes(String(doc[k]))) return false;
      if ("$lt" in v && !(new Date(doc[k]).getTime() < new Date(v.$lt).getTime())) return false;
      if ("$gt" in v && !(new Date(doc[k]).getTime() > new Date(v.$gt).getTime())) return false;
      if ("$lte" in v && !(new Date(doc[k]).getTime() <= new Date(v.$lte).getTime())) return false;
      continue;
    }
    if (String(doc[k]) !== String(v)) return false;
  }
  return true;
}

function createTransactionalHarness({
  stayOverrides = {},
  reservationOverrides = {},
  extraReservations = [],
  failNextPayment = false,
  failNextExtensionLink = false,
} = {}) {
  const stayId = OID(1);
  const reservationId = OID(2);
  const roomId = OID(3);
  const guestId = OID(4);
  const roomTypeId = OID(5);
  const actorId = OID(9);

  let state = {
    stays: [
      {
        _id: stayId,
        reservationId,
        reservationNumber: "RES-2026-001",
        guestId,
        guestSnapshot: { fullName: "Abebe Bikila", phone: "+251911000000" },
        roomTypeId,
        roomTypeSnapshot: { name: "Deluxe", code: "DLX", capacity: 2 },
        roomId,
        roomSnapshot: { roomNumber: "101", floor: "1" },
        arrivalDate: parseHotelLocalDate("2026-12-06"),
        departureDate: parseHotelLocalDate("2026-12-07"),
        reservationNights: 1,
        adults: 1,
        children: 0,
        nightlyRate: 1000,
        rateSource: "ROOM_TYPE_BASE",
        reservationTotalAmount: 1000,
        expectedCheckOutAt: parseHotelLocalDate("2026-12-07"),
        status: "IN_HOUSE",
        checkedInAt: new Date("2026-12-06T11:00:00.000+03:00"),
        extensionCount: 0,
        extensionHistory: [],
        statusHistory: [],
        ...stayOverrides,
      },
    ],
    reservations: [
      {
        _id: reservationId,
        reservationNumber: "RES-2026-001",
        guestId,
        roomTypeId,
        roomId,
        arrivalDate: parseHotelLocalDate("2026-12-06"),
        departureDate: parseHotelLocalDate("2026-12-07"),
        nights: 1,
        adults: 1,
        children: 0,
        nightlyRate: 1000,
        totalAmount: 1000,
        status: "CHECKED_IN",
        statusHistory: [],
        ...reservationOverrides,
      },
      ...extraReservations,
    ],
    rooms: [{ _id: roomId, roomNumber: "101", operationalStatus: "OCCUPIED", isActive: true }],
    guests: [{ _id: guestId, firstName: "Abebe", lastName: "Bikila", phone: "+251911000000" }],
    roomTypes: [{ _id: roomTypeId, name: "Deluxe", code: "DLX", capacity: 2, baseRate: 1000 }],
    charges: [],
    payments: [],
    reversals: [],
    locks: [],
    audits: [],
  };

  let txSnapshot = null;
  let shouldFailPayment = failNextPayment;
  let shouldFailExtensionLink = failNextExtensionLink;
  let seq = 100;
  const auditCreateOptions = [];

  const makeModel = (key, { isPayment = false } = {}) => ({
    findById(id) {
      return makeQuery(async () => state[key].find((d) => String(d._id) === String(id)) || null);
    },
    findOne(filter = {}) {
      return makeQuery(async () => state[key].find((d) => matchesFilter(d, filter)) || null);
    },
    find(filter = {}) {
      return makeQuery(async () => state[key].filter((d) => matchesFilter(d, filter)));
    },
    async create(docOrArr, options) {
      if (key === "audits") {
        auditCreateOptions.push({ isArray: Array.isArray(docOrArr), hasSession: Boolean(options?.session) });
      }
      const isArr = Array.isArray(docOrArr);
      const docs = isArr ? docOrArr : [docOrArr];
      if (isPayment && shouldFailPayment) {
        shouldFailPayment = false;
        const err = new Error("Simulated payment persistence failure");
        err.status = 500;
        throw err;
      }
      const created = docs.map((d) => {
        if (key === "locks" && state.locks.some((l) => String(l._id) === String(d._id))) {
          const dup = new Error("Duplicate lock");
          dup.code = 11000;
          throw dup;
        }
        const row = { _id: d._id ?? OID(++seq), ...clone(d) };
        state[key].push(row);
        return clone(row);
      });
      return isArr ? created : created[0];
    },
    async updateOne(filter, update) {
      const row = state[key].find((d) => matchesFilter(d, filter));
      if (!row) return { modifiedCount: 0 };
      if (update.$set) Object.assign(row, clone(update.$set));
      return { modifiedCount: 1 };
    },
    findOneAndUpdate(filter, update) {
      return {
        session() {
          return this;
        },
        async lean() {
          if (key === "stays" && update.$set && "extensionHistory.$.paymentId" in update.$set && shouldFailExtensionLink) {
            shouldFailExtensionLink = false;
            throw new Error("Simulated post-payment extension link failure");
          }
          const row = state[key].find((d) => matchesFilter(d, filter));
          if (!row) return null;
          if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
              if (k === "extensionHistory.$.paymentId" && filter["extensionHistory.idempotencyKey"]) {
                const target = (row.extensionHistory || []).find(
                  (e) => e.idempotencyKey === filter["extensionHistory.idempotencyKey"]
                );
                if (target) target.paymentId = clone(v);
              } else {
                row[k] = clone(v);
              }
            }
          }
          if (update.$push) {
            for (const [f, val] of Object.entries(update.$push)) {
              if (!Array.isArray(row[f])) row[f] = [];
              row[f].push(clone(val));
            }
          }
          return clone(row);
        },
      };
    },
    async deleteOne(filter) {
      const before = state[key].length;
      state[key] = state[key].filter((d) => !matchesFilter(d, filter));
      return { deletedCount: before - state[key].length };
    },
  });

  const connection = {
    async startSession() {
      return {
        async withTransaction(fn) {
          txSnapshot = clone(state);
          try {
            const out = await fn();
            txSnapshot = null;
            return out;
          } catch (err) {
            state = txSnapshot;
            txSnapshot = null;
            throw err;
          }
        },
        async endSession() {},
      };
    },
    models: {
      Stay: makeModel("stays"),
      Reservation: makeModel("reservations"),
      Room: makeModel("rooms"),
      Guest: makeModel("guests"),
      RoomType: makeModel("roomTypes"),
      HotelFolioCharge: makeModel("charges"),
      HotelPayment: makeModel("payments", { isPayment: true }),
      HotelPaymentReversal: makeModel("reversals"),
      RoomBookingLock: makeModel("locks"),
      HotelAuditLog: makeModel("audits"),
    },
  };

  return {
    connection,
    stayId,
    reservationId,
    roomId,
    roomTypeId,
    actorReception: { id: actorId, role: "RECEPTIONIST" },
    actorManager: { id: OID(10), role: "MANAGER" },
    getState: () => state,
    getAuditCreateOptions: () => auditCreateOptions,
  };
}

describe("WP-HOTEL-PAYMENT-POLICY-IMPLEMENTATION-1", () => {
  test("Room Service PAY_NOW: creates 1 charge + 1 payment atomically, and rolls back charge if payment fails", async () => {
    const h = createTransactionalHarness();
    const res = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "ROOM_SERVICE",
        description: "Club Sandwich",
        quantity: 2,
        unit: "plate",
        unitAmount: "250.00",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "rs-paynow-1",
      },
      actor: h.actorReception,
      now: new Date("2026-12-06T12:00:00.000+03:00").getTime(),
    });

    assert.equal(res.created, true);
    assert.equal(res.charge.settlementMode, "PAY_NOW");
    assert.equal(res.payment.amountMinor, 50000);
    assert.equal(res.charge.paymentId, res.payment.id);
    assert.equal(h.getState().charges.length, 1);
    assert.equal(h.getState().payments.length, 1);

    // Replay returns original charge without creating a duplicate payment
    const replay = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "ROOM_SERVICE",
        description: "Club Sandwich",
        quantity: 2,
        unit: "plate",
        unitAmount: "250.00",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "rs-paynow-1",
      },
      actor: h.actorReception,
    });
    assert.equal(replay.replayed, true);
    assert.equal(h.getState().charges.length, 1);
    assert.equal(h.getState().payments.length, 1);

    // Payment failure rolls back charge (no partial unpaid PAY_NOW charge left!)
    const hFail = createTransactionalHarness({ failNextPayment: true });
    await assert.rejects(
      postStayCharge({
        connection: hFail.connection,
        stayId: hFail.stayId,
        input: {
          category: "ROOM_SERVICE",
          description: "Coffee",
          quantity: 1,
          unit: "cup",
          unitAmount: "100.00",
          settlementMode: "PAY_NOW",
          paymentMethod: "CARD",
          idempotencyKey: "rs-fail-1",
        },
        actor: hFail.actorReception,
      }),
      /Simulated payment persistence failure/
    );
    assert.equal(hFail.getState().charges.length, 0);
    assert.equal(hFail.getState().payments.length, 0);
  });

  test("HOT-01: voiding a PAY_NOW charge never mutates its linked payment", async () => {
    const h = createTransactionalHarness();
    const res = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "ROOM_SERVICE",
        description: "Club Sandwich",
        quantity: 1,
        unit: "plate",
        unitAmount: "250.00",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "hot01-paynow-1",
      },
      actor: h.actorReception,
      now: new Date("2026-12-06T12:00:00.000+03:00").getTime(),
    });
    assert.equal(res.charge.paymentId, res.payment.id);
    const paymentBefore = clone(h.getState().payments[0]);

    // A manager voids the charge. The charge is append-only VOIDED; its linked
    // payment is a separate financial event and must not change.
    const voided = await voidStayCharge({
      connection: h.connection,
      chargeId: res.charge.id,
      input: { reason: "Entered by mistake" },
      actor: h.actorManager,
      now: new Date("2026-12-06T12:05:00.000+03:00").getTime(),
    });
    assert.equal(voided.charge.status, "VOIDED");
    assert.equal(voided.payment, undefined);

    const paymentAfter = h.getState().payments[0];
    assert.deepEqual(paymentAfter, paymentBefore);
    assert.equal(paymentAfter.status, "RECORDED");
    assert.equal(h.getState().reversals.length, 0);

    // The payment remains in the folio paid total until an explicit refund is
    // recorded, so any resulting overpayment stays visible.
    const folio = await buildHotelFolio({
      connection: h.connection,
      stay: h.getState().stays[0],
      actorRole: "MANAGER",
      now: new Date("2026-12-06T12:06:00.000+03:00").getTime(),
    });
    assert.equal(folio.totalPaidMinor, 25000);
    assert.equal(folio.totalReversedMinor, 0);
    assert.equal(folio.reversalCount, 0);
  });

  test("Room Service PAY_AT_CHECKOUT: requires reason, audits deferred authorization, leaves unpaid, and MANAGER-only void", async () => {
    const h = createTransactionalHarness();

    await assert.rejects(
      postStayCharge({
        connection: h.connection,
        stayId: h.stayId,
        input: {
          category: "LAUNDRY",
          description: "Suit press",
          quantity: 1,
          unit: "item",
          unitAmount: "200.00",
          settlementMode: "PAY_AT_CHECKOUT",
          deferredReason: "   ",
          idempotencyKey: "rs-def-missing",
        },
        actor: h.actorReception,
      }),
      /Invalid request/
    );

    const res = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "LAUNDRY",
        description: "Suit press",
        quantity: 1,
        unit: "item",
        unitAmount: "200.00",
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest requested bill at checkout",
        idempotencyKey: "rs-def-1",
      },
      actor: h.actorReception,
      now: new Date("2026-12-06T12:00:00.000+03:00").getTime(),
    });

    assert.equal(res.charge.settlementMode, "PAY_AT_CHECKOUT");
    assert.equal(res.charge.deferredReason, "Guest requested bill at checkout");
    assert.equal(res.charge.deferredAuthorizedBy, h.actorReception.id);
    assert.equal(res.payment, null);
    assert.equal(res.folio.outstandingBalanceMinor, 120000); // 1000 room + 200 laundry
    assert.ok(
      h.getState().audits.some((a) => a.action === HOTEL_AUDIT_ACTIONS.DEFERRED_PAYMENT_AUTHORIZED)
    );

    // Reception cannot void; Manager can void and VOIDED charge is excluded
    await assert.rejects(
      voidStayCharge({
        connection: h.connection,
        chargeId: res.charge.id,
        input: { reason: "Entered by mistake" },
        actor: h.actorReception,
      }),
      /permission/
    );
    const voided = await voidStayCharge({
      connection: h.connection,
      chargeId: res.charge.id,
      input: { reason: "Entered by mistake" },
      actor: h.actorManager,
    });
    assert.equal(voided.charge.status, "VOIDED");
    const folioAfterVoid = await buildHotelFolio({
      connection: h.connection,
      stay: h.getState().stays[0],
      now: new Date("2026-12-06T12:00:00.000+03:00").getTime(),
    });
    assert.equal(folioAfterVoid.roomServicesTotalMinor, 0);
    assert.equal(folioAfterVoid.outstandingBalanceMinor, 100000);
  });

  test("Stay Extension: PAY_NOW prepays future nights, rolls back on failure, blocks overlap, and checkout settles accurately", async () => {
    const h = createTransactionalHarness();
    const nowMs = new Date("2026-12-06T13:00:00.000+03:00").getTime();

    // Extend from 2026-12-07 to 2026-12-09 (+2 nights = 2000 ETB) with PAY_NOW
    const ext = await extendStay({
      connection: h.connection,
      id: h.stayId,
      input: {
        departureDate: "2026-12-09",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "ext-1",
      },
      actor: h.actorReception,
      now: nowMs,
    });

    assert.equal(ext.extended, true);
    assert.equal(ext.stay.departureLocalDate, "2026-12-09");
    assert.equal(ext.stay.reservationNights, 3);
    assert.equal(ext.reservation.nights, 3);
    assert.equal(ext.reservation.totalAmount, 3000);
    assert.equal(ext.payment.amountMinor, 200000);
    assert.equal(ext.folio.payableCapMinor, 300000);
    assert.equal(ext.folio.totalPaidMinor, 200000);
    assert.equal(ext.folio.outstandingBalanceMinor, 100000); // 1st night still unpaid
    assert.equal(h.getState().rooms[0].operationalStatus, "OCCUPIED");

    // Replay does not extend twice or charge twice
    const replay = await extendStay({
      connection: h.connection,
      id: h.stayId,
      input: {
        departureDate: "2026-12-09",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "ext-1",
      },
      actor: h.actorReception,
      now: nowMs + 1000,
    });
    assert.equal(replay.replayed, true);
    assert.equal(h.getState().payments.length, 1);

    // Different payload with same idempotencyKey -> 409 Conflict
    await assert.rejects(
      extendStay({
        connection: h.connection,
        id: h.stayId,
        input: {
          departureDate: "2026-12-10",
          settlementMode: "PAY_NOW",
          paymentMethod: "CASH",
          idempotencyKey: "ext-1",
        },
        actor: h.actorReception,
      }),
      /Idempotency key was already used/
    );

    // Pay remaining 1st night (1000 ETB) -> settled at checkout on 2026-12-09
    await recordStayPayment({
      connection: h.connection,
      stayId: h.stayId,
      input: { amount: "1000.00", method: "CASH", idempotencyKey: "pay-first-night" },
      actor: h.actorReception,
      now: nowMs + 2000,
    });

    const checkout = await checkOutStay({
      connection: h.connection,
      id: h.stayId,
      actor: h.actorReception,
      now: new Date("2026-12-09T10:00:00.000+03:00").getTime(),
    });
    assert.equal(checkout.stay.status, "CHECKED_OUT");
    assert.equal(checkout.stay.billableNights, 3);
    assert.equal(checkout.stay.roomCharges, 3000);
    assert.equal(checkout.paymentSummary.totalPaid, 3000);
    assert.equal(checkout.paymentSummary.outstandingBalance, 0);

    // Overlap check blocks extending into another CONFIRMED reservation
    const hOverlap = createTransactionalHarness({
      extraReservations: [
        {
          _id: OID(77),
          roomId: OID(3),
          status: "CONFIRMED",
          arrivalDate: parseHotelLocalDate("2026-12-08"),
          departureDate: parseHotelLocalDate("2026-12-10"),
        },
      ],
    });
    await assert.rejects(
      extendStay({
        connection: hOverlap.connection,
        id: hOverlap.stayId,
        input: {
          departureDate: "2026-12-09",
          settlementMode: "PAY_AT_CHECKOUT",
          deferredReason: "Guest extending",
          idempotencyKey: "ext-ov-1",
        },
        actor: hOverlap.actorReception,
      }),
      /already booked/
    );

    // Payment failure rolls back Stay & Reservation extension
    const hExtFail = createTransactionalHarness({ failNextPayment: true });
    await assert.rejects(
      extendStay({
        connection: hExtFail.connection,
        id: hExtFail.stayId,
        input: {
          departureDate: "2026-12-08",
          settlementMode: "PAY_NOW",
          paymentMethod: "CASH",
          idempotencyKey: "ext-fail-1",
        },
        actor: hExtFail.actorReception,
      }),
      /Simulated payment persistence failure/
    );
    assert.equal(hExtFail.getState().stays[0].reservationNights, 1);
    assert.equal(hExtFail.getState().reservations[0].nights, 1);
    assert.equal(hExtFail.getState().payments.length, 0);
  });

  test("Reception UI and EN/AM translations support PAY_NOW default, PAY_AT_CHECKOUT reason, and Extend Stay", () => {
    const uiSrc = fs.readFileSync(
      new URL("../app/components/hotel/InHousePanel.jsx", import.meta.url),
      "utf8"
    );
    assert.ok(uiSrc.includes('useState("PAY_NOW")'));
    assert.ok(uiSrc.includes("PAY_AT_CHECKOUT"));
    assert.ok(uiSrc.includes("function ExtendStayModal"));
    assert.ok(uiSrc.includes("/extend"));

    for (const k of [
      "settlement.payNow",
      "settlement.payAtCheckout",
      "settlement.deferredReason",
      "inhouse.extendStay",
      "extend.title",
      "extend.additionalNights",
      "extend.additionalAmount",
    ]) {
      assert.ok(HOTEL_UI_TRANSLATIONS.en[k]?.trim().length > 0, `Missing EN ${k}`);
      assert.ok(HOTEL_UI_TRANSLATIONS.am[k]?.trim().length > 0, `Missing AM ${k}`);
    }
  });

  test("REMEDIATION-1 Scopes A, B, C, D: Extension payment attribution, session-aware audit rollback, full replay responses, and early-checkout STAY_OVERPAID guard", async () => {
    const h = createTransactionalHarness();
    const nowMs = new Date("2026-12-06T13:00:00.000+03:00").getTime();

    // Scope A: Multiple extensions retain their respective paymentIds (PAY_NOW vs PAY_AT_CHECKOUT)
    const ext1 = await extendStay({
      connection: h.connection,
      id: h.stayId,
      input: {
        departureDate: "2026-12-08",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "rem-ext-1",
      },
      actor: h.actorReception,
      now: nowMs,
    });
    assert.ok(ext1.payment?.id);
    assert.equal(h.getState().stays[0].extensionHistory[0].paymentId, ext1.payment.id);

    const ext2 = await extendStay({
      connection: h.connection,
      id: h.stayId,
      input: {
        departureDate: "2026-12-09",
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Guest will pay final night at checkout",
        idempotencyKey: "rem-ext-2",
      },
      actor: h.actorReception,
      now: nowMs + 1000,
    });
    assert.equal(ext2.payment, null);
    assert.equal(h.getState().stays[0].extensionHistory[1].paymentId, null);

    const ext3 = await extendStay({
      connection: h.connection,
      id: h.stayId,
      input: {
        departureDate: "2026-12-10",
        settlementMode: "PAY_NOW",
        paymentMethod: "CARD",
        idempotencyKey: "rem-ext-3",
      },
      actor: h.actorReception,
      now: nowMs + 2000,
    });
    assert.ok(ext3.payment?.id);
    assert.notEqual(ext3.payment.id, ext1.payment.id);
    assert.equal(h.getState().stays[0].extensionHistory[0].paymentId, ext1.payment.id);
    assert.equal(h.getState().stays[0].extensionHistory[2].paymentId, ext3.payment.id);

    // Scope A replay: PAY_NOW extension replay returns original payment without duplicate
    const ext1Replay = await extendStay({
      connection: h.connection,
      id: h.stayId,
      input: {
        departureDate: "2026-12-08",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "rem-ext-1",
      },
      actor: h.actorReception,
      now: nowMs + 3000,
    });
    assert.equal(ext1Replay.replayed, true);
    assert.equal(ext1Replay.payment?.id, ext1.payment.id);
    assert.equal(h.getState().payments.length, 2);

    // Scope B: PAYMENT_RECORDED audit uses session; transaction abort rolls back BOTH payment & audit
    assert.ok(h.getAuditCreateOptions().some((opt) => opt.hasSession === true));
    const hAbort = createTransactionalHarness({ failNextExtensionLink: true });
    await assert.rejects(
      extendStay({
        connection: hAbort.connection,
        id: hAbort.stayId,
        input: {
          departureDate: "2026-12-08",
          settlementMode: "PAY_NOW",
          paymentMethod: "CASH",
          idempotencyKey: "rem-abort-1",
        },
        actor: hAbort.actorReception,
        now: nowMs,
      }),
      /Simulated post-payment extension link failure/
    );
    assert.equal(hAbort.getState().payments.length, 0);
    assert.equal(
      hAbort.getState().audits.filter((a) => a.action === HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED).length,
      0
    );

    // Scope C: Room Service PAY_NOW & PAY_AT_CHECKOUT replay return charge + folio (+ payment when present)
    const rsNow = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "ROOM_SERVICE",
        description: "Tea",
        quantity: 1,
        unit: "pot",
        unitAmount: "100.00",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "rem-rs-now",
      },
      actor: h.actorReception,
      now: nowMs + 4000,
    });
    const rsNowReplay = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "ROOM_SERVICE",
        description: "Tea",
        quantity: 1,
        unit: "pot",
        unitAmount: "100.00",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "rem-rs-now",
      },
      actor: h.actorReception,
      now: nowMs + 5000,
    });
    assert.equal(rsNowReplay.replayed, true);
    assert.equal(rsNowReplay.charge.id, rsNow.charge.id);
    assert.equal(rsNowReplay.payment?.id, rsNow.payment.id);
    assert.ok(rsNowReplay.folio && rsNowReplay.folio.available === true);

    const rsDef = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "LAUNDRY",
        description: "Ironing",
        quantity: 1,
        unit: "item",
        unitAmount: "150.00",
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Pay at checkout",
        idempotencyKey: "rem-rs-def",
      },
      actor: h.actorReception,
      now: nowMs + 6000,
    });
    const rsDefReplay = await postStayCharge({
      connection: h.connection,
      stayId: h.stayId,
      input: {
        category: "LAUNDRY",
        description: "Ironing",
        quantity: 1,
        unit: "item",
        unitAmount: "150.00",
        settlementMode: "PAY_AT_CHECKOUT",
        deferredReason: "Pay at checkout",
        idempotencyKey: "rem-rs-def",
      },
      actor: h.actorReception,
      now: nowMs + 7000,
    });
    assert.equal(rsDefReplay.replayed, true);
    assert.equal(rsDefReplay.charge.id, rsDef.charge.id);
    assert.equal(rsDefReplay.payment, null);
    assert.ok(rsDefReplay.folio && rsDefReplay.folio.available === true);

    // Scope D: Early checkout after future-night PAY_NOW prepayment rejects strictly with STAY_OVERPAID
    const hEarly = createTransactionalHarness();
    const earlyExt = await extendStay({
      connection: hEarly.connection,
      id: hEarly.stayId,
      input: {
        departureDate: "2026-12-09",
        settlementMode: "PAY_NOW",
        paymentMethod: "CASH",
        idempotencyKey: "early-ext-1",
      },
      actor: hEarly.actorReception,
      now: nowMs,
    });
    // Early checkout on 2026-12-07 (1 night = 1000 ETB, paid = 2000 ETB -> STAY_OVERPAID)
    await assert.rejects(
      checkOutStay({
        connection: hEarly.connection,
        id: hEarly.stayId,
        actor: hEarly.actorReception,
        now: new Date("2026-12-07T10:00:00.000+03:00").getTime(),
      }),
      (err) => err?.code === "STAY_OVERPAID" && err?.status === 409
    );
    assert.equal(hEarly.getState().payments[0].status, "RECORDED");

    // Authorized refund while IN_HOUSE is a separate append-only event. The
    // original extension payment stays RECORDED and the overpayment is removed
    // from the net paid total only when the real refund is confirmed.
    const refund = await reverseHotelPayment({
      connection: hEarly.connection,
      paymentId: earlyExt.payment.id,
      input: {
        refundConfirmed: true,
        paymentReference: earlyExt.payment.paymentNumber,
        reason: "Guest checked out early; refund issued",
        refundReference: "REF-EARLY-001",
        refundDetails: "Cash returned at the front desk",
        idempotencyKey: "early-ext-refund-1",
      },
      actor: hEarly.actorReception,
      now: new Date("2026-12-07T10:05:00.000+03:00").getTime(),
    });
    assert.equal(refund.changed, true);
    assert.equal(refund.payment.status, "RECORDED");
    assert.equal(refund.reversal.paymentId, earlyExt.payment.id);
    assert.equal(refund.reversal.amountMinor, 200000);
    assert.equal(refund.folio.totalPaidMinor, 0);
    assert.equal(refund.folio.totalReversedMinor, 200000);
    assert.equal(hEarly.getState().payments[0].status, "RECORDED");
    assert.equal(hEarly.getState().reversals.length, 1);

    // Overpayment is gone, so the guard is now STAY_NOT_SETTLED rather than
    // STAY_OVERPAID. Pay the remaining night and checkout succeeds.
    await assert.rejects(
      checkOutStay({
        connection: hEarly.connection,
        id: hEarly.stayId,
        actor: hEarly.actorReception,
        now: new Date("2026-12-07T10:10:00.000+03:00").getTime(),
      }),
      (err) => err?.code === "STAY_NOT_SETTLED" && err?.status === 409
    );

    await recordStayPayment({
      connection: hEarly.connection,
      stayId: hEarly.stayId,
      input: { amount: "1000.00", method: "CASH", idempotencyKey: "early-settle-1" },
      actor: hEarly.actorReception,
      now: new Date("2026-12-07T10:11:00.000+03:00").getTime(),
    });
    const settled = await checkOutStay({
      connection: hEarly.connection,
      id: hEarly.stayId,
      actor: hEarly.actorReception,
      now: new Date("2026-12-07T10:12:00.000+03:00").getTime(),
    });
    assert.equal(settled.stay.status, "CHECKED_OUT");
    assert.equal(settled.stay.totalCharges, 1000);
    assert.equal(settled.paymentSummary.totalPaid, 1000);
    assert.equal(settled.paymentSummary.outstandingBalance, 0);
  });
});
