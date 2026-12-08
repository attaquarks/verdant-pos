"use client";

import { useEffect, useId, useRef, useState } from "react";
import { History } from "lucide-react";
import type { Product, Shop } from "@/lib/types";
import { money, quantity } from "@/lib/money";
import { useT } from "./preferences";
import { message as sourceMessage } from "@/lib/translations";
import { unitCost } from "./format";
import { Button, Modal, Notice } from "./ui";
import {
  PhotoField,
  ProductPhoto,
  photoErrorKey,
  PhotoUploadError,
  pendingPhotoCleanup,
  preparePhoto,
  retryPhotoCleanup,
  uploadPhoto,
  type PhotoAttempt,
} from "./product-photo";

export function ProductCard({
  product,
  shop,
  version,
  photoLoading,
  photoError,
  photoDenied,
  photoRevision,
  onPhotoError,
  onPhotoSaved,
  onPhotoRetry,
  onMovements,
  onClose,
}: {
  product: Product;
  shop: Shop;
  version?: string | null;
  photoLoading: boolean;
  photoError: boolean;
  photoDenied: boolean;
  photoRevision: number;
  onPhotoError: (productId: string, version: string) => void;
  onPhotoSaved: () => void;
  onPhotoRetry: () => void;
  onMovements: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const id = useId();
  const [imageFailure, setImageFailure] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [current, setCurrent] = useState<string | null>(version ?? null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pendingCleanup, setPendingCleanup] = useState<string[]>([]);
  const [cleanupError, setCleanupError] = useState(false);
  const attempt = useRef<PhotoAttempt | null>(null);
  const operationBusy = useRef(false);
  const [conflictRevision, setConflictRevision] = useState<number | null>(null);
  const cleanupGeneration = useRef(0);
  useEffect(() => {
    if (photoDenied) setCurrent(null);
    else if (!photoLoading && !photoError) setCurrent(version ?? null);
  }, [version, photoLoading, photoError, photoDenied]);
  async function refreshCleanup() {
    const generation = ++cleanupGeneration.current;
    try {
      const requests = await pendingPhotoCleanup(product.id);
      if (generation === cleanupGeneration.current) {
        setPendingCleanup(requests);
        setCleanupError(false);
        return requests;
      }
    } catch {
      if (generation === cleanupGeneration.current) setCleanupError(true);
    }
    return null;
  }
  useEffect(() => {
    let active = true;
    const generationRef = cleanupGeneration;
    const generation = ++generationRef.current;
    pendingPhotoCleanup(product.id).then(
      (requests) => {
        if (active && generation === cleanupGeneration.current) {
          setPendingCleanup(requests);
          setCleanupError(false);
        }
      },
      () => {
        if (active && generation === cleanupGeneration.current) setCleanupError(true);
      },
    );
    return () => {
      active = false;
      generationRef.current++;
    };
  }, [product.id]);
  const awaitingConflictRefresh =
    conflictRevision !== null &&
    (photoRevision <= conflictRevision || photoLoading || photoError || photoDenied);
  async function savePhoto() {
    if (
      !file ||
      operationBusy.current ||
      photoLoading ||
      photoError ||
      photoDenied ||
      awaitingConflictRefresh
    )
      return;
    operationBusy.current = true;
    setPending(true);
    setError(null);
    setMessage(null);
    try {
      if (!attempt.current)
        attempt.current = {
          productId: product.id,
          expected: current,
          requestId: crypto.randomUUID(),
          bytes: await preparePhoto(file),
        };
      const requestId = attempt.current.requestId;
      const next = await uploadPhoto(attempt.current);
      setCurrent(next.current);
      const requests = await refreshCleanup();
      // A failed discovery is not evidence that a known receipt has cleared.
      if (requests === null && next.cleanup === "pending")
        setPendingCleanup((previous) =>
          previous.includes(requestId) ? previous : [...previous, requestId],
        );
      setFile(null);
      attempt.current = null;
      setConflictRevision(null);
      onPhotoSaved();
      if (next.current !== requestId)
        setMessage(sourceMessage("Earlier photo saved; a newer photo is current."));
      else if (requests?.length === 0) setMessage(sourceMessage("Photo saved."));
      else if (requests === null && next.cleanup !== "pending")
        setMessage(sourceMessage("Photo saved. Cleanup status could not be checked."));
    } catch (caught) {
      if (caught instanceof PhotoUploadError && caught.status === 409) {
        // A conflict ends this attempt. Only an explicit save after a successful
        // authenticated version refresh may create a new request ID.
        attempt.current = null;
        setConflictRevision(photoRevision);
        onPhotoRetry();
        setError(
          sourceMessage(
            "Photo changed or the request conflicted. Review the current photo, then save again if you want to replace it.",
          ),
        );
      } else setError(sourceMessage(photoErrorKey(caught)));
    } finally {
      operationBusy.current = false;
      setPending(false);
    }
  }
  async function retryCleanup() {
    if (operationBusy.current || !pendingCleanup.length || photoDenied) return;
    operationBusy.current = true;
    setPending(true);
    setMessage(null);
    setError(null);
    try {
      const done = await retryPhotoCleanup(product.id, pendingCleanup[0]);
      const requests = await refreshCleanup();
      if (done && requests?.length === 0) setMessage(sourceMessage("Photo saved."));
      else if (!done && requests !== null)
        setError(
          sourceMessage(
            "Could not confirm previous photo cleanup. Try again if cleanup is still pending.",
          ),
        );
    } finally {
      operationBusy.current = false;
      setPending(false);
    }
  }
  async function retryCleanupStatus() {
    if (operationBusy.current || photoDenied) return;
    operationBusy.current = true;
    setPending(true);
    setMessage(null);
    try {
      await refreshCleanup();
    } finally {
      operationBusy.current = false;
      setPending(false);
    }
  }
  return (
    <Modal
      title={product.name}
      onClose={onClose}
      busy={pending}
      footer={
        <>
          <Button variant="secondary" onClick={onMovements} disabled={pending}>
            <History size={16} aria-hidden="true" />
            {t("Stock movements")}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={pending}>
            {t("Close")}
          </Button>
        </>
      }
    >
      {error && <Notice>{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      {cleanupError && (
        <div>
          <Notice tone="warning">
            {t("Photo cleanup status unavailable. Retry checking status.")}
          </Notice>
          <Button
            variant="secondary"
            disabled={pending || photoDenied}
            onClick={retryCleanupStatus}
          >
            {t("Retry cleanup status")}
          </Button>
        </div>
      )}
      {pendingCleanup.length > 0 && (
        <div>
          <Notice tone="warning">{t("Photo saved; previous photo cleanup pending.")}</Notice>
          <Button variant="secondary" disabled={pending || photoDenied} onClick={retryCleanup}>
            {t("Finish previous photo update")}
          </Button>
        </div>
      )}
      {(photoError || (current && imageFailure === JSON.stringify([current, photoRevision]))) && (
        <div role="status">
          <Notice tone="warning">
            {photoDenied
              ? t("Photo access changed. Refresh the page or sign in again.")
              : photoError
                ? t("Photo status unavailable. The displayed photo may be out of date.")
                : t("Photo could not be loaded.")}
          </Notice>
          {!photoDenied && (
            <Button variant="secondary" disabled={photoLoading} onClick={onPhotoRetry}>
              {t("Retry loading photo")}
            </Button>
          )}
        </div>
      )}
      <div className="product-card-image">
        <ProductPhoto
          productId={product.id}
          name={product.name}
          version={photoDenied ? null : current}
          retryToken={photoRevision}
          onPhotoError={(id, failedVersion) => {
            setImageFailure(JSON.stringify([failedVersion, photoRevision]));
            onPhotoError(id, failedVersion);
          }}
          size="card"
        />
      </div>
      <dl className="product-card-details">
        <div>
          <dt>{t("Category")}</dt>
          <dd>{product.category?.name || t("Uncategorized")}</dd>
        </div>
        <div>
          <dt>{t("SKU")}</dt>
          <dd dir="auto">{product.sku || "—"}</dd>
        </div>
        <div>
          <dt>{t("Barcode")}</dt>
          <dd dir="auto">{product.barcode || "—"}</dd>
        </div>
        <div>
          <dt>{t("Selling price")}</dt>
          <dd>{money(product.selling_price, shop.currency)}</dd>
        </div>
        <div>
          <dt>{t("Unit cost")}</dt>
          <dd>{unitCost(product.cost_price, shop.currency, t("Unavailable"))}</dd>
        </div>
        <div>
          <dt>{t("Stock on hand")}</dt>
          <dd>
            {quantity(product.current_stock)} {product.unit}
          </dd>
        </div>
        <div>
          <dt>{t("Low-stock alert at")}</dt>
          <dd>
            {quantity(product.low_stock_threshold)} {product.unit}
          </dd>
        </div>
        <div>
          <dt>{t("Status")}</dt>
          <dd>{product.is_active ? t("Active product") : t("Inactive")}</dd>
        </div>
      </dl>
      <PhotoField
        id={`${id}-photo`}
        disabled={pending || photoLoading || photoError || photoDenied || awaitingConflictRefresh}
        onChange={(selected) => {
          setFile(selected);
          attempt.current = null;
          setError(null);
          setMessage(null);
        }}
      />
      {file && (
        <Button
          onClick={savePhoto}
          pending={pending}
          disabled={photoLoading || photoError || photoDenied || awaitingConflictRefresh}
        >
          {t("Save photo")}
        </Button>
      )}
    </Modal>
  );
}
