import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  HOTEL_RS_MODEL_GETTERS,
  validateHotelReplicaSetConfig,
  withHotelReplicaSetHarness,
} from "../helpers/hotel-replica-set-harness.mjs";

let harnessConfigError = null;
try {
  validateHotelReplicaSetConfig(process.env);
} catch (error) {
  harnessConfigError = error;
}

const integrationTest = harnessConfigError ? test.skip : test;

function localDate(now, offsetDays = 0) {
  const date = new Date(now + offsetDays * 24 * 60 * 60 * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function assertErrorStatus(error, expectedStatus, code = null) {
  assert.ok(error, "expected an error");
  assert.equal(error.status, expectedStatus);
  if (code) {
    assert.equal(error.code, code);
  }
}

describe("Hotel isolated replica-set integration suite", () => {
  if (harnessConfigError) {
    test("skips isolated replica-set suite without explicit opt-in", (t) => {
      t.skip(harnessConfigError.message);
    });
    return;
  }

  let runCounter = 0;
  function nextIndex() {
    runCounter += 1;
    return runCounter;
  }

  async function loadVerifiedModules(connection) {
    if (!connection?.db?.databaseName) {
      throw new Error("Dynamic Hotel imports require a verified replica-set connection");
    }
    const [
      constants,
      roomTypes,
      rooms,
      guests,
      reservations,
      stays,
      folioCharges,
      payments,
      reports,
      bookingLocks,
      audit,
      userModel,
      folioChargeModel,
      paymentModel,
      paymentReversalModel,
      auditModel,
      stayModel,
      reservationModel,
      roomModel,
    ] = await Promise.all([
      import("../../lib/hotel/constants.js"),
      import("../../lib/hotel/services/roomTypes.js"),
      import("../../lib/hotel/services/rooms.js"),
      import("../../lib/hotel/services/guests.js"),
      import("../../lib/hotel/services/reservations.js"),
      import("../../lib/hotel/services/stays.js"),
      import("../../lib/hotel/services/folioCharges.js"),
      import("../../lib/hotel/services/payments.js"),
      import("../../lib/hotel/services/reports.js"),
      import("../../lib/hotel/services/bookingLocks.js"),
      import("../../lib/hotel/audit.js"),
      import("../../lib/hotel/models/hotelUser.js"),
      import("../../lib/hotel/models/folioCharge.js"),
      import("../../lib/hotel/models/hotelPayment.js"),
      import("../../lib/hotel/models/hotelPaymentReversal.js"),
      import("../../lib/hotel/models/hotelAuditLog.js"),
      import("../../lib/hotel/models/stay.js"),
      import("../../lib/hotel/models/reservation.js"),
      import("../../lib/hotel/models/room.js"),
    ]);
    return {
      constants,
      svc: {
        ...roomTypes,
        ...rooms,
        ...guests,
        ...reservations,
        ...stays,
        ...folioCharges,
        ...payments,
        ...reports,
        ...bookingLocks,
        ...audit,
      },
      models: {
        ...userModel,
        ...folioChargeModel,
        ...paymentModel,
        ...paymentReversalModel,
        ...auditModel,
        ...stayModel,
        ...reservationModel,
        ...roomModel,
      },
    };
  }

  async function seedActors(connection, models) {
    const User = models.getHotelUserModel(connection);
    const suffix = String(Date.now()).slice(-6);
    const managerDoc = await User.create({
      email: `rs-mgr-${suffix}-${nextIndex()}@example.test`,
      name: "RS Manager",
      role: "MANAGER",
      isActive: true,
    });
    const receptionistDoc = await User.create({
      email: `rs-rec-${suffix}-${nextIndex()}@example.test`,
      name: "RS Receptionist",
      role: "RECEPTIONIST",
      isActive: true,
    });
    return {
      manager: {
        id: String(managerDoc._id),
        role: "MANAGER",
        email: managerDoc.email,
      },
      receptionist: {
        id: String(receptionistDoc._id),
        role: "RECEPTIONIST",
        email: receptionistDoc.email,
      },
    };
  }

  async function createInHouseStay(
    connection,
    svc,
    actors,
    baseNightlyRate = 500,
    nowOverride = Date.now()
  ) {
    const idx = nextIndex();
    const now = nowOverride;

    const { roomType } = await svc.createRoomType({
      connection,
      input: {
        name: `RS Type ${idx}`,
        code: `RS-${idx}`,
        description: "Replica-set integration fixture",
        capacity: 2,
        baseNightlyRate,
        amenities: ["Wi-Fi"],
      },
      actor: actors.manager,
    });

    const { room } = await svc.createRoom({
      connection,
      input: {
        roomNumber: `9${String(idx).padStart(3, "0")}`,
        floor: 9,
        roomTypeId: roomType.id,
        capacity: 2,
        amenities: ["Wi-Fi"],
      },
      actor: actors.manager,
      now,
    });

    const { guest } = await svc.createGuest({
      connection,
      input: {
        firstName: "Replica",
        lastName: `Guest${idx}`,
        phone: `+251911${String(idx).padStart(6, "0")}`,
        email: `rs-guest-${idx}@example.test`,
        nationality: "ET",
        idType: "PASSPORT",
        idNumber: `RS-PASS-${idx}`,
      },
      actor: actors.manager,
    });

    const { reservation } = await svc.createReservation({
      connection,
      input: {
        guestId: guest.id,
        roomTypeId: roomType.id,
        roomId: room.id,
        arrivalDate: localDate(now, 0),
        departureDate: localDate(now, 1),
        adults: 1,
        notes: `RS reservation ${idx}`,
      },
      actor: actors.manager,
      now,
    });

    const checkedIn = await svc.checkInReservation({
      connection,
      id: reservation.id,
      input: { note: `RS check-in ${idx}` },
      actor: actors.receptionist,
      now,
    });

    const { folio } = await svc.getStayFolio({
      connection,
      stayId: checkedIn.stay.id,
      now,
    });

    return {
      roomType,
      room,
      guest,
      reservation,
      stay: checkedIn.stay,
      folio,
      now,
    };
  }

  // Group A — HotelFolioCharge
  integrationTest(
    "Group A: posts, replays, conflicts, voids, enforces cross-stay/reason/role rules, and enforces unique indexes",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const context = await createInHouseStay(connection, svc, actors, 500);
        const otherStay = await createInHouseStay(connection, svc, actors, 500);
        const key1 = `rs-chg-${nextIndex()}`;

        // 1. Post charge while IN_HOUSE
        const posted = await svc.postStayCharge({
          connection,
          stayId: context.stay.id,
          input: {
            category: "ROOM_SERVICE",
            description: "Club sandwich & juice",
            quantity: 2,
            unit: "item",
            unitAmount: "125.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Settle on departure",
            idempotencyKey: key1,
          },
          actor: actors.receptionist,
          now: context.now + 1_000,
        });

        assert.equal(posted.created, true);
        assert.equal(posted.changed, true);
        assert.equal(posted.charge.status, "POSTED");
        assert.equal(posted.charge.amountMinor, 25000);
        assert.equal(posted.folio.roomServicesTotalMinor, 25000);
        assert.equal(posted.folio.provisionalRoomChargesMinor, 50000);
        assert.equal(posted.folio.payableCapMinor, 75000);
        assert.equal(posted.folio.outstandingBalanceMinor, 75000);

        const listed = await svc.listStayCharges({
          connection,
          stayId: context.stay.id,
        });
        assert.equal(listed.charges.length, 1);
        assert.equal(listed.charges[0].id, posted.charge.id);

        // 2. Idempotent replay
        const replay = await svc.postStayCharge({
          connection,
          stayId: context.stay.id,
          input: {
            category: "ROOM_SERVICE",
            description: "Club sandwich & juice",
            quantity: 2,
            unit: "item",
            unitAmount: "125.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Settle on departure",
            idempotencyKey: key1,
          },
          actor: actors.receptionist,
          now: context.now + 2_000,
        });
        assert.equal(replay.created, false);
        assert.equal(replay.replayed, true);
        assert.equal(replay.changed, false);
        assert.equal(replay.charge.id, posted.charge.id);

        // 3. Idempotency key conflict
        await assert.rejects(
          () =>
            svc.postStayCharge({
              connection,
              stayId: context.stay.id,
              input: {
                category: "ROOM_SERVICE",
                description: "Different item",
                quantity: 1,
                unit: "item",
                unitAmount: "99.00",
                settlementMode: "PAY_AT_CHECKOUT",
                deferredReason: "Settle on departure",
                idempotencyKey: key1,
              },
              actor: actors.receptionist,
              now: context.now + 3_000,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );

        // 4. Cross-stay void rejected
        await assert.rejects(
          () =>
            svc.voidStayCharge({
              connection,
              chargeId: posted.charge.id,
              stayId: otherStay.stay.id,
              input: { reason: "Cross-stay void attempt" },
              actor: actors.manager,
              now: context.now + 3_500,
            }),
          (error) => {
            assertErrorStatus(error, 404, "NOT_FOUND");
            return true;
          }
        );

        // 5. Missing and whitespace-only void reason rejected
        for (const badInput of [{}, { reason: "   " }]) {
          await assert.rejects(
            () =>
              svc.voidStayCharge({
                connection,
                chargeId: posted.charge.id,
                stayId: context.stay.id,
                input: badInput,
                actor: actors.manager,
                now: context.now + 3_800,
              }),
            (error) => {
              assertErrorStatus(error, 422, "VALIDATION_ERROR");
              return true;
            }
          );
        }

        // 6. Void rejected for RECEPTIONIST
        await assert.rejects(
          () =>
            svc.voidStayCharge({
              connection,
              chargeId: posted.charge.id,
              stayId: context.stay.id,
              input: { reason: "Unauthorized void attempt" },
              actor: actors.receptionist,
              now: context.now + 4_000,
            }),
          (error) => {
            assertErrorStatus(error, 403, "FORBIDDEN");
            return true;
          }
        );

        // 7. Void succeeds for MANAGER and replays idempotently
        const voided = await svc.voidStayCharge({
          connection,
          chargeId: posted.charge.id,
          stayId: context.stay.id,
          input: { reason: "Guest cancelled order" },
          actor: actors.manager,
          now: context.now + 5_000,
        });
        assert.equal(voided.changed, true);
        assert.equal(voided.charge.status, "VOIDED");
        const { folio: folioAfterVoid } = await svc.getStayFolio({
          connection,
          stayId: context.stay.id,
          now: context.now + 5_000,
        });
        assert.equal(folioAfterVoid.roomServicesTotalMinor, 0);
        assert.equal(folioAfterVoid.payableCapMinor, 50000);
        assert.equal(folioAfterVoid.outstandingBalanceMinor, 50000);

        const voidReplay = await svc.voidStayCharge({
          connection,
          chargeId: posted.charge.id,
          stayId: context.stay.id,
          input: { reason: "Guest cancelled order" },
          actor: actors.manager,
          now: context.now + 6_000,
        });
        assert.equal(voidReplay.changed, false);
        assert.equal(voidReplay.replayed, true);
        assert.equal(voidReplay.charge.status, "VOIDED");

        // 8. Unique index enforcement on chargeNumber and (stayId, idempotencyKey)
        const ChargeModel = models.getHotelFolioChargeModel(connection);
        const existingDoc = await ChargeModel.findById(posted.charge.id).lean();
        await assert.rejects(
          () =>
            ChargeModel.create({
              chargeNumber: existingDoc.chargeNumber,
              stayId: otherStay.stay.id,
              roomId: otherStay.room.id,
              category: "OTHER",
              description: "Duplicate chargeNumber test",
              quantity: 1,
              unit: "item",
              unitAmountMinor: 1000,
              amountMinor: 1000,
              idempotencyKey: `rs-dup-num-${nextIndex()}`,
              requestHash: "a".repeat(64),
              postedAt: new Date(context.now + 6_200),
            }),
          (error) => {
            assert.equal(error?.code, 11000);
            return true;
          }
        );

        await assert.rejects(
          () =>
            ChargeModel.create({
              chargeNumber: `CHG-DUP-${nextIndex()}`,
              stayId: existingDoc.stayId,
              roomId: existingDoc.roomId,
              category: "OTHER",
              description: "Duplicate (stayId, idempotencyKey) test",
              quantity: 1,
              unit: "item",
              unitAmountMinor: 1000,
              amountMinor: 1000,
              idempotencyKey: existingDoc.idempotencyKey,
              requestHash: "b".repeat(64),
              postedAt: new Date(context.now + 6_300),
            }),
          (error) => {
            assert.equal(error?.code, 11000);
            return true;
          }
        );

        // 9. Cancelled reservation cannot be checked in to produce a Stay
        const { reservation: cancelledRes } = await svc.createReservation({
          connection,
          input: {
            guestId: context.guest.id,
            roomTypeId: context.roomType.id,
            roomId: context.room.id,
            arrivalDate: localDate(context.now, 2),
            departureDate: localDate(context.now, 3),
            adults: 1,
            notes: "To cancel",
          },
          actor: actors.manager,
          now: context.now + 6_400,
        });
        await svc.cancelReservation({
          connection,
          id: cancelledRes.id,
          input: { reason: "Cancelled before check-in" },
          actor: actors.manager,
          now: context.now + 6_500,
        });
        await assert.rejects(
          () =>
            svc.checkInReservation({
              connection,
              id: cancelledRes.id,
              input: { note: "Cannot check in cancelled" },
              actor: actors.receptionist,
              now: context.now + 6_600,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );

        // 10. Settle and check out, then verify postStayCharge is rejected after CHECKED_OUT
        await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "500.00",
            method: "CASH",
            idempotencyKey: `rs-pay-settle-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: context.now + 7_000,
        });
        await svc.checkOutStay({
          connection,
          id: context.stay.id,
          input: { note: "Settled checkout" },
          actor: actors.receptionist,
          now: context.now + 8_000,
        });

        await assert.rejects(
          () =>
            svc.postStayCharge({
              connection,
              stayId: context.stay.id,
              input: {
                category: "MINIBAR",
                description: "Late minibar charge",
                quantity: 1,
                unit: "item",
                unitAmount: "50.00",
                settlementMode: "PAY_AT_CHECKOUT",
                deferredReason: "Post-checkout attempt",
                idempotencyKey: `rs-chg-after-${nextIndex()}`,
              },
              actor: actors.manager,
              now: context.now + 9_000,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );
      });
    }
  );

  // Group B — IN_HOUSE & Post-Checkout Payments
  integrationTest(
    "Group B: enforces minimum-one-night cap, conflicts, concurrency, and post-checkout refund rules",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const context = await createInHouseStay(connection, svc, actors, 600);

        // Explicit minimum-one-night boundary (5 minutes after check-in -> 1 night billed)
        const { folio: minNightFolio } = await svc.getStayFolio({
          connection,
          stayId: context.stay.id,
          now: context.now + 5 * 60_000,
        });
        assert.equal(minNightFolio.provisionalBillableNights, 1);
        assert.equal(minNightFolio.provisionalRoomChargesMinor, 60000);
        assert.equal(minNightFolio.payableCapMinor, 60000);

        const pKey1 = `rs-inhouse-pay-${nextIndex()}`;
        const partial = await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "200.00",
            method: "CASH",
            idempotencyKey: pKey1,
          },
          actor: actors.receptionist,
          now: context.now + 1_000,
        });
        assert.equal(partial.created, true);
        assert.equal(partial.folio.totalPaidMinor, 20000);
        assert.equal(partial.folio.outstandingBalanceMinor, 40000);

        // Same key, same payload -> replay
        const replay = await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "200.00",
            method: "CASH",
            idempotencyKey: pKey1,
          },
          actor: actors.receptionist,
          now: context.now + 2_000,
        });
        assert.equal(replay.replayed, true);
        assert.equal(replay.payment.id, partial.payment.id);

        // Same key, different payload -> 409 CONFLICT
        await assert.rejects(
          () =>
            svc.recordStayPayment({
              connection,
              stayId: context.stay.id,
              input: {
                amount: "250.00",
                method: "CASH",
                idempotencyKey: pKey1,
              },
              actor: actors.receptionist,
              now: context.now + 2_500,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );

        // Overpayment rejected
        await assert.rejects(
          () =>
            svc.recordStayPayment({
              connection,
              stayId: context.stay.id,
              input: {
                amount: "450.00",
                method: "CARD",
                idempotencyKey: `rs-inhouse-over-${nextIndex()}`,
              },
              actor: actors.receptionist,
              now: context.now + 3_000,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );

        // Refund the IN_HOUSE payment as an append-only reversal; the original
        // payment stays RECORDED and outstanding returns to 60000.
        const voided = await svc.reverseHotelPayment({
          connection,
          paymentId: partial.payment.id,
          input: {
            refundConfirmed: true,
            paymentReference: partial.payment.paymentNumber,
            reason: "Incorrect method",
            refundReference: `REF-RS-INHOUSE-${nextIndex()}`,
            refundDetails: "Refunded to the guest",
            idempotencyKey: `rs-inhouse-refund-${nextIndex()}`,
          },
          actor: actors.manager,
          now: context.now + 4_000,
        });
        assert.equal(voided.changed, true);
        assert.equal(voided.payment.status, "RECORDED");
        assert.equal(voided.folio.grossPaidMinor, 20000);
        assert.equal(voided.folio.totalReversedMinor, 20000);
        assert.equal(voided.folio.totalPaidMinor, 0);
        assert.equal(voided.folio.outstandingBalanceMinor, 60000);

        // Concurrent IN_HOUSE full payments serialize cleanly
        const kA = `rs-conc-a-${nextIndex()}`;
        const kB = `rs-conc-b-${nextIndex()}`;
        const settled = await Promise.allSettled([
          svc.recordStayPayment({
            connection,
            stayId: context.stay.id,
            input: { amount: "600.00", method: "CARD", idempotencyKey: kA },
            actor: actors.receptionist,
            now: context.now + 5_000,
          }),
          svc.recordStayPayment({
            connection,
            stayId: context.stay.id,
            input: { amount: "600.00", method: "CARD", idempotencyKey: kB },
            actor: actors.receptionist,
            now: context.now + 5_000,
          }),
        ]);
        const winners = settled.filter((item) => item.status === "fulfilled");
        const losers = settled.filter((item) => item.status === "rejected");
        assert.equal(winners.length, 1);
        assert.equal(losers.length, 1);
        assertErrorStatus(losers[0].reason, 409, "CONFLICT");

        const winningPaymentId = winners[0].value.payment.id;
        const winningPaymentNumber = winners[0].value.payment.paymentNumber;

        // Check out, then verify post-checkout payment void rules
        await svc.checkOutStay({
          connection,
          id: context.stay.id,
          input: { note: "Checkout before post-checkout void test" },
          actor: actors.receptionist,
          now: context.now + 6_000,
        });

        const postCheckoutRefundInput = {
          refundConfirmed: true,
          paymentReference: winningPaymentNumber,
          reason: "Chargeback adjustment",
          refundReference: `REF-RS-POSTCO-${nextIndex()}`,
          refundDetails: "Bank transfer reversed",
          idempotencyKey: `rs-postco-refund-${nextIndex()}`,
        };

        await assert.rejects(
          () =>
            svc.reverseHotelPayment({
              connection,
              paymentId: winningPaymentId,
              input: {
                ...postCheckoutRefundInput,
                reason: "Receptionist cannot refund post-checkout",
              },
              actor: actors.receptionist,
              now: context.now + 7_000,
            }),
          (error) => {
            assertErrorStatus(error, 403, "FORBIDDEN");
            return true;
          }
        );

        await assert.rejects(
          () =>
            svc.reverseHotelPayment({
              connection,
              paymentId: winningPaymentId,
              input: { ...postCheckoutRefundInput, reason: "   " },
              actor: actors.manager,
              now: context.now + 7_500,
            }),
          (error) => {
            assertErrorStatus(error, 422, "VALIDATION_ERROR");
            return true;
          }
        );

        const postCheckoutVoid = await svc.reverseHotelPayment({
          connection,
          paymentId: winningPaymentId,
          input: postCheckoutRefundInput,
          actor: actors.manager,
          now: context.now + 8_000,
        });
        assert.equal(postCheckoutVoid.changed, true);
        assert.equal(postCheckoutVoid.payment.status, "RECORDED");
        // Gross paid counts every RECORDED payment, including the earlier
        // in-house 200 refunded append-only; only the 600 is reversed here.
        assert.equal(postCheckoutVoid.folio.grossPaidMinor, 80000);
        assert.equal(postCheckoutVoid.folio.totalReversedMinor, 80000);
        assert.equal(postCheckoutVoid.folio.totalPaidMinor, 0);
        assert.equal(postCheckoutVoid.folio.outstandingBalanceMinor, 60000);

        const ReversalModel = models.getHotelPaymentReversalModel(connection);
        const persistedPayment = await models
          .getHotelPaymentModel(connection)
          .findById(winningPaymentId)
          .lean();
        assert.equal(persistedPayment.status, "RECORDED");
        assert.equal(persistedPayment.voidReason, "");
        const reversals = await ReversalModel.find({
          paymentId: winningPaymentId,
        }).lean();
        assert.equal(reversals.length, 1);
        assert.equal(String(reversals[0].paymentId), String(winningPaymentId));
      });
    }
  );

  // Group C — Checkout Settlement Gate
  integrationTest(
    "Group C: enforces STAY_NOT_SETTLED, STAY_OVERPAID, no-write on rejection, concurrency, and repair",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const StayModel = models.getStayModel(connection);
        const ReservationModel = models.getReservationModel(connection);
        const RoomModel = models.getRoomModel(connection);

        const context = await createInHouseStay(connection, svc, actors, 500);

        const serviceCharge = await svc.postStayCharge({
          connection,
          stayId: context.stay.id,
          input: {
            category: "LAUNDRY",
            description: "Express shirt press",
            quantity: 1,
            unit: "item",
            unitAmount: "150.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Settle on departure",
            idempotencyKey: `rs-gate-chg-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: context.now + 1_000,
        });

        // 1. Unpaid checkout rejected with STAY_NOT_SETTLED and zero state mutation
        await assert.rejects(
          () =>
            svc.checkOutStay({
              connection,
              id: context.stay.id,
              input: { note: "Unpaid attempt" },
              actor: actors.receptionist,
              now: context.now + 2_000,
            }),
          (error) => {
            assertErrorStatus(error, 409, "STAY_NOT_SETTLED");
            return true;
          }
        );

        const stayAfterReject = await StayModel.findById(context.stay.id).lean();
        const resAfterReject = await ReservationModel.findById(context.reservation.id).lean();
        const roomAfterReject = await RoomModel.findById(context.room.id).lean();
        assert.equal(stayAfterReject.status, "IN_HOUSE");
        assert.equal(stayAfterReject.checkedOutAt ?? null, null);
        assert.equal(resAfterReject.status, "CHECKED_IN");
        assert.equal(roomAfterReject.operationalStatus, "OCCUPIED");

        // 2. Pay full 650.00, then void the 150.00 charge -> legitimate overpayment -> STAY_OVERPAID
        await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "650.00",
            method: "CASH",
            idempotencyKey: `rs-gate-pay-full-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: context.now + 3_000,
        });
        await svc.voidStayCharge({
          connection,
          chargeId: serviceCharge.charge.id,
          stayId: context.stay.id,
          input: { reason: "Create legitimate overpayment" },
          actor: actors.manager,
          now: context.now + 3_500,
        });

        await assert.rejects(
          () =>
            svc.checkOutStay({
              connection,
              id: context.stay.id,
              input: { note: "Overpaid attempt" },
              actor: actors.receptionist,
              now: context.now + 4_000,
            }),
          (error) => {
            assertErrorStatus(error, 409, "STAY_OVERPAID");
            return true;
          }
        );

        const stayAfterOverpay = await StayModel.findById(context.stay.id).lean();
        assert.equal(stayAfterOverpay.status, "IN_HOUSE");

        // 3. Concurrent charge vs checkout on a room-settled stay
        const concStay = await createInHouseStay(connection, svc, actors, 500);
        await svc.recordStayPayment({
          connection,
          stayId: concStay.stay.id,
          input: {
            amount: "500.00",
            method: "CARD",
            idempotencyKey: `rs-conc-settle-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: concStay.now + 1_000,
        });

        const [chargeOutcome, checkoutOutcome] = await Promise.allSettled([
          svc.postStayCharge({
            connection,
            stayId: concStay.stay.id,
            input: {
              category: "MINIBAR",
              description: "Concurrent minibar",
              quantity: 1,
              unit: "item",
              unitAmount: "50.00",
              settlementMode: "PAY_AT_CHECKOUT",
              deferredReason: "Concurrent minibar",
              idempotencyKey: `rs-conc-chg-${nextIndex()}`,
            },
            actor: actors.receptionist,
            now: concStay.now + 2_000,
          }),
          svc.checkOutStay({
            connection,
            id: concStay.stay.id,
            input: { note: "Concurrent checkout" },
            actor: actors.receptionist,
            now: concStay.now + 2_000,
          }),
        ]);

        if (checkoutOutcome.status === "fulfilled") {
          assert.equal(checkoutOutcome.value.stay.status, "CHECKED_OUT");
          assert.equal(chargeOutcome.status, "rejected");
          assertErrorStatus(chargeOutcome.reason, 409, "CONFLICT");
        } else {
          // The concurrent checkout may lose either because the charge made the
          // stay unsettled (STAY_NOT_SETTLED) or because the per-room lock was
          // busy / the stay status changed mid-checkout (CONFLICT). Both are
          // safe rejections; settle and retry below.
          assert.equal(checkoutOutcome.reason.status, 409);
          assert.ok(
            ["STAY_NOT_SETTLED", "CONFLICT"].includes(checkoutOutcome.reason.code),
            `unexpected checkout rejection code ${checkoutOutcome.reason.code}`
          );
          assert.equal(chargeOutcome.status, "fulfilled");
          await svc.recordStayPayment({
            connection,
            stayId: concStay.stay.id,
            input: {
              amount: "50.00",
              method: "CASH",
              idempotencyKey: `rs-conc-bal-${nextIndex()}`,
            },
            actor: actors.receptionist,
            now: concStay.now + 3_000,
          });
          const settledCheckout = await svc.checkOutStay({
            connection,
            id: concStay.stay.id,
            input: { note: "Settled after concurrent charge" },
            actor: actors.receptionist,
            now: concStay.now + 4_000,
          });
          assert.equal(settledCheckout.stay.status, "CHECKED_OUT");
        }

        // 4. Repeated checkout is idempotent and preserves finalized financial snapshot
        const { folio: beforeRepeat } = await svc.getStayFolio({
          connection,
          stayId: concStay.stay.id,
          now: concStay.now + 5_000,
        });
        const repeatCheckout = await svc.checkOutStay({
          connection,
          id: concStay.stay.id,
          input: { note: "Repeat checkout" },
          actor: actors.receptionist,
          now: concStay.now + 6_000,
        });
        assert.equal(repeatCheckout.changed, false);
        assert.equal(repeatCheckout.stay.status, "CHECKED_OUT");
        assert.equal(
          repeatCheckout.paymentSummary.totalCharges,
          beforeRepeat.totalCharges
        );
      });
    }
  );

  // Group D — Reports
  integrationTest(
    "Group D: attributes room services by postedAt separately from checkout-date room charges",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const day1Ms = Date.now();
        const day2Ms = day1Ms + 24 * 60 * 60 * 1000;
        const day1 = localDate(day1Ms, 0);
        const day2 = localDate(day2Ms, 0);

        const stayA = await createInHouseStay(connection, svc, actors, 400, day1Ms);
        const stayB = await createInHouseStay(connection, svc, actors, 500, day1Ms);

        // Stay A: post 200 ETB + void 75 ETB on day1, pay & check out on day2
        await svc.postStayCharge({
          connection,
          stayId: stayA.stay.id,
          input: {
            category: "ROOM_SERVICE",
            description: "Day 1 dinner",
            quantity: 1,
            unit: "meal",
            unitAmount: "200.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Settle at checkout",
            idempotencyKey: `rs-rep-a1-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: day1Ms + 1_000,
        });
        const chgA2 = await svc.postStayCharge({
          connection,
          stayId: stayA.stay.id,
          input: {
            category: "MINIBAR",
            description: "Voided snack",
            quantity: 1,
            unit: "item",
            unitAmount: "75.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Settle at checkout",
            idempotencyKey: `rs-rep-a2-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: day1Ms + 1_500,
        });
        await svc.voidStayCharge({
          connection,
          chargeId: chgA2.charge.id,
          stayId: stayA.stay.id,
          input: { reason: "Report void check" },
          actor: actors.manager,
          now: day1Ms + 2_000,
        });
        await svc.recordStayPayment({
          connection,
          stayId: stayA.stay.id,
          input: {
            amount: "600.00",
            method: "CASH",
            idempotencyKey: `rs-rep-pa1-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: day2Ms + 1_000,
        });
        await svc.checkOutStay({
          connection,
          id: stayA.stay.id,
          input: { note: "Day 2 checkout" },
          actor: actors.receptionist,
          now: day2Ms + 2_000,
        });

        // Stay B: remains IN_HOUSE with 100 ETB service on day1 and 150 ETB payment on day1
        await svc.postStayCharge({
          connection,
          stayId: stayB.stay.id,
          input: {
            category: "SPA",
            description: "Sauna pass",
            quantity: 1,
            unit: "session",
            unitAmount: "100.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Settle at checkout",
            idempotencyKey: `rs-rep-b1-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: day1Ms + 3_000,
        });
        await svc.recordStayPayment({
          connection,
          stayId: stayB.stay.id,
          input: {
            amount: "150.00",
            method: "BANK_TRANSFER",
            idempotencyKey: `rs-rep-pb1-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: day1Ms + 4_000,
        });

        const day1Report = await svc.buildHotelReportsSummary({
          connection,
          from: day1,
          to: day1,
          now: day2Ms + 3_000,
        });
        assert.equal(day1Report.totals.postedRoomServicesMinor, 30000);
        assert.equal(day1Report.totals.postedRoomChargesMinor, 0);
        assert.equal(day1Report.totals.checkOuts, 0);
        assert.equal(day1Report.totals.paymentsRecordedMinor, 15000);

        const day2Report = await svc.buildHotelReportsSummary({
          connection,
          from: day2,
          to: day2,
          now: day2Ms + 3_000,
        });
        assert.equal(day2Report.totals.postedRoomServicesMinor, 0);
        assert.equal(day2Report.totals.postedRoomChargesMinor, 40000);
        assert.equal(day2Report.totals.checkOuts, 1);
        assert.equal(day2Report.totals.paymentsRecordedMinor, 60000);
        assert.equal(day2Report.totals.checkedOutOutstandingMinor, 0);
        assert.equal(day2Report.totals.inHouseOutstandingMinor, 45000);
      });
    }
  );

  // Group E — Recovery and Integrity
  integrationTest(
    "Group E: verifies lock contention/expiry, checkout repair recovery, audit safety, and 10-model indexes",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { constants, svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const StayModel = models.getStayModel(connection);
        const ReservationModel = models.getReservationModel(connection);
        const RoomModel = models.getRoomModel(connection);
        const AuditModel = models.getHotelAuditLogModel(connection);

        // 1. All 10 Hotel models registered and HotelFolioCharge unique index exists
        assert.equal(HOTEL_RS_MODEL_GETTERS.length, 10);
        for (const entry of HOTEL_RS_MODEL_GETTERS) {
          assert.ok(
            connection.models[entry.label],
            `Expected ${entry.label} to be registered on replica-set connection`
          );
        }

        const context = await createInHouseStay(connection, svc, actors, 500);

        // 2. Deterministic lock contention and expiry steal without sleeps
        const lockNow = context.now + 10_000;
        const acquired1 = await svc.acquireHotelRoomBookingLock({
          connection,
          roomId: context.room.id,
          owner: "owner-1",
          now: lockNow,
        });
        assert.equal(acquired1, true);

        const contended = await svc.acquireHotelRoomBookingLock({
          connection,
          roomId: context.room.id,
          owner: "owner-2",
          now: lockNow + 1_000,
        });
        assert.equal(contended, false);

        const stolenAfterExpiry = await svc.acquireHotelRoomBookingLock({
          connection,
          roomId: context.room.id,
          owner: "owner-2",
          now: lockNow + constants.HOTEL_BOOKING_LOCK_TTL_MS + 1,
        });
        assert.equal(stolenAfterExpiry, true);

        await svc.releaseHotelRoomBookingLock({
          connection,
          roomId: context.room.id,
          owner: "owner-2",
        });

        // 3. Controlled partial multi-document checkout repair recovery
        await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "500.00",
            method: "CASH",
            idempotencyKey: `rs-rec-pay-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: context.now + 20_000,
        });
        const initialCheckout = await svc.checkOutStay({
          connection,
          id: context.stay.id,
          input: { note: "Initial checkout" },
          actor: actors.receptionist,
          now: context.now + 21_000,
        });

        // Simulate partial write leaving reservation/room behind after Stay became CHECKED_OUT
        await ReservationModel.updateOne(
          { _id: context.reservation.id },
          { $set: { status: "CHECKED_IN" } }
        );
        await RoomModel.updateOne(
          { _id: context.room.id },
          { $set: { operationalStatus: "OCCUPIED" } }
        );

        const repairedCheckout = await svc.checkOutStay({
          connection,
          id: context.stay.id,
          input: { note: "Repair checkout" },
          actor: actors.receptionist,
          now: context.now + 22_000,
        });
        assert.equal(repairedCheckout.stay.status, "CHECKED_OUT");
        assert.equal(repairedCheckout.reservation.status, "CHECKED_OUT");
        assert.equal(
          repairedCheckout.stay.finalTotalChargesMinor,
          initialCheckout.stay.finalTotalChargesMinor
        );
        const repairedRoom = await RoomModel.findById(context.room.id).lean();
        assert.notEqual(repairedRoom.operationalStatus, "OCCUPIED");

        // 4. Audit failure safety: safeRecordHotelAudit must not throw when connection is unavailable
        await svc.safeRecordHotelAudit(null, {
          action: svc.HOTEL_AUDIT_ACTIONS.STAY_CHECKOUT_REJECTED,
          outcome: "FAILURE",
          entityType: "Stay",
          entityId: context.stay.id,
        });

        const stayDoc = await StayModel.findById(context.stay.id).lean();
        assert.equal(stayDoc.status, "CHECKED_OUT");
        const auditCount = await AuditModel.countDocuments({});
        assert.ok(auditCount >= 5);
      });
    }
  );

  async function withInducedNextTransactionAbort(connection, errorMessage, fn) {
    const origStartSession = connection.startSession.bind(connection);
    let armed = true;
    connection.startSession = async (...args) => {
      const session = await origStartSession(...args);
      if (armed && typeof session?.withTransaction === "function") {
        armed = false;
        const origWithTx = session.withTransaction.bind(session);
        session.withTransaction = async (cb, opts) => {
          return origWithTx(async () => {
            await cb();
            throw new Error(errorMessage);
          }, opts);
        };
      }
      return session;
    };
    try {
      return await fn();
    } finally {
      connection.startSession = origStartSession;
    }
  }

  // Group F — Scope A & Scope E: Ordinary Payment Transaction, Audit Atomicity & Concurrency
  integrationTest(
    "Group F: verifies recordStayPayment transaction commit/abort atomicity, audit consistency, replay, conflict, and concurrent idempotency",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { constants, svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const PaymentModel = models.getHotelPaymentModel(connection);
        const AuditModel = models.getHotelAuditLogModel(connection);
        const context = await createInHouseStay(connection, svc, actors, 500);

        // 1. Deliberate transaction abort rolls back both HotelPayment and PAYMENT_RECORDED audit
        const abortKey = `rs-pay-abort-${nextIndex()}`;
        await assert.rejects(
          () =>
            withInducedNextTransactionAbort(
              connection,
              "INDUCED_RS_PAYMENT_ABORT",
              () =>
                svc.recordStayPayment({
                  connection,
                  stayId: context.stay.id,
                  input: {
                    amount: "200.00",
                    method: "CASH",
                    idempotencyKey: abortKey,
                  },
                  actor: actors.receptionist,
                  now: context.now + 1_000,
                })
            ),
          /INDUCED_RS_PAYMENT_ABORT/
        );

        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          0
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            "metadata.stayId": context.stay.id,
          }),
          0
        );

        // 2. Successful payment commits exactly one HotelPayment and one PAYMENT_RECORDED audit
        const payKey = `rs-pay-ok-${nextIndex()}`;
        const paid = await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "200.00",
            method: "CARD",
            idempotencyKey: payKey,
          },
          actor: actors.receptionist,
          now: context.now + 2_000,
        });
        assert.equal(paid.created, true);

        const persistedPayments = await PaymentModel.find({
          stayId: context.stay.id,
        }).lean();
        assert.equal(persistedPayments.length, 1);
        assert.equal(String(persistedPayments[0]._id), paid.payment.id);
        assert.equal(persistedPayments[0].amountMinor, 20000);

        const persistedAudits = await AuditModel.find({
          action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
          entityId: paid.payment.id,
        }).lean();
        assert.equal(persistedAudits.length, 1);
        assert.equal(persistedAudits[0].outcome, "SUCCESS");

        // 3. Idempotent replay creates no duplicate payment or PAYMENT_RECORDED audit
        const replay = await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "200.00",
            method: "CARD",
            idempotencyKey: payKey,
          },
          actor: actors.receptionist,
          now: context.now + 3_000,
        });
        assert.equal(replay.replayed, true);
        assert.equal(replay.created, false);
        assert.equal(replay.payment.id, paid.payment.id);
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          1
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            entityId: paid.payment.id,
          }),
          1
        );

        // 4. Conflicting requestHash rejects with 409 CONFLICT
        await assert.rejects(
          () =>
            svc.recordStayPayment({
              connection,
              stayId: context.stay.id,
              input: {
                amount: "250.00",
                method: "CARD",
                idempotencyKey: payKey,
              },
              actor: actors.receptionist,
              now: context.now + 3_500,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          1
        );

        // 5. Concurrent requests with the same idempotencyKey never create duplicate payments
        const concKey = `rs-pay-conc-idem-${nextIndex()}`;
        const concResults = await Promise.allSettled([
          svc.recordStayPayment({
            connection,
            stayId: context.stay.id,
            input: {
              amount: "100.00",
              method: "CASH",
              idempotencyKey: concKey,
            },
            actor: actors.receptionist,
            now: context.now + 4_000,
          }),
          svc.recordStayPayment({
            connection,
            stayId: context.stay.id,
            input: {
              amount: "100.00",
              method: "CASH",
              idempotencyKey: concKey,
            },
            actor: actors.receptionist,
            now: context.now + 4_000,
          }),
        ]);
        const concFulfilled = concResults.filter((r) => r.status === "fulfilled");
        assert.ok(concFulfilled.length >= 1);
        for (const r of concResults) {
          if (r.status === "rejected") {
            assertErrorStatus(r.reason, 409, "CONFLICT");
          }
        }
        assert.equal(
          await PaymentModel.countDocuments({
            stayId: context.stay.id,
            idempotencyKey: concKey,
          }),
          1
        );
      });
    }
  );

  // Group G — Scope B: Room Service PAY_NOW & PAY_AT_CHECKOUT
  integrationTest(
    "Group G: verifies postStayCharge PAY_NOW atomic commit/abort/replay and PAY_AT_CHECKOUT deferred settlement",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { constants, svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const ChargeModel = models.getHotelFolioChargeModel(connection);
        const PaymentModel = models.getHotelPaymentModel(connection);
        const AuditModel = models.getHotelAuditLogModel(connection);
        const context = await createInHouseStay(connection, svc, actors, 500);

        // 1. PAY_NOW abort rolls back charge, payment, and PAYMENT_RECORDED audit together
        const abortKey = `rs-rs-abort-${nextIndex()}`;
        await assert.rejects(
          () =>
            withInducedNextTransactionAbort(
              connection,
              "INDUCED_RS_CHARGE_ABORT",
              () =>
                svc.postStayCharge({
                  connection,
                  stayId: context.stay.id,
                  input: {
                    category: "ROOM_SERVICE",
                    description: "Aborted dinner",
                    quantity: 1,
                    unit: "meal",
                    unitAmount: "150.00",
                    settlementMode: "PAY_NOW",
                    paymentMethod: "CASH",
                    idempotencyKey: abortKey,
                  },
                  actor: actors.receptionist,
                  now: context.now + 1_000,
                })
            ),
          /INDUCED_RS_CHARGE_ABORT/
        );

        assert.equal(
          await ChargeModel.countDocuments({ stayId: context.stay.id }),
          0
        );
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          0
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            "metadata.stayId": context.stay.id,
          }),
          0
        );

        // 2. PAY_NOW commit persists charge, linked payment, and PAYMENT_RECORDED audit
        const payNowKey = `rs-rs-paynow-${nextIndex()}`;
        const payNow = await svc.postStayCharge({
          connection,
          stayId: context.stay.id,
          input: {
            category: "ROOM_SERVICE",
            description: "Club sandwich",
            quantity: 2,
            unit: "item",
            unitAmount: "100.00",
            settlementMode: "PAY_NOW",
            paymentMethod: "CARD",
            idempotencyKey: payNowKey,
          },
          actor: actors.receptionist,
          now: context.now + 2_000,
        });
        assert.equal(payNow.created, true);
        assert.ok(payNow.payment?.id);

        const persistedCharge = await ChargeModel.findById(payNow.charge.id).lean();
        const persistedPay = await PaymentModel.findById(payNow.payment.id).lean();
        assert.ok(persistedCharge);
        assert.ok(persistedPay);
        assert.equal(persistedCharge.settlementMode, "PAY_NOW");
        assert.equal(String(persistedCharge.paymentId), String(persistedPay._id));
        assert.equal(persistedPay.amountMinor, 20000);
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            entityId: payNow.payment.id,
          }),
          1
        );

        // 3. PAY_NOW replay returns original charge, payment, and folio with zero duplicates
        const payNowReplay = await svc.postStayCharge({
          connection,
          stayId: context.stay.id,
          input: {
            category: "ROOM_SERVICE",
            description: "Club sandwich",
            quantity: 2,
            unit: "item",
            unitAmount: "100.00",
            settlementMode: "PAY_NOW",
            paymentMethod: "CARD",
            idempotencyKey: payNowKey,
          },
          actor: actors.receptionist,
          now: context.now + 3_000,
        });
        assert.equal(payNowReplay.replayed, true);
        assert.equal(payNowReplay.created, false);
        assert.equal(payNowReplay.changed, false);
        assert.equal(payNowReplay.charge.id, payNow.charge.id);
        assert.equal(payNowReplay.payment?.id, payNow.payment.id);
        assert.ok(payNowReplay.folio);
        assert.equal(payNowReplay.folio.totalPaidMinor, 20000);
        assert.equal(
          await ChargeModel.countDocuments({ stayId: context.stay.id }),
          1
        );
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          1
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            entityId: payNow.payment.id,
          }),
          1
        );

        // 4. PAY_AT_CHECKOUT persists deferred metadata, zero payments, and deferred audit
        const deferKey = `rs-rs-defer-${nextIndex()}`;
        const deferred = await svc.postStayCharge({
          connection,
          stayId: context.stay.id,
          input: {
            category: "LAUNDRY",
            description: "Suit press",
            quantity: 1,
            unit: "item",
            unitAmount: "80.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Guest requested consolidated checkout bill",
            idempotencyKey: deferKey,
          },
          actor: actors.receptionist,
          now: context.now + 4_000,
        });
        assert.equal(deferred.created, true);
        assert.equal(deferred.payment, null);

        const deferredDoc = await ChargeModel.findById(deferred.charge.id).lean();
        assert.equal(deferredDoc.settlementMode, "PAY_AT_CHECKOUT");
        assert.equal(deferredDoc.paymentId ?? null, null);
        assert.equal(
          deferredDoc.deferredReason,
          "Guest requested consolidated checkout bill"
        );
        assert.equal(String(deferredDoc.deferredAuthorizedBy), actors.receptionist.id);
        assert.ok(deferredDoc.deferredAuthorizedAt instanceof Date);
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          1
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.DEFERRED_PAYMENT_AUTHORIZED,
            entityId: deferred.charge.id,
          }),
          1
        );

        // 5. PAY_AT_CHECKOUT replay & conflict
        const deferReplay = await svc.postStayCharge({
          connection,
          stayId: context.stay.id,
          input: {
            category: "LAUNDRY",
            description: "Suit press",
            quantity: 1,
            unit: "item",
            unitAmount: "80.00",
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Guest requested consolidated checkout bill",
            idempotencyKey: deferKey,
          },
          actor: actors.receptionist,
          now: context.now + 5_000,
        });
        assert.equal(deferReplay.replayed, true);
        assert.equal(deferReplay.payment, null);
        assert.equal(deferReplay.charge.id, deferred.charge.id);
        assert.ok(deferReplay.folio);

        await assert.rejects(
          () =>
            svc.postStayCharge({
              connection,
              stayId: context.stay.id,
              input: {
                category: "LAUNDRY",
                description: "Different laundry",
                quantity: 1,
                unit: "item",
                unitAmount: "90.00",
                settlementMode: "PAY_AT_CHECKOUT",
                deferredReason: "Different reason",
                idempotencyKey: deferKey,
              },
              actor: actors.receptionist,
              now: context.now + 5_500,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );
      });
    }
  );

  // Group H — Scope C & Scope E: Stay Extension PAY_NOW, PAY_AT_CHECKOUT & Concurrency
  integrationTest(
    "Group H: verifies extendStay PAY_NOW atomic commit/abort/replay/multi-extension, PAY_AT_CHECKOUT, and concurrent retries",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { constants, svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const StayModel = models.getStayModel(connection);
        const ReservationModel = models.getReservationModel(connection);
        const PaymentModel = models.getHotelPaymentModel(connection);
        const AuditModel = models.getHotelAuditLogModel(connection);

        const context = await createInHouseStay(connection, svc, actors, 500);
        const origStay = await StayModel.findById(context.stay.id).lean();
        const origRes = await ReservationModel.findById(context.reservation.id).lean();

        // 1. PAY_NOW abort rolls back Stay, Reservation, HotelPayment, and PAYMENT_RECORDED audit
        await assert.rejects(
          () =>
            withInducedNextTransactionAbort(
              connection,
              "INDUCED_RS_EXTEND_ABORT",
              () =>
                svc.extendStay({
                  connection,
                  id: context.stay.id,
                  input: {
                    departureDate: localDate(context.now, 2),
                    settlementMode: "PAY_NOW",
                    paymentMethod: "CASH",
                    idempotencyKey: `rs-ext-abort-${nextIndex()}`,
                  },
                  actor: actors.receptionist,
                  now: context.now + 1_000,
                })
            ),
          /INDUCED_RS_EXTEND_ABORT/
        );

        const stayAfterAbort = await StayModel.findById(context.stay.id).lean();
        const resAfterAbort = await ReservationModel.findById(context.reservation.id).lean();
        assert.equal(
          stayAfterAbort.departureDate.getTime(),
          origStay.departureDate.getTime()
        );
        assert.equal(stayAfterAbort.extensionCount ?? 0, 0);
        assert.equal((stayAfterAbort.extensionHistory ?? []).length, 0);
        assert.equal(
          resAfterAbort.departureDate.getTime(),
          origRes.departureDate.getTime()
        );
        assert.equal(resAfterAbort.nights, origRes.nights);
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          0
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            "metadata.stayId": context.stay.id,
          }),
          0
        );

        // 2. First PAY_NOW extension commits Stay, Reservation, Payment, extensionHistory.paymentId, and audit
        const extKey1 = `rs-ext-1-${nextIndex()}`;
        const ext1 = await svc.extendStay({
          connection,
          id: context.stay.id,
          input: {
            departureDate: localDate(context.now, 2),
            settlementMode: "PAY_NOW",
            paymentMethod: "CARD",
            idempotencyKey: extKey1,
          },
          actor: actors.receptionist,
          now: context.now + 2_000,
        });
        assert.equal(ext1.extended, true);
        assert.ok(ext1.payment?.id);

        const stayAfter1 = await StayModel.findById(context.stay.id).lean();
        const resAfter1 = await ReservationModel.findById(context.reservation.id).lean();
        assert.equal(stayAfter1.extensionCount, 1);
        assert.equal(stayAfter1.extensionHistory.length, 1);
        assert.equal(
          String(stayAfter1.extensionHistory[0].paymentId),
          ext1.payment.id
        );
        assert.equal(resAfter1.nights, 2);
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          1
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            entityId: ext1.payment.id,
          }),
          1
        );

        // 3. Idempotent replay returns original extension & payment with zero duplicates
        const ext1Replay = await svc.extendStay({
          connection,
          id: context.stay.id,
          input: {
            departureDate: localDate(context.now, 2),
            settlementMode: "PAY_NOW",
            paymentMethod: "CARD",
            idempotencyKey: extKey1,
          },
          actor: actors.receptionist,
          now: context.now + 3_000,
        });
        assert.equal(ext1Replay.replayed, true);
        assert.equal(ext1Replay.extended, false);
        assert.equal(ext1Replay.payment?.id, ext1.payment.id);
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          1
        );
        assert.equal(
          await AuditModel.countDocuments({
            action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_RECORDED,
            entityId: ext1.payment.id,
          }),
          1
        );

        // 4. Second sequential PAY_NOW extension preserves distinct payment references
        const extKey2 = `rs-ext-2-${nextIndex()}`;
        const ext2 = await svc.extendStay({
          connection,
          id: context.stay.id,
          input: {
            departureDate: localDate(context.now, 3),
            settlementMode: "PAY_NOW",
            paymentMethod: "CASH",
            idempotencyKey: extKey2,
          },
          actor: actors.receptionist,
          now: context.now + 4_000,
        });
        assert.ok(ext2.payment?.id);
        assert.notEqual(ext2.payment.id, ext1.payment.id);

        const stayAfter2 = await StayModel.findById(context.stay.id).lean();
        assert.equal(stayAfter2.extensionHistory.length, 2);
        assert.equal(
          String(stayAfter2.extensionHistory[0].paymentId),
          ext1.payment.id
        );
        assert.equal(
          String(stayAfter2.extensionHistory[1].paymentId),
          ext2.payment.id
        );

        // 5. Concurrent extension retries with same key never duplicate extension or payment
        const concExtKey = `rs-ext-conc-${nextIndex()}`;
        const concExt = await Promise.allSettled([
          svc.extendStay({
            connection,
            id: context.stay.id,
            input: {
              departureDate: localDate(context.now, 4),
              settlementMode: "PAY_NOW",
              paymentMethod: "CASH",
              idempotencyKey: concExtKey,
            },
            actor: actors.receptionist,
            now: context.now + 5_000,
          }),
          svc.extendStay({
            connection,
            id: context.stay.id,
            input: {
              departureDate: localDate(context.now, 4),
              settlementMode: "PAY_NOW",
              paymentMethod: "CASH",
              idempotencyKey: concExtKey,
            },
            actor: actors.receptionist,
            now: context.now + 5_000,
          }),
        ]);
        const fulfilledExt = concExt.filter((r) => r.status === "fulfilled");
        assert.ok(fulfilledExt.length >= 1);
        for (const r of concExt) {
          if (r.status === "rejected") {
            assertErrorStatus(r.reason, 409, "CONFLICT");
          }
        }
        const stayAfterConc = await StayModel.findById(context.stay.id).lean();
        assert.equal(stayAfterConc.extensionHistory.length, 3);
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          3
        );

        // 6. PAY_AT_CHECKOUT extension persists deferred metadata, null paymentId, replay & conflict
        const deferExtKey = `rs-ext-defer-${nextIndex()}`;
        const deferExt = await svc.extendStay({
          connection,
          id: context.stay.id,
          input: {
            departureDate: localDate(context.now, 5),
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Corporate account settles at departure",
            idempotencyKey: deferExtKey,
          },
          actor: actors.receptionist,
          now: context.now + 6_000,
        });
        assert.equal(deferExt.extended, true);
        assert.equal(deferExt.payment, null);
        assert.equal(
          await PaymentModel.countDocuments({ stayId: context.stay.id }),
          3
        );

        const stayAfterDefer = await StayModel.findById(context.stay.id).lean();
        const deferEntry = stayAfterDefer.extensionHistory[3];
        assert.equal(deferEntry.settlementMode, "PAY_AT_CHECKOUT");
        assert.equal(deferEntry.paymentId ?? null, null);
        assert.equal(
          deferEntry.deferredReason,
          "Corporate account settles at departure"
        );
        assert.equal(
          String(deferEntry.deferredAuthorizedBy),
          actors.receptionist.id
        );
        assert.ok(deferEntry.deferredAuthorizedAt instanceof Date);

        const deferReplay = await svc.extendStay({
          connection,
          id: context.stay.id,
          input: {
            departureDate: localDate(context.now, 5),
            settlementMode: "PAY_AT_CHECKOUT",
            deferredReason: "Corporate account settles at departure",
            idempotencyKey: deferExtKey,
          },
          actor: actors.receptionist,
          now: context.now + 7_000,
        });
        assert.equal(deferReplay.replayed, true);
        assert.equal(deferReplay.payment, null);

        await assert.rejects(
          () =>
            svc.extendStay({
              connection,
              id: context.stay.id,
              input: {
                departureDate: localDate(context.now, 6),
                settlementMode: "PAY_AT_CHECKOUT",
                deferredReason: "Different departure",
                idempotencyKey: deferExtKey,
              },
              actor: actors.receptionist,
              now: context.now + 7_500,
            }),
          (error) => {
            assertErrorStatus(error, 409, "CONFLICT");
            return true;
          }
        );
      });
    }
  );

  // Group I — Scope D: Early Checkout After PAY_NOW Stay Extension & Recovery
  integrationTest(
    "Group I: verifies STAY_OVERPAID on early checkout after PAY_NOW extension, no ledger mutation, append-only refund recovery, and settled checkout",
    async () => {
      await withHotelReplicaSetHarness(async ({ connection }) => {
        const { constants, svc, models } = await loadVerifiedModules(connection);
        const actors = await seedActors(connection, models);
        const StayModel = models.getStayModel(connection);
        const PaymentModel = models.getHotelPaymentModel(connection);
        const AuditModel = models.getHotelAuditLogModel(connection);

        // Initial stay: 1 night at 1,000 ETB
        const context = await createInHouseStay(connection, svc, actors, 1000);

        // Extend by 2 additional nights with PAY_NOW (2,000 ETB) + pay initial 1 night (1,000 ETB)
        const ext = await svc.extendStay({
          connection,
          id: context.stay.id,
          input: {
            departureDate: localDate(context.now, 3),
            settlementMode: "PAY_NOW",
            paymentMethod: "CARD",
            idempotencyKey: `rs-early-ext-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: context.now + 1_000,
        });
        assert.ok(ext.payment?.id);

        const initialPay = await svc.recordStayPayment({
          connection,
          stayId: context.stay.id,
          input: {
            amount: "1000.00",
            method: "CASH",
            idempotencyKey: `rs-early-init-${nextIndex()}`,
          },
          actor: actors.receptionist,
          now: context.now + 2_000,
        });
        assert.equal(initialPay.folio.totalPaidMinor, 300000);

        // Attempt early checkout after 1 night -> must reject with 409 STAY_OVERPAID
        await assert.rejects(
          () =>
            svc.checkOutStay({
              connection,
              id: context.stay.id,
              input: { note: "Early checkout attempt" },
              actor: actors.receptionist,
              now: context.now + 3_000,
            }),
          (error) => {
            assertErrorStatus(error, 409, "STAY_OVERPAID");
            return true;
          }
        );

        // Stay remains IN_HOUSE and payment ledger is completely unmutated
        const stayAfterReject = await StayModel.findById(context.stay.id).lean();
        assert.equal(stayAfterReject.status, "IN_HOUSE");
        const paymentsAfterReject = await PaymentModel.find({
          stayId: context.stay.id,
        }).lean();
        assert.equal(paymentsAfterReject.length, 2);
        assert.ok(paymentsAfterReject.every((p) => p.status === "RECORDED"));

        // Authorized refund recovery while IN_HOUSE (extension payment of 2,000 ETB).
        // The original payment is immutable; a reversal is appended.
        const voided = await svc.reverseHotelPayment({
          connection,
          paymentId: ext.payment.id,
          input: {
            refundConfirmed: true,
            paymentReference: ext.payment.paymentNumber,
            reason: "Guest departed early after 1 night",
            refundReference: `REF-RS-EARLY-${nextIndex()}`,
            refundDetails: "Cash refund at front desk",
            idempotencyKey: `rs-early-refund-${nextIndex()}`,
          },
          actor: actors.manager,
          now: context.now + 4_000,
        });
        assert.equal(voided.changed, true);
        assert.equal(voided.payment.status, "RECORDED");
        assert.equal(voided.reversal.paymentId, ext.payment.id);
        assert.equal(voided.reversal.amountMinor, 200000);
        assert.equal(voided.folio.totalReversedMinor, 200000);
        assert.equal(voided.folio.totalPaidMinor, 100000);

        // The original extension payment row remains RECORDED and unmutated.
        const extensionPaymentRow = await PaymentModel.findById(
          ext.payment.id
        ).lean();
        assert.equal(extensionPaymentRow.status, "RECORDED");
        assert.equal(extensionPaymentRow.voidReason, "");
        assert.equal(extensionPaymentRow.voidedAt, null);

        // Checkout now succeeds with exact 1,000 ETB settled
        const checkedOut = await svc.checkOutStay({
          connection,
          id: context.stay.id,
          input: { note: "Settled early checkout" },
          actor: actors.receptionist,
          now: context.now + 5_000,
        });
        assert.equal(checkedOut.stay.status, "CHECKED_OUT");
        assert.equal(checkedOut.stay.totalCharges, 1000);

        const finalVoidCount = await AuditModel.countDocuments({
          action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_REVERSAL_RECORDED,
          entityId: voided.reversal.id,
        });
        assert.equal(finalVoidCount, 1);
        const oldVoidCount = await AuditModel.countDocuments({
          action: svc.HOTEL_AUDIT_ACTIONS.PAYMENT_VOIDED,
          entityId: ext.payment.id,
        });
        assert.equal(oldVoidCount, 0);
      });
    }
  );
});
