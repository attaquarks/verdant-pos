"use client";

import { useState } from "react";
import { AlertTriangle, Package } from "lucide-react";
import { useT } from "./preferences";

const OUTPUT_LIMIT = 2 * 1024 * 1024;
const INPUT_LIMIT = 12 * 1024 * 1024;
const INPUT_PIXELS = 24_000_000;
const TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
export type PhotoAttempt = {
  productId: string;
  requestId: string;
  expected: string | null;
  bytes: Blob;
};
export class PhotoUploadError extends Error {
  constructor(public readonly status: number) {
    super("Photo upload failed");
  }
}

/** A client convenience, never a security boundary. The server revalidates every byte. */
export async function preparePhoto(file: File): Promise<Blob> {
  if (!TYPES.has(file.type)) throw new PhotoUploadError(415);
  if (!file.size || file.size > INPUT_LIMIT) throw new PhotoUploadError(413);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new PhotoUploadError(415);
  }
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > INPUT_PIXELS)
      throw new PhotoUploadError(413);
    const scale = Math.min(1, 1600 / bitmap.width, 1600 / bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new PhotoUploadError(415);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const bytes = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", 0.8),
    );
    if (!bytes || !TYPES.has(bytes.type)) throw new PhotoUploadError(415);
    if (bytes.size > OUTPUT_LIMIT) throw new PhotoUploadError(413);
    return bytes;
  } finally {
    bitmap.close();
  }
}

/** Preserve this object after a lost response and retry it without changing bytes or UUID. */
export type PhotoUploadResult = {
  current: string | null;
  cleanup: "none" | "pending" | "accepted";
};
/** Distinguish an idempotent replay from the photo currently displayed. */
export function photoSavedMessage(result: PhotoUploadResult, requestId: string) {
  if (result.current !== requestId) {
    return result.cleanup === "pending"
      ? "Earlier photo saved; a newer photo is current. Previous photo cleanup pending."
      : "Earlier photo saved; a newer photo is current.";
  }
  return result.cleanup === "pending"
    ? "Photo saved; previous photo cleanup pending."
    : "Photo saved.";
}

export async function uploadPhoto(attempt: PhotoAttempt): Promise<PhotoUploadResult> {
  let response: Response;
  try {
    response = await fetch(`/api/products/${encodeURIComponent(attempt.productId)}/photo`, {
      method: "PUT",
      credentials: "same-origin",
      headers: {
        "Content-Type": attempt.bytes.type,
        "X-Photo-Request-Id": attempt.requestId,
        "X-Photo-Expected-Version": attempt.expected ?? "none",
      },
      body: attempt.bytes,
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new PhotoUploadError(503);
  }
  if (!response.ok) throw new PhotoUploadError(response.status);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new PhotoUploadError(503);
  }
  const result = body as {
    ok?: boolean;
    product_id?: string;
    version?: string;
    current_version?: string | null;
    cleanup?: "none" | "pending" | "accepted";
  };
  if (!result.ok || result.product_id !== attempt.productId || result.version !== attempt.requestId)
    throw new PhotoUploadError(503);
  if (
    (result.current_version !== null && typeof result.current_version !== "string") ||
    !["none", "pending", "accepted"].includes(result.cleanup ?? "")
  )
    throw new PhotoUploadError(503);
  return { current: result.current_version, cleanup: result.cleanup! };
}

/** Logical receipts only; failures are distinct from an empty queue. */
export async function pendingPhotoCleanup(productId: string): Promise<string[]> {
  const response = await fetch(`/api/products/${encodeURIComponent(productId)}/photo/cleanup`, {
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("Cleanup status unavailable");
  const body = await response.json();
  if (
    !Array.isArray(body.requests) ||
    !body.requests.every((id: unknown) => typeof id === "string")
  )
    throw new Error("Cleanup status unavailable");
  return body.requests;
}

/** Retry only the original receipt: never send a physical key or actor ID. */
export async function retryPhotoCleanup(productId: string, requestId: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/products/${encodeURIComponent(productId)}/photo`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "X-Photo-Request-Id": requestId },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.ok === true && (result.cleanup === "accepted" || result.cleanup === "none");
  } catch {
    return false;
  }
}

export function photoErrorKey(
  error: unknown,
):
  | "Photo is too large. Choose a smaller photo."
  | "Choose a JPEG, PNG or WebP photo."
  | "Photo changed. Close and reopen the product."
  | "Photo storage is full."
  | "Photo could not be saved. Try again." {
  const code = error instanceof PhotoUploadError ? error.status : 0;
  if (code === 413) return "Photo is too large. Choose a smaller photo.";
  if (code === 400 || code === 415) return "Choose a JPEG, PNG or WebP photo.";
  if (code === 409) return "Photo changed. Close and reopen the product.";
  if (code === 429) return "Photo storage is full.";
  return "Photo could not be saved. Try again.";
}

export function ProductPhoto({
  productId,
  name,
  version,
  retryToken = 0,
  onPhotoError,
  size = "thumbnail",
}: {
  productId: string;
  name: string;
  version?: string | null;
  retryToken?: number;
  onPhotoError?: (productId: string, version: string) => void;
  size?: "thumbnail" | "card";
}) {
  const t = useT();
  const [failed, setFailed] = useState<string | null>(null);
  if (!version)
    return <Package size={size === "card" ? 48 : 19} strokeWidth={1.5} aria-hidden="true" />;
  const key = JSON.stringify([productId, version, retryToken]);
  if (failed === key)
    return (
      <>
        <AlertTriangle size={size === "card" ? 36 : 19} strokeWidth={1.5} aria-hidden="true" />
        {size === "thumbnail" && <span className="sr-only">{t("Photo could not be loaded.")}</span>}
      </>
    );
  const url = `/api/products/${encodeURIComponent(productId)}/photo?v=${encodeURIComponent(version)}`;
  // Never keep a decoded older version on screen while a replacement is unresolved.
  return (
    // Private same-origin image route rechecks authorization; optimizer caching could bypass it.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      key={key}
      src={url}
      alt={size === "card" ? name : ""}
      loading={size === "card" ? "eager" : "lazy"}
      className={`product-photo product-photo--${size}`}
      onError={() => {
        setFailed(key);
        onPhotoError?.(productId, version);
      }}
    />
  );
}

export function PhotoField({
  id,
  disabled,
  onChange,
}: {
  id: string;
  disabled?: boolean;
  onChange: (file: File | null) => void;
}) {
  const t = useT();
  return (
    <label className="field field--full" htmlFor={id}>
      <span>
        {t("Product photo")} <span className="optional">{t("(optional)")}</span>
      </span>
      <input
        id={id}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.files?.[0] ?? null)}
      />
    </label>
  );
}
