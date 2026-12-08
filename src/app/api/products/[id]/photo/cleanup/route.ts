import { requireApiContext } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { errorResponse, json } from "@/lib/http";
import { photoUuid } from "@/lib/product-photos";
import { R2PhotoAdapter } from "@/lib/r2-photo-adapter";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const product = photoUuid((await context.params).id);
    const { supabase, shop } = await requireApiContext();
    if (!shop) throw new AppError("Shop unavailable.", 403);
    await new R2PhotoAdapter(supabase, shop.id).authorize();
    const result = await supabase.rpc("r2_photo_pending_cleanup", {
      p_shop_id: shop.id,
      p_product_id: product,
    });
    if (result.error || !Array.isArray(result.data))
      throw new AppError("Photo cleanup status unavailable.", 503);
    const requests = result.data.map((id: unknown) => {
      if (typeof id !== "string") throw new AppError("Photo cleanup status unavailable.", 503);
      return photoUuid(id);
    });
    return withHeaders(json({ requests }));
  } catch (error) {
    return withHeaders(errorResponse(error));
  }
}
function withHeaders(response: Response) {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}
