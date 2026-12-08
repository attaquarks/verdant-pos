import { afterEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
vi.mock("server-only", () => ({}));
import { PinnedR2Handler } from "../src/lib/r2-storage-transport";

const host = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com";
const origin = `https://${host}`;
const request = () =>
  ({
    protocol: "https:",
    hostname: host,
    method: "GET",
    path: "/bucket/object",
    headers: { host },
    query: {},
  }) as unknown as Parameters<NodeHttpHandler["handle"]>[0];
afterEach(() => vi.restoreAllMocks());
describe("signed R2 transport", () => {
  it("accepts an actual SDK signed request to the approved origin", async () => {
    const spy = vi.spyOn(NodeHttpHandler.prototype, "handle").mockResolvedValue({
      response: { statusCode: 200, headers: {}, body: Readable.from(["fixture"]) },
    });
    const s3 = new S3Client({
      endpoint: origin,
      region: "auto",
      forcePathStyle: true,
      requestHandler: new PinnedR2Handler(origin),
      credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
    });
    await s3.send(new GetObjectCommand({ Bucket: "fixture", Key: "object" }));
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0][0].headers.authorization).toBeTruthy();
    s3.destroy();
  });
  it.each([301, 302, 307, 308])(
    "rejects redirect %s before the SDK receives it",
    async (statusCode) => {
      const destroy = vi.fn();
      const spy = vi.spyOn(NodeHttpHandler.prototype, "handle").mockResolvedValue({
        response: { statusCode, headers: { location: "https://other.example" }, body: { destroy } },
      });
      const handler = new PinnedR2Handler(origin);
      await expect(handler.handle(request())).rejects.toThrow(/^R2 storage request failed\.$/);
      expect(spy).toHaveBeenCalledOnce();
      expect(destroy).toHaveBeenCalledOnce();
      handler.destroy();
    },
  );
  it("rejects host, protocol, port and duplicate Host changes before transmission", async () => {
    const spy = vi.spyOn(NodeHttpHandler.prototype, "handle");
    const handler = new PinnedR2Handler(origin);
    for (const patch of [
      { hostname: "other.example" },
      { port: 444 },
      { protocol: "http:" },
      { username: "secret" },
      { headers: { host, Host: "other.example" } },
    ]) {
      await expect(
        handler.handle({ ...request(), ...patch } as unknown as Parameters<
          NodeHttpHandler["handle"]
        >[0]),
      ).rejects.toThrow(/^R2 storage request failed\.$/);
    }
    expect(spy).not.toHaveBeenCalled();
    handler.destroy();
  });
  it("supports only the configured local fixture port", async () => {
    const spy = vi
      .spyOn(NodeHttpHandler.prototype, "handle")
      .mockResolvedValue({ response: { statusCode: 200, headers: {} } });
    const handler = new PinnedR2Handler("http://127.0.0.1:54321");
    const req = {
      ...request(),
      protocol: "http:",
      hostname: "127.0.0.1",
      port: 54321,
      headers: { host: "127.0.0.1:54321" },
    };
    await handler.handle(req as unknown as Parameters<NodeHttpHandler["handle"]>[0]);
    expect(spy).toHaveBeenCalledOnce();
    handler.destroy();
  });
});
