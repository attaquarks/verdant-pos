import { requireApiContext } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { errorResponse, json } from "@/lib/http";

export const dynamic = "force-dynamic";
/** Revalidate the authenticated scope after a potentially delayed version batch. */
export async function GET() {
  try {
    const { user, shop } = await requireApiContext();
    if (!shop) throw new AppError("Shop unavailable.", 403);
    const response = json({ userId: user.id, shopId: shop.id });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    const response = errorResponse(error);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
}
