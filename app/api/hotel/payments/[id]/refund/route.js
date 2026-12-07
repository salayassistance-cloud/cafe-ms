import { withHotelApi } from "@/lib/hotel/http/apiResponse";
import { handleRefundHotelPayment } from "@/lib/hotel/http/paymentHandlers";

// Hotel-only append-only payment refund/reversal. The original payment row is
// never mutated; a confirmed reversal event is appended and the folio is
// recalculated. There is no amount/method edit route.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withHotelApi(handleRefundHotelPayment);
