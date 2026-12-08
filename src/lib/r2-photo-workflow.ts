import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { AppError } from "@/lib/errors";
import { normalizePhoto, photoUuid } from "@/lib/product-photos";
import { putR2Photo, readR2Photo } from "@/lib/r2-photo-objects";

/**
 * Server-side coordinator wired through a restricted adapter. The local SQL,
 * exclusive-writer assumption and real provider behavior still require review,
 * staging and explicit owner approval before enabling this in production.
 */
export type PhotoOperation = {
  actor: string;
  shop: string;
  product: string;
  request: string;
  expected: string | null;
  sha256: string;
  size: number;
};

export type PhotoReceipt = { product: string; version: string };
export type PhotoReservation = { state: "pending" } | { state: "committed"; receipt: PhotoReceipt };

export interface PhotoWorkflowAdapter {
  /** Independently validate the actual user session, not a client-asserted ID. */
  authorize(): Promise<{ actor: string; shop: string }>;
  preflight(): Promise<void>;
  /** Must atomically check membership, product, request identity, digest and quota. */
  reserve(operation: PhotoOperation): Promise<PhotoReservation>;
  /** Record a fresh attempt before its sole PUT. Never reissue a registered key. */
  beginAttempt(operation: PhotoOperation, attempt: string): Promise<void>;
  /**
   * Restricted machine-only transaction; rechecks active membership and
   * expected version under locks and atomically records any old-key cleanup.
   * A committed retry returns the original receipt, without making it current.
   */
  finalize(operation: PhotoOperation, acceptedAttempt: string): Promise<PhotoReceipt>;
  abandon(operation: PhotoOperation, attempt: string): Promise<void>;
  /** Only before any PUT is launched; durable, idempotent exact-attempt fence. */
  fenceRegistration(operation: PhotoOperation, attempt: string): Promise<"fenced">;
}

type Upload = {
  shop: string;
  product: string;
  request: string;
  expected: string | null;
  mime: string;
  body: Buffer;
};

function checkReceipt(receipt: PhotoReceipt, operation: PhotoOperation): PhotoReceipt {
  if (receipt.product !== operation.product || receipt.version !== operation.request)
    throw new AppError("Photo service unavailable. Retry the same request safely.", 503);
  return receipt;
}

/**
 * Performs real normalization and immutable R2 writes, then asks the trusted
 * adapter to commit. No cleanup is attempted here: an ambiguous write must not
 * become evidence that an object is safe to delete.
 */
export async function uploadR2Photo(
  input: Upload,
  adapter: PhotoWorkflowAdapter,
  write: typeof putR2Photo = putR2Photo,
  read: typeof readR2Photo = readR2Photo,
): Promise<PhotoReceipt> {
  const shop = photoUuid(input.shop);
  const product = photoUuid(input.product);
  const request = photoUuid(input.request);
  const expected = input.expected === null ? null : photoUuid(input.expected);
  const session = await adapter.authorize();
  const actor = photoUuid(session.actor);
  if (photoUuid(session.shop) !== shop) throw new AppError("Shop unavailable.", 403);
  const bytes = await normalizePhoto(input.body, input.mime);
  const operation: PhotoOperation = {
    actor,
    shop,
    product,
    request,
    expected,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
  await adapter.preflight();
  const reservation = await adapter.reserve(operation);
  if (reservation.state === "committed") return checkReceipt(reservation.receipt, operation);
  if (reservation.state !== "pending") throw new AppError("Photo service unavailable.", 503);
  // A random physical attempt belongs to this one invocation, never the logical
  // request ID. If registration, PUT or read-back has an uncertain outcome,
  // this invocation must never finalize or issue another PUT to this key.
  const attempt = randomUUID();
  try {
    await adapter.beginAttempt(operation, attempt);
  } catch (error) {
    // This execution has never launched a PUT and will never do so after a
    // registration error, even if the RPC later commits. An uncertain fence
    // result is NOT proof that capacity was released; do not retry it here.
    let fenceStatus: "fenced" | "unknown" = "unknown";
    try {
      fenceStatus = await adapter.fenceRegistration(operation, attempt);
    } catch {
      // A timeout does not prove rollback or a successful fence.
    }
    // Server-only correlation for exact-attempt investigation; never a key or
    // bytes, and never evidence that a PUT happened or did not happen.
    console.info("r2_registration_fence", { request, attempt, status: fenceStatus });
    throw error;
  }
  try {
    const identity = { shop, product, version: attempt };
    await write(identity, bytes);
    const stored = await read(identity);
    if (!stored.equals(bytes)) throw new AppError("Photo verification failed.", 503);
    const refreshed = await adapter.authorize();
    if (photoUuid(refreshed.actor) !== actor || photoUuid(refreshed.shop) !== shop)
      throw new AppError("Shop access is no longer available.", 403);
    return checkReceipt(await adapter.finalize(operation, attempt), operation);
  } catch (error) {
    // PUT/readback/finalize may have committed despite a lost response.
    // Never put again or finalize this key. A committed finalize cannot be
    // abandoned, and a failed abandonment is deliberately not evidence of absence.
    try {
      await adapter.abandon(operation, attempt);
    } catch {
      /* remain conservative */
    }
    throw error;
  }
}
