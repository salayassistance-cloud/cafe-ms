import { withHotelApi } from "@/lib/hotel/http/apiResponse";
import { handleExtendStay } from "@/lib/hotel/http/stayHandlers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withHotelApi(handleExtendStay);
