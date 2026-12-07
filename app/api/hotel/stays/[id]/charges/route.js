import { withHotelApi } from "@/lib/hotel/http/apiResponse";
import {
  handleListStayCharges,
  handlePostStayCharge,
} from "@/lib/hotel/http/chargeHandlers";

// Hotel-only room service / incidental charges for an IN_HOUSE Stay.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withHotelApi(handleListStayCharges);
export const POST = withHotelApi(handlePostStayCharge);
