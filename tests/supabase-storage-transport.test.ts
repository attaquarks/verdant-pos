import { afterEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
vi.mock("server-only", () => ({}));
import { PinnedStorageHandler } from "../src/lib/supabase/storage-transport";

const origin = "https://abcdefghijklmnopqrst.supabase.co";
const request = () =>
  ({
    protocol: "https:",
    hostname: "abcdefghijklmnopqrst.supabase.co",
    method: "GET",
    path: "/storage/v1/s3/photo",
    headers: { host: "abcdefghijklmnopqrst.supabase.co", "x-amz-security-token": "synthetic" },
    query: {},
  }) as unknown as Parameters<NodeHttpHandler["handle"]>[0];
afterEach(() => vi.restoreAllMocks());
describe("signed user-token Storage S3 requests", () => {
  it("passes legitimate requests and preserves init", async () => {
    const spy = vi
      .spyOn(NodeHttpHandler.prototype, "handle")
      .mockResolvedValue({ response: { statusCode: 200, headers: {} } });
    const handler = new PinnedStorageHandler(origin);
    const req = request();
    const abortSignal = new AbortController().signal;
    await handler.handle(req, { abortSignal });
    expect(spy).toHaveBeenCalledWith(req, { abortSignal });
    handler.destroy();
  });
  it("accepts the actual signed AWS SDK request shape", async () => {
    const spy = vi.spyOn(NodeHttpHandler.prototype, "handle").mockResolvedValue({
      response: { statusCode: 200, headers: {}, body: Readable.from(["fixture"]) },
    });
    const handler = new PinnedStorageHandler(origin);
    const s3 = new S3Client({
      endpoint: `${origin}/storage/v1/s3`,
      region: "eu-west-3",
      forcePathStyle: true,
      requestHandler: handler,
      credentials: {
        accessKeyId: "fixture",
        secretAccessKey: "fixture",
        sessionToken: "synthetic",
      },
    });
    await s3.send(new GetObjectCommand({ Bucket: "fixture", Key: "object" }));
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0][0].headers["x-amz-security-token"]).toBe("synthetic");
    s3.destroy();
  });
  it.each([307, 308])("rejects %s before the SDK can follow a redirect", async (statusCode) => {
    const destroy = vi.fn();
    const spy = vi.spyOn(NodeHttpHandler.prototype, "handle").mockResolvedValue({
      response: { statusCode, headers: { location: "https://evil.example" }, body: { destroy } },
    });
    const handler = new PinnedStorageHandler(origin);
    await expect(handler.handle(request())).rejects.toThrow(/^Supabase storage request failed\.$/);
    expect(spy).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    handler.destroy();
  });
  it("does not transmit to a different host, port or spoofed Host", async () => {
    const spy = vi.spyOn(NodeHttpHandler.prototype, "handle");
    const handler = new PinnedStorageHandler(origin);
    for (const patch of [
      { hostname: "other.supabase.co" },
      { port: 444 },
      { headers: { Host: "evil.example" } },
      { headers: { host: "abcdefghijklmnopqrst.supabase.co", Host: "evil.example" } },
      { protocol: "http:" },
      { username: "secret" },
    ]) {
      await expect(
        handler.handle({ ...request(), ...patch } as unknown as Parameters<
          NodeHttpHandler["handle"]
        >[0]),
      ).rejects.toThrow(/^Supabase storage request failed\.$/);
    }
    expect(spy).not.toHaveBeenCalled();
    handler.destroy();
  });
});
