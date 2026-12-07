const STATION_TYPES = new Set(["FOOD", "DRINK", "HOT_DRINK"]);
const ACTIVE_ORDER_STATUSES = new Set(["PENDING", "PREPARING", "READY"]);

function normalizeStationType(rawType, rawStation) {
  const t = String(rawType || "").toUpperCase();
  if (STATION_TYPES.has(t)) return t;
  const s = String(rawStation || "").toUpperCase();
  if (s === "KITCHEN") return "FOOD";
  if (s === "BARISTA") return "DRINK";
  if (s === "HOT_DRINK" || s === "JEBENA") return "HOT_DRINK";
  return null;
}

export function roleToStationType(role) {
  const r = String(role || "").toUpperCase();
  if (r === "KITCHEN") return "FOOD";
  if (r === "BARISTA" || r === "DRINK") return "DRINK";
  if (r === "HOT_DRINK" || r === "JEBENA") return "HOT_DRINK";
  return null;
}

/**
 * Extracts all unique station item types ("FOOD" | "DRINK" | "HOT_DRINK")
 * present on an authoritative server-side order document.
 */
export function extractOrderStations(order) {
  const out = new Set();
  const items = Array.isArray(order?.items) ? order.items : [];
  for (const it of items) {
    const type = normalizeStationType(it?.type, it?.station);
    if (type) out.add(type);
  }
  return Array.from(out);
}

/**
 * Builds additive, non-breaking SSE routing metadata from an authoritative
 * server-side order document. Missing/empty metadata causes clients to fail
 * safe and refresh normally.
 */
export function buildOrderChangedEventMeta(
  order,
  {
    actorRole = null,
    reason = null,
    lineId = null,
    preEditOrder = null,
    preEditStations = null,
  } = {}
) {
  const waiterId = order?.waiterId ? String(order.waiterId) : null;
  let stations = [];

  if (reason === "status") {
    const actorStation = roleToStationType(actorRole);
    if (actorStation) {
      stations = [actorStation];
    } else {
      stations = extractOrderStations(order);
    }
  } else if (reason === "item-cancelled" && lineId) {
    const items = Array.isArray(order?.items) ? order.items : [];
    const target = items.find((it) => it?.lineId && String(it.lineId) === String(lineId));
    const single = target ? normalizeStationType(target.type, target.station) : null;
    stations = single ? [single] : extractOrderStations(order);
  } else if (reason === "items-edited") {
    const hasPre = preEditOrder != null || Array.isArray(preEditStations);
    if (!hasPre) {
      // Missing pre-edit snapshot: fail safe by omitting `stations` so all stations refresh.
      stations = [];
    } else {
      const pre = Array.isArray(preEditStations)
        ? preEditStations
        : extractOrderStations(preEditOrder);
      const post = extractOrderStations(order);
      stations = Array.from(new Set([...pre, ...post]));
    }
  } else {
    stations = extractOrderStations(order);
  }

  return {
    ...(stations.length > 0 ? { stations } : {}),
    ...(waiterId ? { waiterId } : {}),
  };
}

/**
 * Determines whether a station board (view = "FOOD" | "DRINK" | "HOT_DRINK" | "ALL")
 * should refresh on an SSE event. Missing/empty `event.stations` fails safe -> true.
 */
export function shouldStationRefreshForEvent(event, view) {
  if (!event || (event.type !== "orders-changed" && event.type !== "ORDER_READY")) {
    return false;
  }
  const normalizedView = String(view || "").toUpperCase();
  if (!STATION_TYPES.has(normalizedView)) {
    return true;
  }
  if (!Array.isArray(event.stations) || event.stations.length === 0) {
    return true;
  }
  return event.stations.includes(normalizedView);
}

/**
 * Determines whether a Waiter client should refresh on an SSE event.
 * Scopes by waiterId when present, and avoids redundant refetch for an order
 * already inserted from the authoritative POST response. Missing metadata fails safe -> true.
 */
export function shouldWaiterRefreshForEvent(
  event,
  { ownWaiterId = null, knownOrderIds = null } = {}
) {
  if (!event || typeof event !== "object") return true;
  if (event.type === "menu-changed") return false;

  if (event.waiterId && ownWaiterId && String(event.waiterId) !== String(ownWaiterId)) {
    return false;
  }

  if (
    event.reason === "created" &&
    event.orderId &&
    knownOrderIds &&
    typeof knownOrderIds.has === "function" &&
    knownOrderIds.has(String(event.orderId))
  ) {
    return false;
  }

  return true;
}

/**
 * Inserts or reconciles an authoritative POST-created order into WaiterUI's
 * activeOrders list without duplicates, preserving newest-first order and
 * waiter ownership.
 */
export function reconcileWaiterSubmittedOrder(prevOrders, createdOrder, ownWaiterId = null) {
  const list = Array.isArray(prevOrders) ? prevOrders : [];
  if (!createdOrder || !createdOrder._id) return list;
  if (
    ownWaiterId &&
    createdOrder.waiterId &&
    String(createdOrder.waiterId) !== String(ownWaiterId)
  ) {
    return list;
  }
  const targetId = String(createdOrder._id);
  const filtered = list.filter((o) => String(o?._id) !== targetId);
  return [createdOrder, ...filtered];
}

/**
 * Reconciles an authoritative PATCH-updated order into a station's active orders list.
 * Keeps READY orders in the station board (under READY filter) while removing orders
 * that transitioned to terminal/post-active states (SERVED, PAYMENT_PENDING, PAID,
 * CANCELLED, ARCHIVED).
 */
export function reconcileStationPatchedOrder(prevOrders, updatedOrder) {
  const list = Array.isArray(prevOrders) ? prevOrders : [];
  if (!updatedOrder || !updatedOrder._id) return list;
  const targetId = String(updatedOrder._id);
  const statusUpper = String(updatedOrder.status || "").toUpperCase();
  if (statusUpper && !ACTIVE_ORDER_STATUSES.has(statusUpper)) {
    return list.filter((o) => String(o?._id) !== targetId);
  }
  return list.map((o) => (String(o?._id) === targetId ? { ...o, ...updatedOrder } : o));
}
