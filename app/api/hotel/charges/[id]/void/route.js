import { withHotelApi } from "@/lib/hotel/http/apiResponse";
import { handleVoidStayCharge } from "@/lib/hotel/http/chargeHandlers";

// Hotel-only folio charge voiding (MANAGER only, non-destructive POSTED -> VOIDED).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withHotelApi(handleVoidStayCharge);
