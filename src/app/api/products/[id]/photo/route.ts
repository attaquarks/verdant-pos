import { requireApiContext } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { errorResponse, json } from "@/lib/http";
import { R2PhotoAdapter } from "@/lib/r2-photo-adapter";
import { readR2Photo } from "@/lib/r2-photo-objects";
import { uploadR2Photo } from "@/lib/r2-photo-workflow";
import {
  assertPhotoOrigin,
  normalizePhoto,
  photoMime,
  photoUuid,
  readPhotoBody,
} from "@/lib/product-photos";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const unavailable = () =>
  new AppError("Photo service unavailable. Retry the same request safely.", 503);
function noStore(response: Response) {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}
async function current(
  supabase: Awaited<ReturnType<typeof requireApiContext>>["supabase"],
  shop: string,
  product: string,
) {
  const result = await supabase
    .from("r2_product_photos")
    .select("version")
    .eq("shop_id", shop)
    .eq("product_id", product)
    .maybeSingle();
  if (result.error) throw unavailable();
  return result.data;
}
export async function PUT(request: Request, context: Context) {
  try {
    assertPhotoOrigin(request);
    const mime = photoMime(request);
    const product = photoUuid((await context.params).id);
    const requestId = photoUuid(request.headers.get("x-photo-request-id"));
    const expectedHeader = request.headers.get("x-photo-expected-version");
    if (expectedHeader === null) throw new AppError("Expected photo version is required.", 400);
    const expected = expectedHeader === "none" ? null : photoUuid(expectedHeader);
    const { supabase, shop } = await requireApiContext();
    if (!shop) throw new AppError("Shop unavailable.", 403);
    const adapter = new R2PhotoAdapter(supabase, shop.id);
    const receipt = await uploadR2Photo(
      {
        shop: shop.id,
        product,
        request: requestId,
        expected,
        mime,
        body: await readPhotoBody(request),
      },
      adapter,
    );
    // Cleanup is request-specific, and failures must not undo a committed photo.
    let cleanup: "none" | "accepted" | "pending" = "pending";
    try {
      cleanup = await adapter.cleanup(product, requestId);
    } catch {
      /* leave pending */
    }
    await adapter.authorize();
    const metadata = await current(supabase, shop.id, product);
    return noStore(
      json({
        ok: true,
        product_id: receipt.product,
        version: receipt.version,
        current_version: metadata?.version ?? null,
        cleanup,
      }),
    );
  } catch (error) {
    return noStore(errorResponse(error));
  }
}

/** Retry only the authenticated actor's own committed request; clients cannot specify a key. */
export async function POST(request: Request, context: Context) {
  try {
    assertPhotoOrigin(request);
    const product = photoUuid((await context.params).id);
    const requestId = photoUuid(request.headers.get("x-photo-request-id"));
    const { supabase, shop } = await requireApiContext();
    if (!shop) throw new AppError("Shop unavailable.", 403);
    const adapter = new R2PhotoAdapter(supabase, shop.id);
    const cleanup = await adapter.cleanup(product, requestId);
    return noStore(json({ ok: true, cleanup }));
  } catch (error) {
    return noStore(errorResponse(error));
  }
}

export async function GET(request: Request, context: Context) {
  try {
    const product = photoUuid((await context.params).id);
    const requested = new URL(request.url).searchParams.get("v");
    const requestedVersion = requested === null ? null : photoUuid(requested);
    const { supabase, shop } = await requireApiContext();
    if (!shop) throw new AppError("Shop unavailable.", 403);
    const adapter = new R2PhotoAdapter(supabase, shop.id);
    await adapter.authorize();
    const metadata = await current(supabase, shop.id, product);
    if (!metadata) throw new AppError("Photo not found.", 404);
    const version = photoUuid(metadata.version);
    if (requestedVersion !== null && requestedVersion !== version)
      throw new AppError("Photo version changed.", 409);
    const attempt = await adapter.currentAttempt(product, version);
    const bytes = await readR2Photo({ shop: shop.id, product, version: attempt });
    let normalized: Buffer;
    try {
      normalized = await normalizePhoto(bytes, "image/webp");
    } catch {
      throw new AppError("Photo unavailable.", 404);
    }
    // Do not return bytes if access or current metadata changed during object read.
    await adapter.authorize();
    const fresh = await current(supabase, shop.id, product);
    if (!fresh || fresh.version !== version) throw new AppError("Photo version changed.", 409);
    // Re-resolve as well, checking the physical/logical pair and membership again.
    if ((await adapter.currentAttempt(product, version)) !== attempt)
      throw new AppError("Photo unavailable.", 404);
    // A revocation can still race the final check and response; this is not instant revocation.
    return noStore(
      new Response(new Uint8Array(normalized), {
        headers: {
          "Content-Type": "image/webp",
          "Content-Security-Policy": "default-src 'none'",
          Vary: "Cookie",
        },
      }),
    );
  } catch (error) {
    return noStore(errorResponse(error));
  }
}
