import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/r2-photo-objects", () => ({
  assertR2PhotoConfig: vi.fn(),
  putR2Photo: vi.fn(),
  readR2Photo: vi.fn(),
}));
vi.mock("@/lib/supabase/server-config", () => ({
  getServerSupabaseConfig: () => ({ url: "https://fixture.supabase.co", key: "fixture-key" }),
}));
import { R2PhotoAdapter } from "../src/lib/r2-photo-adapter";
import { uploadR2Photo } from "../src/lib/r2-photo-workflow";

const origin = "https://fixture.supabase.co";
const shopA = "10000000-0000-4000-8000-000000000001";
const shopB = "10000000-0000-4000-8000-000000000002";
const actorA = "10000000-0000-4000-8000-000000000003";
const actorB = "10000000-0000-4000-8000-000000000004";
const product = "10000000-0000-4000-8000-000000000005";
const request = "10000000-0000-4000-8000-000000000006";
const machineId = "10000000-0000-4000-8000-000000000008";
const bodySecret = "synthetic-response-secret-must-not-be-logged";
let testGeneration = 0;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function user(actor: string, shop: string) {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({ data: { shop_id: shop }, error: null }),
  };
  return {
    auth: { getUser: async () => ({ data: { user: { id: actor } }, error: null }) },
    from: () => chain,
    rpc: vi.fn(async () => ({ data: { state: "pending" }, error: null })),
  } as unknown as SupabaseClient;
}
function adapter(actor: string, shop: string) {
  return new R2PhotoAdapter(user(actor, shop), shop);
}
function setupFetch() {
  const calls: { name: string; args: Record<string, string> }[] = [];
  let logins = 0;
  let denial: { status: number; body: string } | null = null;
  let registration401 = false;
  let finalize401 = false;
  let unavailableAuth = false;
  let denyShopARegistration = false;
  const fake: typeof fetch = vi.fn(async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === "/auth/v1/token") {
      logins++;
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const token = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: machineId, role: "authenticated", exp: expires })).toString("base64url")}.x`;
      return Response.json({
        access_token: token,
        refresh_token: "synthetic-refresh-secret",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: expires,
        user: { id: machineId },
      });
    }
    if (url.pathname === "/auth/v1/user") {
      if (unavailableAuth) return Response.json({ code: "unexpected_failure" }, { status: 503 });
      return Response.json({ id: machineId });
    }
    if (!url.pathname.startsWith("/rest/v1/rpc/")) throw new Error("unexpected fixture request");
    const name = url.pathname.split("/").pop()!;
    const args = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
    calls.push({ name, args });
    if (name === "r2_photo_current_for_actor" && args.p_shop_id === shopA && denial)
      return new Response(denial.body, {
        status: denial.status,
        headers: { "content-type": "application/json" },
      });
    if (name === "begin_r2_photo_attempt" && registration401)
      return Response.json({ code: "PGRST301", message: bodySecret }, { status: 401 });
    if (name === "begin_r2_photo_attempt" && denyShopARegistration && args.p_shop_id === shopA)
      return Response.json({ code: "42501", message: bodySecret }, { status: 403 });
    if (name === "begin_r2_photo_attempt")
      return Response.json({
        attempt: args.p_attempt_id,
        key: `${args.p_shop_id}/${args.p_product_id}/${args.p_attempt_id}`,
      });
    if (name === "finalize_r2_photo" && finalize401)
      return Response.json({ code: "PGRST301", message: bodySecret }, { status: 401 });
    if (name === "finalize_r2_photo") return Response.json({ product, version: request });
    if (name === "abandon_r2_photo_attempt") return Response.json({ state: "abandoned" });
    if (name === "fence_r2_photo_registration")
      return Response.json({ state: "fenced", attempt: args.p_attempt_id });
    if (name === "r2_photo_current_for_actor")
      return Response.json({
        shop: args.p_shop_id,
        product,
        version: request,
        attempt: "10000000-0000-4000-8000-000000000007",
        key: `${args.p_shop_id}/${product}/10000000-0000-4000-8000-000000000007`,
      });
    throw new Error("unexpected fixture RPC");
  });
  vi.stubGlobal("fetch", fake);
  return {
    calls,
    get logins() {
      return logins;
    },
    deny: (status: number, body: string) => {
      denial = { status, body };
    },
    registration401: () => {
      registration401 = true;
    },
    unavailableAuth: () => {
      unavailableAuth = true;
    },
    finalize401: () => {
      finalize401 = true;
    },
    denyShopARegistration: () => {
      denyShopARegistration = true;
    },
  };
}
async function upload(
  a: R2PhotoAdapter,
  write: (id: { shop: string; product: string; version: string }, bytes: Buffer) => Promise<void>,
  shop = shopB,
) {
  const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: "#999999" } })
    .png()
    .toBuffer();
  let stored = Buffer.alloc(0);
  return uploadR2Photo(
    { shop, product, request, expected: null, mime: "image/png", body: image },
    a,
    async (id, bytes) => {
      stored = Buffer.from(bytes);
      await write(id, bytes);
    },
    async () => stored,
  );
}
beforeEach(() => {
  testGeneration++;
  vi.stubEnv("R2_MACHINE_EMAIL", "machine@fixture.test");
  vi.stubEnv("R2_MACHINE_PASSWORD", `synthetic-machine-secret-${testGeneration}`);
  vi.stubEnv("R2_MACHINE_USER_ID", machineId);
  vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", origin);
  vi.stubEnv("R2_OPERATOR_CONFIG_CONFIRMED", "yes");
  vi.stubEnv("R2_EXCLUSIVE_WRITER_CONFIRMED", "yes");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("isolated cross-shop errors with the real PostgREST SDK and workflow", () => {
  it.each(["finalize", "abandon"])(
    "retains B's client after A 403/42501 while B reaches %s",
    async (outcome) => {
      const logs = ["log", "info", "warn", "error"].map((level) =>
        vi.spyOn(console, level as "log" | "info" | "warn" | "error").mockImplementation(() => {}),
      );
      const f = setupFetch();
      f.deny(403, JSON.stringify({ code: "42501", message: bodySecret }));
      const entered = deferred<void>();
      const release = deferred<void>();
      const put = vi.fn(async () => {
        entered.resolve();
        await release.promise;
        if (outcome === "abandon") throw new Error("synthetic PUT failure");
      });
      const task = upload(adapter(actorB, shopB), put);
      // Attach a handler before releasing the barrier for rejection cases.
      const settled = task.then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      await entered.promise;
      expect(f.calls.map((x) => x.name)).toEqual(["begin_r2_photo_attempt"]);
      await expect(adapter(actorA, shopA).currentAttempt(product, request)).rejects.toMatchObject({
        status: 403,
        message: "Shop access is no longer available.",
      });
      release.resolve();
      const result = await settled;
      if (outcome === "finalize")
        expect(result).toMatchObject({ value: { product, version: request } });
      else expect(result).toHaveProperty("error");
      expect(put).toHaveBeenCalledOnce();
      expect(f.calls.map((x) => x.name)).toEqual([
        "begin_r2_photo_attempt",
        "r2_photo_current_for_actor",
        outcome === "finalize" ? "finalize_r2_photo" : "abandon_r2_photo_attempt",
      ]);
      expect(f.logins).toBe(1);
      expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain(bodySecret);
      expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain(
        "synthetic-refresh-secret",
      );
      expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain(
        "synthetic-machine-secret",
      );
    },
  );
  it("fences A's denied registration without a PUT while B's upload safely finalizes", async () => {
    const f = setupFetch();
    f.denyShopARegistration();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const entered = deferred<void>();
    const release = deferred<void>();
    const putB = vi.fn(async () => {
      entered.resolve();
      await release.promise;
    });
    const task = upload(adapter(actorB, shopB), putB);
    await entered.promise;
    const putA = vi.fn(async () => {});
    await expect(upload(adapter(actorA, shopA), putA, shopA)).rejects.toMatchObject({
      status: 403,
    });
    expect(putA).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      "r2_registration_fence",
      expect.objectContaining({ status: "fenced" }),
    );
    release.resolve();
    await expect(task).resolves.toMatchObject({ product, version: request });
    expect(f.calls.map((x) => x.name)).toEqual([
      "begin_r2_photo_attempt",
      "begin_r2_photo_attempt",
      "fence_r2_photo_registration",
      "finalize_r2_photo",
    ]);
    expect(f.logins).toBe(1);
    expect(JSON.stringify(info.mock.calls)).not.toContain(bodySecret);
  });
  it.each(["not json", JSON.stringify({ code: "unknown", message: bodySecret })])(
    "retains shared cache after ambiguous 403",
    async (body) => {
      const f = setupFetch();
      f.deny(403, body);
      await expect(adapter(actorA, shopA).currentAttempt(product, request)).rejects.toMatchObject({
        status: 503,
      });
      await expect(adapter(actorB, shopB).currentAttempt(product, request)).resolves.toBeDefined();
      expect(f.logins).toBe(1);
    },
  );
  it.each(["PGRST301", "PGRST303"])("evicts on a parsed 403 JWT code %s", async (code) => {
    const f = setupFetch();
    f.deny(403, JSON.stringify({ code, message: bodySecret }));
    await expect(adapter(actorA, shopA).currentAttempt(product, request)).rejects.toMatchObject({
      status: 503,
    });
    await expect(adapter(actorB, shopB).currentAttempt(product, request)).resolves.toBeDefined();
    expect(f.logins).toBe(2);
  });
  it("401 at registration does not replay or PUT; unavailable fence stays unknown; later request reauthenticates", async () => {
    const f = setupFetch();
    f.registration401();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const put = vi.fn(async () => {});
    await expect(upload(adapter(actorB, shopB), put)).rejects.toMatchObject({ status: 503 });
    expect(put).not.toHaveBeenCalled();
    expect(f.calls.map((x) => x.name)).toEqual(["begin_r2_photo_attempt"]);
    expect(info).toHaveBeenCalledWith(
      "r2_registration_fence",
      expect.objectContaining({ status: "unknown" }),
    );
    expect(f.logins).toBe(1);
    await adapter(actorB, shopB).currentAttempt(product, request);
    expect(f.logins).toBe(2);
    expect(JSON.stringify([...info.mock.calls, ...error.mock.calls])).not.toContain(bodySecret);
  });
  it("an inconclusive cached preflight fails before customer reservation and PUT", async () => {
    const f = setupFetch();
    await adapter(actorB, shopB).currentAttempt(product, request);
    f.unavailableAuth();
    const customer = user(actorB, shopB);
    const put = vi.fn(async () => {});
    await expect(upload(new R2PhotoAdapter(customer, shopB), put)).rejects.toMatchObject({
      status: 503,
    });
    expect(customer.rpc).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(f.calls.map((x) => x.name)).toEqual(["r2_photo_current_for_actor"]);
    expect(f.logins).toBe(1);
  });
  it("does not reauthenticate or replay after a dispatched finalize returns 401", async () => {
    const f = setupFetch();
    f.finalize401();
    const put = vi.fn(async () => {});
    await expect(upload(adapter(actorB, shopB), put)).rejects.toMatchObject({ status: 503 });
    expect(put).toHaveBeenCalledOnce();
    expect(f.calls.map((x) => x.name)).toEqual(["begin_r2_photo_attempt", "finalize_r2_photo"]);
    expect(f.logins).toBe(1);
    await adapter(actorB, shopB).currentAttempt(product, request);
    expect(f.logins).toBe(2);
  });
  it.each(["rotation", "expiry"])(
    "fails closed without replay when %s occurs between PUT and finalize",
    async (reason) => {
      const start = performance.now();
      const clock = vi.spyOn(performance, "now").mockReturnValue(start);
      const f = setupFetch();
      const entered = deferred<void>();
      const release = deferred<void>();
      const put = vi.fn(async () => {
        entered.resolve();
        await release.promise;
      });
      const task = upload(adapter(actorB, shopB), put);
      const settled = task.then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      await entered.promise;
      if (reason === "rotation") vi.stubEnv("R2_MACHINE_PASSWORD", "rotated-synthetic-secret");
      else clock.mockReturnValue(start + 300_001);
      release.resolve();
      expect(await settled).toHaveProperty("error");
      expect(put).toHaveBeenCalledOnce();
      expect(f.calls.map((x) => x.name)).toEqual(["begin_r2_photo_attempt"]);
      expect(f.logins).toBe(1);
      await adapter(actorB, shopB).currentAttempt(product, request);
      expect(f.logins).toBe(2);
    },
  );
});
