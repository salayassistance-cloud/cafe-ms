import { withHotelApi } from "@/lib/hotel/http/apiResponse";
import { handleVoidHotelPayment } from "@/lib/hotel/http/paymentHandlers";

// Legacy route alias for the append-only payment refund/reversal. The original
// payment row is never mutated; a reversal event is appended. New clients use
// /refund.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withHotelApi(handleVoidHotelPayment);
