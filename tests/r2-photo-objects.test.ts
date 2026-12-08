import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { putR2Photo, readR2Photo } from "../src/lib/r2-photo-objects";

const id = {
  shop: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  product: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  version: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const objects = new Map<string, Buffer>();
const calls: {
  method: string;
  url: string;
  conditional: string | undefined;
  contentType: string | undefined;
}[] = [];
let server: Server;
let origin: string;
let failPut = false;
let commitThenFail = false;
let holdFirst: Promise<void> | undefined;
let firstArrived: (() => void) | undefined;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const key = new URL(req.url || "/", "http://mock.invalid").pathname;
    calls.push({
      method: req.method || "",
      url: key,
      conditional: req.headers["if-none-match"],
      contentType: req.headers["content-type"],
    });
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      if (holdFirst) {
        const held = holdFirst;
        holdFirst = undefined;
        firstArrived?.();
        await held;
      }
      if (commitThenFail) {
        commitThenFail = false;
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(503);
        res.end();
        return;
      }
      if (failPut) {
        res.writeHead(503);
        res.end();
        return;
      }
      if (objects.has(key)) {
        res.writeHead(412, { "content-type": "application/xml" });
        res.end("<Error><Code>PreconditionFailed</Code></Error>");
        return;
      }
      if (req.headers["if-none-match"] !== "*") {
        res.writeHead(400);
        res.end();
        return;
      }
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200, { ETag: '"abc"' });
      res.end();
      return;
    }
    if (req.method === "GET") {
      const value = objects.get(key);
      if (!value) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-length": value.length });
      res.end(value);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listener");
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("R2_ENDPOINT", origin);
  vi.stubEnv("R2_APPROVED_ENDPOINT", origin);
  vi.stubEnv("R2_BUCKET", "synthetic-private-bucket");
  vi.stubEnv("R2_APPROVED_BUCKET", "synthetic-private-bucket");
  vi.stubEnv("R2_ACCESS_KEY_ID", "synthetic-access");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", "synthetic-secret");
  objects.clear();
  calls.length = 0;
  failPut = false;
  commitThenFail = false;
  holdFirst = undefined;
  firstArrived = undefined;
});

describe("private R2 object primitives using loopback S3 mock", () => {
  it("uses origin + separate bucket, conditional create, and bounded read", async () => {
    const bytes = Buffer.from("synthetic-webp");
    await putR2Photo(id, bytes);
    expect(calls[0]).toEqual({
      method: "PUT",
      url: `/synthetic-private-bucket/${id.shop}/${id.product}/${id.version}`,
      conditional: "*",
      contentType: "image/webp",
    });
    expect(await readR2Photo(id)).toEqual(bytes);
  });
  it("does not retry a conditional failure or adopt an existing key", async () => {
    objects.set(
      `/synthetic-private-bucket/${id.shop}/${id.product}/${id.version}`,
      Buffer.from("one"),
    );
    await expect(putR2Photo(id, Buffer.from("one"))).rejects.toMatchObject({ status: 503 });
    expect(calls.map((call) => call.method)).toEqual(["PUT"]);
    expect(await readR2Photo(id)).toEqual(Buffer.from("one"));
  });
  it("does not retry an ambiguous write and requires a new physical key", async () => {
    commitThenFail = true;
    const bytes = Buffer.from("unchanged");
    await expect(putR2Photo(id, bytes)).rejects.toMatchObject({ status: 503 });
    expect(calls.map((call) => call.method)).toEqual(["PUT"]);
    const retry = { ...id, version: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" };
    await putR2Photo(retry, bytes);
    expect(await readR2Photo(retry)).toEqual(bytes);
    expect(objects.size).toBe(2); // uncertain original may remain as an orphan
  });
  it("does not delete on a failed put and rejects oversized data before network", async () => {
    failPut = true;
    await expect(putR2Photo(id, Buffer.from("x"))).rejects.toMatchObject({ status: 503 });
    expect(calls.every((call) => call.method !== "DELETE")).toBe(true);
    const before = calls.length;
    await expect(putR2Photo(id, Buffer.alloc(2 * 1024 * 1024 + 1))).rejects.toMatchObject({
      status: 413,
    });
    expect(calls).toHaveLength(before);
  });
  it("a late abandoned attempt cannot recreate a deleted winning attempt", async () => {
    let release!: () => void;
    holdFirst = new Promise<void>((resolve) => {
      release = resolve;
    });
    const arrived = new Promise<void>((resolve) => {
      firstArrived = resolve;
    });
    const delayed = putR2Photo(id, Buffer.from("same"));
    await arrived;
    const winner = { ...id, version: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" };
    await putR2Photo(winner, Buffer.from("same"));
    const path = `/synthetic-private-bucket/${winner.shop}/${winner.product}/${winner.version}`;
    expect(objects.delete(path)).toBe(true); // fixture-only cleanup
    release();
    await delayed;
    expect(objects.has(path)).toBe(false);
    expect(objects.size).toBe(1); // abandoned attempt may land late
  });
  it("fails closed if either independently approved bucket or endpoint differs", async () => {
    vi.stubEnv("R2_APPROVED_BUCKET", "another-bucket");
    await expect(readR2Photo(id)).rejects.toMatchObject({ status: 503 });
    vi.stubEnv("R2_APPROVED_BUCKET", "synthetic-private-bucket");
    vi.stubEnv("R2_APPROVED_ENDPOINT", "https://different.example.test");
    await expect(readR2Photo(id)).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(0);
  });
  it("rejects a bucket URL or non-R2 host instead of leaking signing credentials", async () => {
    vi.stubEnv("R2_ENDPOINT", `${origin}/synthetic-private-bucket`);
    vi.stubEnv("R2_APPROVED_ENDPOINT", `${origin}/synthetic-private-bucket`);
    await expect(readR2Photo(id)).rejects.toMatchObject({ status: 503 });
    vi.stubEnv("R2_ENDPOINT", "https://example.com");
    vi.stubEnv("R2_APPROVED_ENDPOINT", "https://example.com");
    await expect(readR2Photo(id)).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(0);
  });
});
