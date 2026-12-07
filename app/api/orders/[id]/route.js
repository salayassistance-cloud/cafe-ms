import { connectToDatabase } from "@/lib/mongodb";
import mongoose from "mongoose";
import { getOrderModel } from "@/lib/models/Order";
import {
  updateOrderStatus,
  updatePayment,
  serveOrder,
  payOrder,
  submitPaymentForVerification,
  confirmPayment,
  rejectPayment,
  cancelOrder,
  cancelOrderByWaiter,
  cancelOrderItem,
  editOrderItems,
  archiveOrder,
  toKdsShape,
} from "@/lib/orderService";
import { publish } from "@/lib/eventHub";
import { buildOrderChangedEventMeta } from "@/lib/orderLifecycleSync";
import { withApi } from "@/lib/withApi";
import { ok, fail, isDbError } from "@/lib/apiResponse";
import { cookies } from "next/headers";
import { requireAuth } from "@/lib/security";
import { can, canTransition } from "@/lib/policy";
import { validateOrderStatusUpdate, sanitizeString } from "@/lib/validate";
import { checkRateLimit, RATE_LIMITS, retryAfterSeconds } from "@/lib/rateLimit";

export const dynamic = "force-dynamic";

function buildQuery(id) {
  return mongoose.isValidObjectId(id)
    ? { $or: [{ orderNumber: id }, { _id: id }] }
    : { orderNumber: id };
}

// Map service-layer failures to clean HTTP responses. Unknown errors are
// logged server-side and returned as a generic 500 (internal details never
// leak to the client) — the KDS/Waiter client always receives JSON, never a
// crash or an HTML error page.
function mapServiceError(err) {
  if (isDbError(err)) {
    return fail("Database connection error. Please retry shortly.", 503);
  }
  const msg = err && err.message ? String(err.message) : "";
  // Inventory reservation failures carry an explicit HTTP status/code
  // (409 approval required, 503 check unavailable, etc.).
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599) {
    return fail(msg, err.status, err.code);
  }
  if (/not found/i.test(msg)) return fail(msg, 404);
  // Idempotent repeat cancellation is not a server failure — report conflict, never generic 500.
  if (/already cancelled/i.test(msg)) return fail(msg, 409);
  if (/forbidden/i.test(msg)) return fail(msg, 403);
  if (/cannot|invalid|only|must|terminal|required/i.test(msg)) return fail(msg, 400);
  console.error("[api] orders/[id] unhandled error:", err);
  return fail("Internal Server Error", 500);
}

// Soft-delete aliases: an ARCHIVE/DELETE action (or an ARCHIVED status) never
// destroys the database record — it flips the ticket to ARCHIVED so it drops
// out of the ACTIVE query while sales history stays intact for reporting.
const ARCHIVE_ALIASES = ["ARCHIVE", "DELETE", "ARCHIVED"];

// GET /api/orders/[id] — fetch a single order (sanitized).
// Validates route param to prevent injection; uses lean + select for performance.
// Requires authentication (any staff can read their own or assigned order).
async function getHandler(request, { params }) {
  const auth = await requireAuth(request);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!can(auth.payload.role, "orders:read")) return fail("Forbidden", 403);
  const { id } = await params;
  const sanitizedId = sanitizeString(id, { maxLen: 50 });
  if (!sanitizedId) return fail("Invalid order identifier", 400);
  if (sanitizedId.length > 50) return fail("Invalid order identifier", 400);
  try {
    const conn = await connectToDatabase();
    const Order = getOrderModel(conn);
    const order = await Order.findOne(buildQuery(sanitizedId))
      .select("orderNumber tableNumber waiterName waiterId waiterNumber waiterInfo kitchenStaffId baristaStaffId hotDrinkStaffId items status kitchenStatus baristaStatus hotDrinkStatus totalAmount paymentMethod paymentAccountId paymentAccountSnapshot paymentSubmittedAt paymentSubmittedBy paymentVerifiedAt paymentVerifiedBy paymentRejectedAt paymentRejectedBy paymentRejectionReason createdAt updatedAt preparingAt readyAt servedAt paidAt completedAt kitchenPreparingAt kitchenReadyAt baristaPreparingAt baristaReadyAt hotDrinkPreparingAt hotDrinkReadyAt isExternal")
      .lean();
    if (!order) return fail("Order not found", 404);
    if (auth.payload.role === "WAITER" && String(order.waiterId || "") !== String(auth.payload.staffId || "")) {
      return fail("Forbidden: not your order", 403);
    }
    return ok({ order: toKdsShape(order, { role: auth.payload.role }) }, 200);
  } catch (err) {
    return mapServiceError(err);
  }
}

// PATCH /api/orders/[id]
// Advance the order lifecycle. Validates authentication, role, and business
// transition server-side (policy.canTransition). Browser is untrusted — client
// cannot force arbitrary status. ARCHIVE is KDS soft-delete (keeps history).
//
// Body examples:
//   { "status": "PREPARING" | "READY" | "SERVED" | "PAID" | "ARCHIVED" | "CANCELLED" }
//   { "action": "ARCHIVE" | "DELETE" | "ARCHIVED" | "CANCELLED" }
//   { "paymentMethod": "CASH" }
async function patchHandler(request, { params }) {
  const auth = await requireAuth(request);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  const rl = checkRateLimit(request, { key: "orders_patch", limit: 60, windowMs: 60_000 });
  if (!rl.ok) {
    const res = fail("Too many requests. Please slow down.", 429);
    try { res.headers.set("Retry-After", String(retryAfterSeconds(rl.retryAfterMs))); } catch {}
    return res;
  }
  const { id } = await params;
  const sanitizedId = sanitizeString(id, { maxLen: 50 });
  if (!sanitizedId) return fail("Invalid order identifier", 400);
  const len = request.headers.get("content-length");
  if (len && Number(len) > 20 * 1024) return fail("Payload too large", 413);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail("Invalid request body", 400);
  }

  // Strict validation - Zod-like
  const validated = validateOrderStatusUpdate(body);
  if (!validated.ok) return fail(validated.error, 400);
  const { status, action, paymentMethod, paymentAccountId } = validated.data;

  const isCancelItem = String(action || "").toUpperCase() === "CANCEL_ITEM";
  // Waiter whole-order cancel (PENDING own orders only) — distinct from station
  // CANCEL_ITEM and manager CANCELLED paths; enforced in cancelOrderByWaiter.
  const isWaiterCancel = String(action || "").toUpperCase() === "CANCEL_ORDER";
  const isEditItems = String(action || "").toUpperCase() === "EDIT_ITEMS";
  const isRejectPayment = String(action || "").toUpperCase() === "REJECT_PAYMENT" || String(action || "").toUpperCase() === "REJECT";
  const isArchive =
    action !== undefined && !isCancelItem && !isRejectPayment
      ? ARCHIVE_ALIASES.includes(String(action).toUpperCase())
      : String(status || "").toUpperCase() === "ARCHIVED";
  const isCancel = !isCancelItem && !isRejectPayment && String(action || status || "").toUpperCase() === "CANCELLED";

  // Authorization per transition — never trust client status
  if (isCancelItem && !can(auth.payload.role, "orders:cancel:item")) return fail("Forbidden: CANCEL_ITEM requires KITCHEN/BARISTA/HOT_DRINK/MANAGER", 403);
  if (isWaiterCancel && String(auth.payload.role || "").toUpperCase() !== "WAITER") return fail("Forbidden: CANCEL_ORDER requires WAITER role", 403);
  // Pre-preparation editing is WAITER (own orders, enforced server-side) + MANAGER.
  // No policy-matrix change: role gate here mirrors existing inline role checks.
  if (isEditItems && !["WAITER", "MANAGER"].includes(String(auth.payload.role || "").toUpperCase())) return fail("Forbidden: EDIT_ITEMS requires WAITER/MANAGER", 403);
  if (isRejectPayment && !can(auth.payload.role, "orders:payment:confirm")) return fail("Forbidden: REJECT_PAYMENT requires CASHIER/MANAGER", 403);
  if (isCancel && !canTransition(auth.payload.role, "CANCELLED")) return fail("Forbidden: CANCELLED requires MANAGER", 403);
  if (isArchive && !canTransition(auth.payload.role, "ARCHIVED")) return fail("Forbidden: ARCHIVED requires KITCHEN/BARISTA/HOT_DRINK/MANAGER", 403);
  if (status && !isArchive && !isCancel && !isCancelItem && !isRejectPayment) {
    const sUpper = String(status).toUpperCase();
    if (["PENDING","PREPARING","READY","SERVED","PAYMENT_PENDING","PAID"].includes(sUpper) && !canTransition(auth.payload.role, sUpper)) {
      return fail(`Forbidden: ${sUpper} requires ${sUpper==="PREPARING"||sUpper==="READY" ? "KITCHEN/BARISTA/HOT_DRINK/MANAGER" : sUpper==="SERVED"||sUpper==="PAYMENT_PENDING" ? "WAITER/MANAGER" : sUpper==="PAID" ? "CASHIER/MANAGER" : "authorized role"}`, 403);
    }
    if (sUpper === "PAYMENT_PENDING" && !can(auth.payload.role, "orders:payment:submit")) return fail("Forbidden: payment submit requires WAITER/MANAGER", 403);
    if (sUpper === "PAID" && !can(auth.payload.role, "orders:payment:confirm")) return fail("Forbidden: payment confirm requires CASHIER/MANAGER", 403);
  }
  if (paymentAccountId && !status) {
    return fail("paymentAccountId requires status PAID", 400);
  }
  if (paymentMethod && !status && !isArchive && !isCancel && !isCancelItem) {
    if (!can(auth.payload.role, "orders:payment")) return fail("Forbidden: payment requires WAITER/MANAGER", 403);
  }

  try {
    let conn;
    try {
      conn = await connectToDatabase();
    } catch {
      return fail("Database connection error. Please retry shortly.", 503);
    }

    // Session already verified — use for auditable READY attribution
    const sessionStaff = auth.payload;

    // --- Item-level cancel (Kitchen/Barista/Jebena own station only, never whole order) ---
    if (isCancelItem) {
      const { lineId, reason } = validated.data;
      const doc = await cancelOrderItem(conn, sanitizedId, lineId, {
        staffId: auth.payload.staffId,
        staffRole: auth.payload.role,
        reason,
      });
      publish({
        type: "orders-changed",
        reason: "item-cancelled",
        orderId: String(doc._id),
        orderNumber: doc.orderNumber,
        status: doc.status,
        lineId: String(lineId),
        ...buildOrderChangedEventMeta(doc, {
          actorRole: auth.payload.role,
          reason: "item-cancelled",
          lineId,
        }),
      });
      return ok({ order: toKdsShape(doc, { role: auth.payload.role }) }, 200);
    }

    // --- Pre-preparation item editing (waiter own orders / manager, PENDING only) ---
    if (isEditItems) {
      let preEditOrder = null;
      const doc = await editOrderItems(conn, sanitizedId, validated.data.changes, {
        staffId: auth.payload.staffId,
        staffRole: auth.payload.role,
        onPreEditOrder: (existing) => {
          preEditOrder = existing;
        },
      });
      publish({
        type: "orders-changed",
        reason: "items-edited",
        orderId: String(doc._id),
        orderNumber: doc.orderNumber,
        status: doc.status,
        ...buildOrderChangedEventMeta(doc, {
          actorRole: auth.payload.role,
          reason: "items-edited",
          preEditOrder,
        }),
      });
      return ok({ order: toKdsShape(doc, { role: auth.payload.role }) }, 200);
    }

    // --- Waiter cancels own PENDING whole order (never station lines) ---
    if (isWaiterCancel) {
      const doc = await cancelOrderByWaiter(conn, sanitizedId, {
        staffId: auth.payload.staffId,
        staffRole: auth.payload.role,
      });
      publish({
        type: "orders-changed",
        reason: "waiter-cancelled",
        orderId: String(doc._id),
        orderNumber: doc.orderNumber,
        status: doc.status,
        ...buildOrderChangedEventMeta(doc, {
          actorRole: auth.payload.role,
          reason: "waiter-cancelled",
        }),
      });
      return ok({ order: toKdsShape(doc, { role: auth.payload.role }) }, 200);
    }

    // --- Reject pending payment (cashier) ---
    if (isRejectPayment) {
      const { reason } = validated.data;
      const doc = await rejectPayment(conn, sanitizedId, { reason, actorId: auth.payload.staffId });
      publish({
        type: "orders-changed",
        reason: "payment-rejected",
        orderId: String(doc._id),
        orderNumber: doc.orderNumber,
        status: doc.status,
        ...buildOrderChangedEventMeta(doc, {
          actorRole: auth.payload.role,
          reason: "payment-rejected",
        }),
      });
      return ok({ order: toKdsShape(doc, { role: auth.payload.role }) }, 200);
    }

    // --- CANCEL the whole order -------------------------------------------
    if (isCancel) {
      const doc = await cancelOrder(conn, sanitizedId, {
        staffId: auth.payload.staffId,
        staffRole: auth.payload.role,
        reason: validated.data.reason || "MANAGER_CANCELLED",
      });

      publish({
        type: "orders-changed",
        reason: "status",
        orderId: String(doc._id),
        orderNumber: doc.orderNumber,
        status: "CANCELLED",
        ...buildOrderChangedEventMeta(doc, {
          actorRole: auth.payload.role,
          reason: "CANCELLED",
        }),
      });

      return ok({ order: toKdsShape(doc, { role: auth.payload.role }) }, 200);
    }

    // --- Soft delete / archive -------------------------
    let doc = null;
    if (isArchive) {
      doc = await archiveOrder(conn, sanitizedId);
    } else if (status) {
      const s = status.toUpperCase();
      if (!["PENDING", "PREPARING", "READY", "SERVED", "PAYMENT_PENDING", "PAID"].includes(s)) {
        return fail("Invalid status", 400);
      }
      // WAITER can only SERVE or submit PAYMENT_PENDING for own orders; PAID is cashier-only (MANAGER/CASHIER)
      if (auth.payload.role === "WAITER" && (s === "SERVED" || s === "PAYMENT_PENDING")) {
        const OrderTmp = getOrderModel(conn);
        const existing = await OrderTmp.findOne(buildQuery(sanitizedId)).select("waiterId waiterNumber").lean();
        if (!existing) return fail("Order not found", 404);
        if (String(existing.waiterId || "") !== String(auth.payload.staffId || "")) {
          return fail("Forbidden: not your order", 403);
        }
      }
      if (s === "SERVED") doc = await serveOrder(conn, sanitizedId);
      else if (s === "PAYMENT_PENDING") {
        // Waiter submits payment for cashier verification — not PAID yet
        doc = await submitPaymentForVerification(conn, sanitizedId, { paymentMethod, paymentAccountId, actorId: auth.payload.staffId });
      } else if (s === "PAID") {
        // Canonical payment path: PAYMENT_PENDING → confirmPayment() → PAID.
        // CASHIER may confirm only PAYMENT_PENDING. MANAGER retains a documented
        // legacy direct settlement from SERVED (no current UI sends it). Every
        // other PAID request is rejected — no silent verification bypass.
        const roleUpper = String(auth.payload.role || "").toUpperCase();
        const existingForPay = await getOrderModel(conn).findOne(buildQuery(sanitizedId)).select("status").lean();
        if (!existingForPay) return fail("Order not found", 404);
        if (existingForPay.status === "PAYMENT_PENDING") {
          doc = await confirmPayment(conn, sanitizedId, { actorId: auth.payload.staffId });
        } else if (existingForPay.status === "PAID") {
          // Idempotent PAID retry (lost response / double click): reach the
          // frozen-identity service instead of a premature 400. Same method is
          // a 200 no-op; a different method keeps the stored identity. Auth and
          // payment-confirm permission were already enforced above.
          doc = await payOrder(conn, sanitizedId, { paymentMethod, paymentAccountId, actorId: auth.payload.staffId });
        } else if (roleUpper === "MANAGER" && existingForPay.status === "SERVED") {
          // Direct settlement must name a payment method. Without one the order
          // was frozen as paymentMethod:"NONE", silently polluting revenue
          // attribution (reports map it to UNKNOWN).
          if (!paymentMethod) {
            return fail("paymentMethod is required to settle a served order", 400);
          }
          doc = await payOrder(conn, sanitizedId, { paymentMethod, paymentAccountId, actorId: auth.payload.staffId });
        } else {
          return fail("Order must be submitted for verification before payment", 400);
        }
      } else {
        // PREPARING / READY — auditable: record who started/ready
        const opts = {};
        if ((s === "READY" || s === "PREPARING") && sessionStaff) {
          const sid = sessionStaff.staffId || null;
          const role = String(sessionStaff.role || "").toUpperCase();
          if (sid) {
            opts.staffId = sid;
            opts.staffRole = role;
            if (s === "READY") {
              if (role === "KITCHEN") opts.kitchenStaffId = sid;
              if (role === "BARISTA") opts.baristaStaffId = sid;
              if (role === "HOT_DRINK") opts.hotDrinkStaffId = sid;
            }
          }
          // AUTH-ARCH-4: READY attribution is the authenticated session only.
          // Client-supplied kitchenStaffId/baristaStaffId/hotDrinkStaffId/staffId
          // are ignored (no client sends them; accepting them would poison audit fields).
        }
        doc = (await updateOrderStatus(conn, sanitizedId, s, opts)).doc;
      }
    } else if (paymentMethod) {
      if (auth.payload.role === "WAITER") {
        const OrderTmp = getOrderModel(conn);
        const existing = await OrderTmp.findOne(buildQuery(sanitizedId)).select("waiterId").lean();
        if (!existing) return fail("Order not found", 404);
        if (String(existing.waiterId || "") !== String(auth.payload.staffId || "")) return fail("Forbidden: not your order", 403);
      }
      doc = await updatePayment(conn, sanitizedId, { paymentMethod, actorId: auth.payload.staffId });
    }

    if (!doc) {
      return fail("No update fields provided", 400);
    }

    // Non-blocking push: every status/payment transition is broadcast so the
    // KDS board and Waiter lifecycle panel update instantly.
    const eventReason = status ? "status" : paymentMethod ? "payment" : "update";
    const eventMeta = buildOrderChangedEventMeta(doc, {
      actorRole: auth.payload.role,
      reason: eventReason,
    });
    publish({
      type: "orders-changed",
      reason: eventReason,
      orderId: String(doc._id),
      orderNumber: doc.orderNumber,
      status: doc.status,
      ...eventMeta,
    });

    // Targeted ping so ONLY the owning waiter gets "ORDER_READY" alert.
    // Minimal invalidation only — the owning waiter refetches GET /api/orders
    // (session-scoped to their own orders) to learn their READY state. Never
    // expose another waiter's order context here.
    if (doc.status === "READY") {
      publish({
        type: "ORDER_READY",
        orderId: String(doc._id),
        orderNumber: doc.orderNumber,
        ...(eventMeta.stations ? { stations: eventMeta.stations } : {}),
      });
    }

    return ok({ order: toKdsShape(doc, { role: auth.payload.role }) }, 200);
  } catch (err) {
    return mapServiceError(err);
  }
}

// DELETE /api/orders/[id] — soft delete: marks the order ARCHIVED so it leaves
// the live ACTIVE board while the row stays in the database for reporting.
// Requires KITCHEN/BARISTA/MANAGER (policy: orders:transition:ARCHIVED)
async function deleteHandler(request, { params }) {
  const auth = await requireAuth(request);
  if (!auth.ok) return fail(auth.error, auth.status, auth.code);
  if (!canTransition(auth.payload.role, "ARCHIVED")) return fail("Forbidden: ARCHIVED requires KITCHEN/BARISTA/MANAGER", 403);
  const { id } = await params;
  const sanitizedId = sanitizeString(id, { maxLen: 50 });
  if (!sanitizedId) return fail("Invalid order identifier", 400);
  try {
    let conn;
    try {
      conn = await connectToDatabase();
    } catch {
      return fail("Database connection error. Please retry shortly.", 503);
    }
    const doc = await archiveOrder(conn, sanitizedId);

    publish({
      type: "orders-changed",
      reason: "archived",
      orderId: String(doc._id),
      orderNumber: doc.orderNumber,
      status: "ARCHIVED",
    });

    return ok({ order: toKdsShape(doc, { role: auth.payload.role }) }, 200);
  } catch (err) {
    return mapServiceError(err);
  }
}

export const GET = withApi(getHandler);
export const PATCH = withApi(patchHandler);
export const DELETE = withApi(deleteHandler);
