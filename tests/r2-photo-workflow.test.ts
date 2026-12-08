import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
vi.mock("server-only", () => ({}));
import { AppError } from "../src/lib/errors";
import { normalizePhoto } from "../src/lib/product-photos";
import {
  uploadR2Photo,
  type PhotoOperation,
  type PhotoReceipt,
  type PhotoReservation,
  type PhotoWorkflowAdapter,
} from "../src/lib/r2-photo-workflow";

const shop = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const product = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const actor = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const first = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const second = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
let png: Buffer;
let otherPng: Buffer;

// This in-process adapter exercises coordination only. It is not an RLS,
// PostgreSQL, distributed concurrency, session-revocation or security test.
class FakeAdapter implements PhotoWorkflowAdapter {
  active = true;
  current: string | null = null;
  ops = new Map<string, { operation: PhotoOperation; receipt?: PhotoReceipt }>();
  authorize = vi.fn(async () => {
    if (!this.active) throw new AppError("revoked", 403);
    return { actor, shop };
  });
  reserve = vi.fn(async (op: PhotoOperation): Promise<PhotoReservation> => {
    const previous = this.ops.get(op.request);
    if (previous && JSON.stringify(previous.operation) !== JSON.stringify(op))
      throw new AppError("conflict", 409);
    if (previous?.receipt) return { state: "committed", receipt: previous.receipt };
    if (this.current !== op.expected) throw new AppError("stale", 409);
    if (!previous) this.ops.set(op.request, { operation: op });
    return { state: "pending" };
  });
  preflight = vi.fn(async () => {});
  abandon = vi.fn(async (_op: PhotoOperation, _attempt: string) => {});
  fenceRegistration = vi.fn(
    async (_op: PhotoOperation, _attempt: string): Promise<"fenced"> => "fenced",
  );
  attempts = new Set<string>();
  beginAttempt = vi.fn(async (_op: PhotoOperation, attempt: string) => {
    if (this.attempts.has(attempt)) throw new AppError("duplicate attempt", 409);
    this.attempts.add(attempt);
  });
  finalize = vi.fn(async (op: PhotoOperation, attempt: string) => {
    if (!this.attempts.has(attempt)) throw new AppError("unknown attempt", 409);
    if (!this.active) throw new AppError("revoked", 403);
    const record = this.ops.get(op.request);
    if (!record || JSON.stringify(record.operation) !== JSON.stringify(op))
      throw new AppError("unknown", 409);
    if (record.receipt) return record.receipt;
    if (this.current !== op.expected) throw new AppError("stale", 409);
    this.current = op.request;
    record.receipt = { product: op.product, version: op.request };
    return record.receipt;
  });
}
const read = async () => normalizePhoto(png, "image/png");
const input = (request = first, expected: string | null = null, body = png) => ({
  shop,
  product,
  request,
  expected,
  mime: "image/png",
  body,
});
beforeEach(async () => {
  png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  otherPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
});

describe("R2 coordinator with synthetic adapter", () => {
  it("normalizes and fingerprints bytes before upload; rechecks the session before commit", async () => {
    const adapter = new FakeAdapter();
    const write = vi.fn(async () => {});
    expect(await uploadR2Photo(input(), adapter, write, read)).toEqual({ product, version: first });
    expect(adapter.authorize).toHaveBeenCalledTimes(2);
    const op = adapter.reserve.mock.calls[0][0];
    expect(op).toMatchObject({ actor, shop, product, request: first, expected: null });
    expect(op.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(op.size).toBeGreaterThan(0);
    expect(adapter.finalize).toHaveBeenCalledWith(op, expect.any(String));
    expect(write).toHaveBeenCalledOnce();
  });
  it("does not write or publish cross-shop or malformed content", async () => {
    const adapter = new FakeAdapter();
    const write = vi.fn(async () => {});
    await expect(
      uploadR2Photo({ ...input(), shop: second }, adapter, write, read),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      uploadR2Photo(input(first, null, Buffer.from("bad")), adapter, write, read),
    ).rejects.toMatchObject({ status: 415 });
    expect(write).not.toHaveBeenCalled();
    expect(adapter.finalize).not.toHaveBeenCalled();
  });
  it("does not finalize after revocation between upload and commit", async () => {
    const adapter = new FakeAdapter();
    const write = vi.fn(async () => {
      adapter.active = false;
    });
    await expect(uploadR2Photo(input(), adapter, write, read)).rejects.toMatchObject({
      status: 403,
    });
    expect(adapter.current).toBeNull();
    expect(adapter.finalize).not.toHaveBeenCalled();
  });
  it("retries a failed upload without finalizing early", async () => {
    const adapter = new FakeAdapter();
    const write = vi
      .fn()
      .mockRejectedValueOnce(new AppError("uncertain", 503))
      .mockResolvedValue(undefined);
    await expect(uploadR2Photo(input(), adapter, write, read)).rejects.toMatchObject({
      status: 503,
    });
    expect(adapter.finalize).not.toHaveBeenCalled();
    expect(adapter.abandon).toHaveBeenCalledOnce();
    expect(adapter.fenceRegistration).not.toHaveBeenCalled();
    expect(await uploadR2Photo(input(), adapter, write, read)).toEqual({ product, version: first });
    expect(adapter.beginAttempt).toHaveBeenCalledTimes(2);
    const keys = write.mock.calls.map((args) => args[0].version);
    expect(new Set(keys).size).toBe(2);
    expect(adapter.finalize.mock.calls[0][1]).toBe(keys[1]);
  });
  it("never finalizes when read-back verification fails", async () => {
    const adapter = new FakeAdapter();
    const write = vi.fn(async () => {});
    await expect(
      uploadR2Photo(input(), adapter, write, async () => Buffer.from("mismatch")),
    ).rejects.toMatchObject({ status: 503 });
    expect(adapter.finalize).not.toHaveBeenCalled();
    expect(adapter.abandon).toHaveBeenCalledOnce();
    expect(adapter.current).toBeNull();
  });
  it("does not issue a PUT if attempt registration has an unknown outcome", async () => {
    const adapter = new FakeAdapter();
    adapter.beginAttempt = vi.fn(async () => {
      throw new AppError("unknown", 503);
    });
    const write = vi.fn(async () => {});
    await expect(uploadR2Photo(input(), adapter, write, read)).rejects.toMatchObject({
      status: 503,
    });
    expect(write).not.toHaveBeenCalled();
    expect(adapter.finalize).not.toHaveBeenCalled();
    expect(adapter.abandon).not.toHaveBeenCalled();
    expect(adapter.fenceRegistration).toHaveBeenCalledOnce();
    expect(adapter.fenceRegistration.mock.calls[0][1]).toBe(adapter.beginAttempt.mock.calls[0][1]);
  });
  it("does not retry a lost fence response or launch PUT and reports unknown", async () => {
    const adapter = new FakeAdapter();
    adapter.beginAttempt.mockRejectedValue(new AppError("registration timeout", 503));
    adapter.fenceRegistration.mockRejectedValue(new AppError("fence timeout", 503));
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const write = vi.fn(async () => {});
    try {
      await expect(uploadR2Photo(input(), adapter, write, read)).rejects.toMatchObject({
        status: 503,
      });
      expect(adapter.fenceRegistration).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(
        "r2_registration_fence",
        expect.objectContaining({ status: "unknown", request: first }),
      );
      expect(write).not.toHaveBeenCalled();
      expect(adapter.abandon).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
  it("resolves an ambiguous commit by retrying the durable original receipt", async () => {
    const adapter = new FakeAdapter();
    const actualFinalize = adapter.finalize;
    adapter.finalize = vi.fn(async (op: PhotoOperation, attempt: string) => {
      await actualFinalize(op, attempt);
      throw new AppError("response lost", 503);
    });
    const write = vi.fn(async () => {});
    await expect(uploadR2Photo(input(), adapter, write, read)).rejects.toMatchObject({
      status: 503,
    });
    expect(adapter.current).toBe(first);
    expect(await uploadR2Photo(input(), adapter, write, read)).toEqual({ product, version: first });
    expect(write).toHaveBeenCalledOnce();
  });
  it("only commits one of two synthetic stale-version competitors", async () => {
    const adapter = new FakeAdapter();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    const write = vi.fn(async () => {
      writes++;
      if (writes === 2) release();
      await gate;
    });
    const results = await Promise.allSettled([
      uploadR2Photo(input(), adapter, write, read),
      uploadR2Photo(input(second), adapter, write, read),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect([first, second]).toContain(adapter.current);
  });
  it("does not resurface an old photo when a committed request is retried", async () => {
    const adapter = new FakeAdapter();
    const write = vi.fn(async () => {});
    await uploadR2Photo(input(), adapter, write, read);
    await uploadR2Photo(input(second, first), adapter, write, read);
    expect(await uploadR2Photo(input(), adapter, write, read)).toEqual({ product, version: first });
    expect(adapter.current).toBe(second);
    expect(write).toHaveBeenCalledTimes(2);
    await expect(
      uploadR2Photo(input(first, null, otherPng), adapter, write, read),
    ).rejects.toMatchObject({ status: 409 });
  });
});
