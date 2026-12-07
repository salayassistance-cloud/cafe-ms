// Hotel-only Room Services / Folio Charge Route Handler logic.
//
// Listing charges requires BILLING_READ. Posting a charge requires
// BILLING_MANAGE (RECEPTIONIST or MANAGER). Voiding a charge requires
// BILLING_CHARGE_VOID (MANAGER only). Mutations enforce exact Origin and CSRF
// validation via authorizeHotelRequest.

import { HOTEL_PERMISSIONS } from "../auth/authorization.js";
import { hotelSuccess } from "./apiResponse.js";
import { authorizeHotelRequest } from "./authorizedRequest.js";
import { readHotelJsonBody } from "./requestSecurity.js";
import {
  listStayCharges,
  postStayCharge,
  voidStayCharge,
} from "../services/folioCharges.js";

async function routeId(context) {
  const params = (await context?.params) ?? {};
  return params.id;
}

export async function handleListStayCharges(request, context, deps = {}) {
  const auth = await authorizeHotelRequest(request, {
    permission: HOTEL_PERMISSIONS.BILLING_READ,
    connect: deps.connect,
    allowedOrigins: deps.allowedOrigins,
    authenticate: deps.authenticate,
  });
  if (!auth.ok) return auth.response;

  const result = await listStayCharges({
    connection: auth.auth.connection,
    stayId: await routeId(context),
  });
  return hotelSuccess(result);
}

export async function handlePostStayCharge(request, context, deps = {}) {
  const auth = await authorizeHotelRequest(request, {
    permission: HOTEL_PERMISSIONS.BILLING_MANAGE,
    mutation: true,
    connect: deps.connect,
    allowedOrigins: deps.allowedOrigins,
    authenticate: deps.authenticate,
  });
  if (!auth.ok) return auth.response;

  const body = await readHotelJsonBody(request);
  const result = await postStayCharge({
    connection: auth.auth.connection,
    stayId: await routeId(context),
    input: body,
    actor: auth.auth.user,
    request,
    now: deps.now,
  });
  return hotelSuccess(result, { status: result.created ? 201 : 200 });
}

export async function handleVoidStayCharge(request, context, deps = {}) {
  const auth = await authorizeHotelRequest(request, {
    permission: HOTEL_PERMISSIONS.BILLING_CHARGE_VOID,
    mutation: true,
    connect: deps.connect,
    allowedOrigins: deps.allowedOrigins,
    authenticate: deps.authenticate,
  });
  if (!auth.ok) return auth.response;

  const body = await readHotelJsonBody(request);
  const result = await voidStayCharge({
    connection: auth.auth.connection,
    chargeId: await routeId(context),
    input: body,
    actor: auth.auth.user,
    request,
    now: deps.now,
  });
  return hotelSuccess(result);
}
