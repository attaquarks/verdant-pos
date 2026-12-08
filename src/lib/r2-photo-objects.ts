import "server-only";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { AppError } from "@/lib/errors";
import { PHOTO_MAX_BYTES, photoPath } from "@/lib/product-photos";
import { PinnedR2Handler } from "@/lib/r2-storage-transport";

/**
 * Server-only R2 object primitive. The local route uses the restricted adapter
 * for metadata finalization and scoped cleanup. Calling code must authorize the
 * shop/product independently on EVERY request. Not approved for deployment.
 */
type PhotoIdentity = { shop: string; product: string; version: string };

function client(): { s3: S3Client; bucket: string } {
  const endpoint = process.env.R2_ENDPOINT;
  const bucket = process.env.R2_BUCKET;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (
    !endpoint ||
    !bucket ||
    !accessKeyId ||
    !secretAccessKey ||
    !process.env.R2_APPROVED_ENDPOINT ||
    endpoint !== process.env.R2_APPROVED_ENDPOINT ||
    !process.env.R2_APPROVED_BUCKET ||
    bucket !== process.env.R2_APPROVED_BUCKET
  )
    throw new AppError("Photo service unavailable.", 503);
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new AppError("Photo service unavailable.", 503);
  }
  // Config is an origin, not an object/bucket URL. Restrict production
  // destinations to R2 and permit an HTTP loopback double only in tests.
  const cloud =
    url.protocol === "https:" && /^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(url.hostname);
  const loopback =
    (process.env.NODE_ENV === "test" ||
      (process.env.R2_TEST_FIXTURE === "local-only" &&
        process.env.NEXT_PUBLIC_SUPABASE_URL === "http://127.0.0.1:54321" &&
        url.origin === "http://127.0.0.1:54321" &&
        bucket === "synthetic-private-bucket" &&
        accessKeyId === "synthetic-access" &&
        secretAccessKey === "synthetic-secret")) &&
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    (!cloud && !loopback) ||
    url.username ||
    url.password ||
    (cloud && (url.port || (endpoint !== url.origin && endpoint !== `${url.origin}/`))) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
  )
    throw new AppError("Photo service unavailable.", 503);
  return {
    bucket,
    s3: new S3Client({
      endpoint: url.origin,
      region: "auto",
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
      requestHandler: new PinnedR2Handler(url.origin),
      // Never issue two PUTs for one physical attempt key, including SDK retries.
      maxAttempts: 1,
      // Avoid optional SDK checksum headers that may vary across S3 APIs.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    }),
  };
}

export function assertR2PhotoConfig(): void {
  const { s3 } = client();
  s3.destroy();
}

function key(identity: PhotoIdentity): string {
  return photoPath(identity.shop, identity.product, identity.version);
}

async function get(s3: S3Client, bucket: string, objectKey: string): Promise<Buffer> {
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }), {
    abortSignal: AbortSignal.timeout(10_000),
  });
  if (
    !response.Body ||
    (response.ContentLength !== undefined &&
      (response.ContentLength < 1 || response.ContentLength > PHOTO_MAX_BYTES))
  )
    throw new AppError("Photo unavailable.", 404);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > PHOTO_MAX_BYTES) throw new AppError("Photo unavailable.", 404);
    chunks.push(bytes);
  }
  if (!size) throw new AppError("Photo unavailable.", 404);
  return Buffer.concat(chunks, size);
}

/** Bytes must already have been normalized and validated by normalizePhoto. */
export async function putR2Photo(identity: PhotoIdentity, bytes: Buffer): Promise<void> {
  const objectKey = key(identity);
  if (!bytes.length || bytes.length > PHOTO_MAX_BYTES)
    throw new AppError("Photo is too large or empty.", 413);
  const { s3, bucket } = client();
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        Body: bytes,
        ContentType: "image/webp",
        CacheControl: "private, no-store",
        IfNoneMatch: "*",
      }),
      { abortSignal: AbortSignal.timeout(10_000) },
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("Photo service unavailable. Retry using a new upload attempt.", 503);
  } finally {
    s3.destroy();
  }
}

/** The caller MUST have freshly checked active membership and metadata. */
export async function readR2Photo(identity: PhotoIdentity): Promise<Buffer> {
  const objectKey = key(identity);
  const { s3, bucket } = client();
  try {
    return await get(s3, bucket, objectKey);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404)
      throw new AppError("Photo unavailable.", 404);
    throw new AppError("Photo service unavailable.", 503);
  } finally {
    s3.destroy();
  }
}

/** Delete only a retired key returned by the scoped machine RPC. */
export async function deleteR2Photo(identity: PhotoIdentity): Promise<void> {
  const { s3, bucket } = client();
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key(identity) }), {
      abortSignal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError("Photo cleanup pending.", 503);
  } finally {
    s3.destroy();
  }
}
