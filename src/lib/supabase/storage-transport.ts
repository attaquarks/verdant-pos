import "server-only";
import { NodeHttpHandler } from "@smithy/node-http-handler";

/** Node's HTTP handler does not follow redirects. Fence every signed S3 request,
 * including SDK retries, and treat redirects as errors before the SDK sees them. */
export class PinnedStorageHandler extends NodeHttpHandler {
  constructor(private readonly origin: string) {
    super();
  }
  override async handle(
    request: Parameters<NodeHttpHandler["handle"]>[0],
    options?: Parameters<NodeHttpHandler["handle"]>[1],
  ) {
    try {
      const expected = new URL(this.origin);
      const badHost = Object.entries(request.headers).some(
        ([name, value]) => name.toLowerCase() === "host" && value !== expected.host,
      );
      if (
        request.protocol !== expected.protocol ||
        request.hostname !== expected.hostname ||
        request.port !== undefined ||
        request.username ||
        request.password ||
        request.fragment ||
        badHost
      )
        throw new Error();
      const result = await super.handle(request, options);
      if (result.response.statusCode >= 300 && result.response.statusCode < 400) {
        // Drain/destroy the streaming body rather than leaving the socket hanging.
        result.response.body?.destroy?.();
        throw new Error();
      }
      return result;
    } catch {
      throw new Error("Supabase storage request failed.");
    }
  }
}
