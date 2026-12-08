import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({
  requireApiContext: vi.fn(),
  authorize: vi.fn(),
  preflight: vi.fn(),
  reserve: vi.fn(),
  beginAttempt: vi.fn(),
  currentAttempt: vi.fn(),
  finalize: vi.fn(),
  abandon: vi.fn(),
  cleanup: vi.fn(),
  write: vi.fn(),
  read: vi.fn(),
  photoResult: null as unknown,
  listResult: null as unknown,
}));
vi.mock("@/lib/auth", () => ({ requireApiContext: m.requireApiContext }));
vi.mock("@/lib/r2-photo-objects", () => ({ putR2Photo: m.write, readR2Photo: m.read }));
vi.mock("@/lib/r2-photo-adapter", () => ({
  R2PhotoAdapter: class {
    authorize = m.authorize;
    preflight = m.preflight;
    reserve = m.reserve;
    beginAttempt = m.beginAttempt;
    currentAttempt = m.currentAttempt;
    finalize = m.finalize;
    abandon = m.abandon;
    cleanup = m.cleanup;
  },
}));
import { GET, POST, PUT } from "../src/app/api/products/[id]/photo/route";
import { GET as versions } from "../src/app/api/products/photo-versions/route";
import { AppError } from "../src/lib/errors";
import { normalizePhoto, PHOTO_MAX_BYTES } from "../src/lib/product-photos";

const shop = "10000000-0000-4000-8000-000000000001";
const actor = "10000000-0000-4000-8000-000000000002";
const product = "20000000-0000-4000-8000-000000000002";
const requestId = "30000000-0000-4000-8000-000000000003";
const version = "40000000-0000-4000-8000-000000000004";
const attempt = "50000000-0000-4000-8000-000000000005";
let png: Buffer, webp: Buffer;
const ctx = (id = product) => ({ params: Promise.resolve({ id }) });
function request(body: Buffer, headers: Record<string, string> = {}) {
  return new Request(`https://shop.example/api/products/${product}/photo`, {
    method: "PUT",
    headers: {
      origin: "https://shop.example",
      "content-type": "image/png",
      "x-photo-request-id": requestId,
      "x-photo-expected-version": "none",
      ...headers,
    },
    body: new Uint8Array(body),
  });
}
const get = () => new Request(`https://shop.example/api/products/${product}/photo`);
function chain() {
  const q = {
    select: () => q,
    eq: () => q,
    maybeSingle: async () => m.photoResult,
    in: async () => m.listResult,
  };
  return q;
}
beforeAll(async () => {
  png = await sharp({ create: { width: 12, height: 12, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  webp = await normalizePhoto(png, "image/png");
});
beforeEach(() => {
  vi.stubEnv("APP_URL", "https://shop.example");
  m.photoResult = { data: { version }, error: null };
  m.listResult = { data: [{ product_id: product, version }], error: null };
  m.requireApiContext
    .mockReset()
    .mockResolvedValue({ user: { id: actor }, shop: { id: shop }, supabase: { from: chain } });
  m.authorize.mockReset().mockResolvedValue({ actor, shop });
  m.preflight.mockReset().mockResolvedValue(undefined);
  m.reserve.mockReset().mockResolvedValue({ state: "pending" });
  m.beginAttempt.mockReset().mockResolvedValue(undefined);
  m.currentAttempt.mockReset().mockResolvedValue(attempt);
  m.finalize
    .mockReset()
    .mockImplementation(async (op) => ({ product: op.product, version: op.request }));
  m.abandon.mockReset().mockResolvedValue(undefined);
  m.cleanup.mockReset().mockResolvedValue("none");
  m.write.mockReset().mockResolvedValue(undefined);
  m.read.mockReset().mockResolvedValue(webp);
});
afterEach(() => vi.unstubAllEnvs());

describe("R2 product photo API", () => {
  it("normalizes, verifies, commits only this generated attempt and returns the current version separately", async () => {
    const response = await PUT(request(png, { "x-photo-expected-version": version }), ctx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      product_id: product,
      version: requestId,
      current_version: version,
      cleanup: "none",
    });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const [identity, bytes] = m.write.mock.calls[0];
    expect(identity.version).not.toBe(requestId);
    expect(bytes.equals(webp)).toBe(true);
    expect(m.finalize.mock.calls[0][1]).toBe(identity.version);
    expect(m.beginAttempt.mock.calls[0][1]).toBe(identity.version);
  });
  it("rejects origin, identifiers, MIME mismatch, oversized and malformed bodies before writes", async () => {
    expect((await PUT(request(png, { origin: "https://evil.example" }), ctx())).status).toBe(403);
    expect((await PUT(request(png, { "x-photo-request-id": "bad" }), ctx())).status).toBe(400);
    expect((await PUT(request(png, { "content-type": "image/jpeg" }), ctx())).status).toBe(415);
    expect((await PUT(request(Buffer.from("garbage")), ctx())).status).toBe(415);
    expect((await PUT(request(Buffer.alloc(PHOTO_MAX_BYTES + 1)), ctx())).status).toBe(413);
    expect(m.write).not.toHaveBeenCalled();
  });
  it("bounds decoded pixel count and aborts a stalled request body", async () => {
    const bomb = await sharp({
      create: { width: 4200, height: 4000, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    expect((await PUT(request(bomb), ctx())).status).toBe(400);
    vi.useFakeTimers();
    try {
      const body = new ReadableStream<Uint8Array>({ start() {} });
      const stalled = new Request(`https://shop.example/api/products/${product}/photo`, {
        method: "PUT",
        body,
        duplex: "half",
        headers: {
          origin: "https://shop.example",
          "content-type": "image/png",
          "x-photo-request-id": requestId,
          "x-photo-expected-version": "none",
        },
      } as RequestInit);
      const response = PUT(stalled, ctx());
      await vi.advanceTimersByTimeAsync(10001);
      expect((await response).status).toBe(408);
      expect(m.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not finalize and abandons after an uncertain PUT or failed verification", async () => {
    m.write.mockRejectedValueOnce(new AppError("unavailable", 503));
    expect((await PUT(request(png), ctx())).status).toBe(503);
    expect(m.abandon).toHaveBeenCalledOnce();
    expect(m.finalize).not.toHaveBeenCalled();
    m.read.mockResolvedValueOnce(Buffer.from("bad"));
    expect((await PUT(request(png), ctx())).status).toBe(503);
    expect(m.abandon).toHaveBeenCalledTimes(2);
    expect(m.finalize).not.toHaveBeenCalled();
  });
  it("treats cleanup failure as pending without undoing the committed product", async () => {
    m.cleanup.mockRejectedValueOnce(new Error("private provider details"));
    const response = await PUT(request(png), ctx());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cleanup: "pending", version: requestId });
  });
  it("retries cleanup using only the original request and route product", async () => {
    m.cleanup.mockResolvedValueOnce("accepted");
    const response = await POST(
      new Request(`https://shop.example/api/products/${product}/photo`, {
        method: "POST",
        headers: { origin: "https://shop.example", "x-photo-request-id": requestId },
      }),
      ctx(),
    );
    expect(await response.json()).toEqual({ ok: true, cleanup: "accepted" });
    expect(m.cleanup).toHaveBeenCalledWith(product, requestId);
    expect(m.write).not.toHaveBeenCalled();
  });
  it("protects and safely decodes display bytes, checks access twice and rejects malformed objects", async () => {
    const response = await GET(get(), ctx());
    expect(response.status).toBe(200);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(m.authorize).toHaveBeenCalledTimes(2);
    m.read.mockResolvedValueOnce(Buffer.from("not an image"));
    expect((await GET(get(), ctx())).status).toBe(404);
  });
  it("blocks revoked users and returns no bytes if access is revoked during read", async () => {
    m.requireApiContext.mockRejectedValueOnce(new AppError("revoked", 403));
    expect((await GET(get(), ctx())).status).toBe(403);
    m.authorize
      .mockResolvedValueOnce({ actor, shop })
      .mockRejectedValueOnce(new AppError("revoked", 403));
    expect((await GET(get(), ctx())).status).toBe(403);
  });
  it("withholds bytes if the physical pair changed while reading", async () => {
    m.currentAttempt.mockResolvedValueOnce(attempt).mockResolvedValueOnce(requestId);
    const response = await GET(get(), ctx());
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toContain("image/webp");
    expect(await response.text()).not.toContain(attempt);
  });
  it("withholds bytes when the logical version changes during read", async () => {
    m.read.mockImplementationOnce(async () => {
      m.photoResult = { data: { version: requestId }, error: null };
      return webp;
    });
    const response = await GET(get(), ctx());
    expect(response.status).toBe(409);
    expect(m.currentAttempt).toHaveBeenCalledTimes(1);
    expect(await response.text()).not.toContain(attempt);
  });
  it("enforces the requested logical version before and after a slow object read", async () => {
    const requested = (v: string) =>
      new Request(`https://shop.example/api/products/${product}/photo?v=${v}`);
    const stale = await GET(requested(requestId), ctx());
    expect(stale.status).toBe(409);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect(m.read).not.toHaveBeenCalled();
    expect((await GET(requested("invalid"), ctx())).status).toBe(400);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    m.read.mockImplementationOnce(async () => {
      started();
      await gate;
      return webp;
    });
    const pending = GET(requested(version), ctx());
    await reading;
    m.photoResult = { data: { version: requestId }, error: null };
    release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(response.headers.get("content-type")).not.toContain("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await GET(requested(requestId), ctx())).status).toBe(200);
    expect((await GET(get(), ctx())).status).toBe(200);
  });
  it("offers bounded RLS metadata version lookup", async () => {
    const response = await versions(
      new Request(`https://shop.example/api/products/photo-versions?ids=${product}`),
    );
    expect(await response.json()).toEqual({
      userId: actor,
      shopId: shop,
      photos: [{ product_id: product, version }],
    });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (await versions(new Request("https://shop.example/api/products/photo-versions?ids=bad")))
        .status,
    ).toBe(400);
  });
});
