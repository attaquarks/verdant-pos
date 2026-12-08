import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({
  create: vi.fn(),
  config: vi.fn(),
  storage: vi.fn(),
  sign: vi.fn(),
  verify: vi.fn(),
  rpc: vi.fn(),
  del: vi.fn(),
}));
vi.mock("@/lib/r2-photo-objects", () => ({ assertR2PhotoConfig: m.storage, deleteR2Photo: m.del }));
vi.mock("@/lib/supabase/server-config", () => ({ getServerSupabaseConfig: m.config }));
vi.mock("@supabase/supabase-js", () => ({ createClient: m.create }));
import { R2PhotoAdapter } from "../src/lib/r2-photo-adapter";

const shopA = "10000000-0000-4000-8000-000000000001";
const shopB = "10000000-0000-4000-8000-000000000002";
const actorA = "10000000-0000-4000-8000-000000000003";
const actorB = "10000000-0000-4000-8000-000000000004";
const product = "10000000-0000-4000-8000-000000000005";
const request = "10000000-0000-4000-8000-000000000006";
const attempt = "10000000-0000-4000-8000-000000000007";
const machineId = "10000000-0000-4000-8000-000000000008";
const origin = "https://fixture.supabase.co";
let generation = 0;
function user(id: string, allowed: string[]) {
  const getUser = vi.fn().mockResolvedValue({ data: { user: { id } }, error: null });
  const queries: Record<string, unknown>[] = [];
  const from = vi.fn(() => {
    const q: Record<string, unknown> = {};
    queries.push(q);
    const chain = {
      select: () => chain,
      eq: (key: string, value: unknown) => {
        q[key] = value;
        return chain;
      },
      maybeSingle: async () => ({
        data:
          q.user_id === id && q.is_active === true && allowed.includes(String(q.shop_id))
            ? { shop_id: q.shop_id }
            : null,
        error: null,
      }),
    };
    return chain;
  });
  return { auth: { getUser }, from, rpc: vi.fn(), queries };
}
function adapter(u: ReturnType<typeof user>, shop: string) {
  return new R2PhotoAdapter(u as unknown as SupabaseClient, shop);
}
beforeEach(() => {
  generation++;
  vi.stubEnv("R2_MACHINE_EMAIL", "machine@example.test");
  vi.stubEnv("R2_MACHINE_PASSWORD", `secret-test-${generation}`);
  vi.stubEnv("R2_MACHINE_USER_ID", machineId);
  vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", origin);
  vi.stubEnv("R2_OPERATOR_CONFIG_CONFIRMED", "yes");
  vi.stubEnv("R2_EXCLUSIVE_WRITER_CONFIRMED", "yes");
  m.config.mockReset().mockReturnValue({ url: origin, key: "sb_publishable_fixture" });
  m.storage.mockReset();
  m.del.mockReset();
  m.sign.mockReset().mockResolvedValue({
    error: null,
    data: {
      user: { id: machineId },
      session: {
        access_token: "synthetic-machine-token",
        expires_at: Math.floor(Date.now() / 1000) + 600,
      },
    },
  });
  m.verify.mockReset().mockResolvedValue({ error: null, data: { user: { id: machineId } } });
  m.rpc.mockReset().mockImplementation(async (_name, args) => ({
    error: null,
    data: {
      shop: args.p_shop_id,
      product,
      version: request,
      attempt,
      key: `${args.p_shop_id}/${product}/${attempt}`,
    },
  }));
  m.create.mockReset().mockImplementation(() => ({
    auth: { signInWithPassword: m.sign, getUser: m.verify },
    rpc: m.rpc,
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("machine reuse across separate customer adapters", () => {
  it("shares one login across 20 requests but checks each customer's membership and JWT", async () => {
    const a = user(actorA, [shopA]);
    const b = user(actorB, [shopB]);
    const tasks = Array.from({ length: 20 }, (_, i) =>
      adapter(i % 2 ? b : a, i % 2 ? shopB : shopA).currentAttempt(product, request),
    );
    expect(await Promise.all(tasks)).toEqual(Array(20).fill(attempt));
    expect(m.create).toHaveBeenCalledTimes(2);
    expect(m.sign).toHaveBeenCalledOnce();
    expect(m.verify).toHaveBeenCalledOnce();
    expect(a.auth.getUser).toHaveBeenCalledTimes(10);
    expect(b.auth.getUser).toHaveBeenCalledTimes(10);
    expect(
      a.queries.every((q) => q.user_id === actorA && q.shop_id === shopA && q.is_active === true),
    ).toBe(true);
    expect(
      b.queries.every((q) => q.user_id === actorB && q.shop_id === shopB && q.is_active === true),
    ).toBe(true);
    expect(m.rpc).toHaveBeenCalledTimes(20);
    await expect(adapter(a, shopB).currentAttempt(product, request)).rejects.toMatchObject({
      status: 403,
    });
    expect(m.rpc).toHaveBeenCalledTimes(20);
    const options = m.create.mock.calls[0][2];
    expect(options.auth).toEqual({
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    });
    const rpcOptions = m.create.mock.calls[1][2];
    expect(rpcOptions.db.retry).toBe(false);
    expect(await rpcOptions.accessToken()).toBe("synthetic-machine-token");
    expect(m.verify).toHaveBeenCalledWith("synthetic-machine-token");
  });
  it.each([
    { status: 401, code: "invalid_token" },
    { status: 400, code: "bad_jwt" },
    { status: 400, code: "session_expired" },
    { status: 400, code: "session_not_found" },
  ])("reauthenticates exactly once after a confirmed invalid preflight: $code", async (error) => {
    const u = user(actorA, [shopA]);
    await adapter(u, shopA).currentAttempt(product, request);
    m.verify.mockResolvedValueOnce({ error, data: { user: null } });
    await expect(adapter(u, shopA).currentAttempt(product, request)).resolves.toBe(attempt);
    expect(m.sign).toHaveBeenCalledTimes(2);
    expect(m.verify).toHaveBeenCalledTimes(3);
    expect(m.rpc).toHaveBeenCalledTimes(2);
    expect(u.auth.getUser).toHaveBeenCalledTimes(2);
    expect(u.queries).toHaveLength(2);
  });
  it.each([
    { error: { status: 403, code: "not_authorized" }, data: { user: null } },
    { error: { status: 503, code: "temporary" }, data: { user: null } },
    { error: null, data: { user: { id: actorB } } },
  ])(
    "fails closed on inconclusive validation or wrong identity without login or dispatch",
    async (result) => {
      const u = user(actorA, [shopA]);
      await adapter(u, shopA).currentAttempt(product, request);
      m.verify.mockResolvedValueOnce(result);
      await expect(adapter(u, shopA).currentAttempt(product, request)).rejects.toMatchObject({
        status: 503,
      });
      expect(m.sign).toHaveBeenCalledTimes(1);
      expect(m.rpc).toHaveBeenCalledTimes(1);
      await expect(adapter(u, shopA).currentAttempt(product, request)).resolves.toBe(attempt);
      expect(m.sign).toHaveBeenCalledTimes(1);
    },
  );
  it("bounds a hung cached getUser without dispatch, login, or exposing credentials", async () => {
    const u = user(actorA, [shopA]);
    await adapter(u, shopA).currentAttempt(product, request);
    let finish!: (value: unknown) => void;
    m.verify.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    vi.useFakeTimers();
    try {
      const pending = adapter(u, shopA).currentAttempt(product, request);
      const result = pending.catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await result).toMatchObject({ status: 503 });
      expect(m.rpc).toHaveBeenCalledTimes(1);
      expect(m.sign).toHaveBeenCalledTimes(1);
      finish({ error: null, data: { user: { id: machineId } } });
      await expect(adapter(u, shopA).currentAttempt(product, request)).resolves.toBe(attempt);
      expect(m.sign).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not loop if the one replacement login fails", async () => {
    const u = user(actorA, [shopA]);
    await adapter(u, shopA).currentAttempt(product, request);
    m.verify.mockResolvedValueOnce({ error: { status: 401 }, data: { user: null } });
    m.sign.mockRejectedValueOnce(new Error("synthetic provider failure"));
    await expect(adapter(u, shopA).currentAttempt(product, request)).rejects.toMatchObject({
      status: 503,
    });
    expect(m.sign).toHaveBeenCalledTimes(2);
    expect(m.rpc).toHaveBeenCalledTimes(1);
    await expect(adapter(u, shopA).currentAttempt(product, request)).resolves.toBe(attempt);
    expect(m.sign).toHaveBeenCalledTimes(3);
  });
  it("bounds a hung cold login and lets a later request recover without dispatch", async () => {
    const u = user(actorA, [shopA]);
    let finish!: (value: unknown) => void;
    m.sign.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    vi.useFakeTimers();
    try {
      const pending = adapter(u, shopA).currentAttempt(product, request);
      const result = pending.catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await result).toMatchObject({ status: 503 });
      expect(m.sign).toHaveBeenCalledTimes(1);
      expect(m.rpc).not.toHaveBeenCalled();
      finish({ error: { status: 503 }, data: { user: null, session: null } });
      await expect(adapter(u, shopA).currentAttempt(product, request)).resolves.toBe(attempt);
      expect(m.sign).toHaveBeenCalledTimes(2);
      expect(m.rpc).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("evicts a 401 without retrying a mutation; only a subsequent adapter signs in", async () => {
    const u = user(actorA, [shopA]);
    const a = adapter(u, shopA);
    const op = {
      actor: actorA,
      shop: shopA,
      product,
      request,
      expected: null,
      sha256: "a".repeat(64),
      size: 1,
    };
    m.rpc.mockResolvedValueOnce({ status: 401, error: { code: "PGRST301" }, data: null });
    await expect(a.beginAttempt(op, attempt)).rejects.toMatchObject({ status: 503 });
    expect(m.rpc).toHaveBeenCalledTimes(1);
    expect(m.sign).toHaveBeenCalledTimes(1);
    await expect(a.finalize(op, attempt)).rejects.toMatchObject({ status: 503 });
    expect(m.rpc).toHaveBeenCalledTimes(1);
    expect(m.sign).toHaveBeenCalledTimes(1);
    expect(await adapter(u, shopA).currentAttempt(product, request)).toBe(attempt);
    expect(m.sign).toHaveBeenCalledTimes(2);
  });
  it("fails closed and clears prior identity for invalid attestations and R2 config", async () => {
    const u = user(actorA, [shopA]);
    await adapter(u, shopA).currentAttempt(product, request);
    vi.stubEnv("R2_EXCLUSIVE_WRITER_CONFIRMED", "no");
    await expect(adapter(u, shopA).currentAttempt(product, request)).rejects.toMatchObject({
      status: 503,
    });
    vi.stubEnv("R2_EXCLUSIVE_WRITER_CONFIRMED", "yes");
    await adapter(u, shopA).currentAttempt(product, request);
    expect(m.sign).toHaveBeenCalledTimes(2);
    m.storage.mockImplementationOnce(() => {
      throw new Error("secret config");
    });
    await expect(adapter(u, shopA).currentAttempt(product, request)).rejects.toMatchObject({
      status: 503,
    });
    await adapter(u, shopA).currentAttempt(product, request);
    expect(m.sign).toHaveBeenCalledTimes(3);
  });
  it("rotates cache for machine and trusted storage config changes", async () => {
    const u = user(actorA, [shopA]);
    const use = () => adapter(u, shopA).currentAttempt(product, request);
    await use();
    for (const [name, value] of [
      ["R2_MACHINE_EMAIL", "new@example.test"],
      ["R2_MACHINE_PASSWORD", "new-secret"],
      ["R2_ACCESS_KEY_ID", "new-access"],
      ["R2_SECRET_ACCESS_KEY", "new-storage-secret"],
      ["R2_ENDPOINT", "new-endpoint"],
      ["R2_BUCKET", "new-bucket"],
    ]) {
      vi.stubEnv(name, value);
      await use();
    }
    m.config.mockReturnValue({ url: origin, key: "sb_publishable_rotated" });
    await use();
    expect(m.sign).toHaveBeenCalledTimes(8);
    vi.stubEnv("R2_MACHINE_USER_ID", "invalid");
    await expect(use()).rejects.toMatchObject({ status: 503 });
    vi.stubEnv("R2_MACHINE_USER_ID", machineId);
    await use();
    expect(m.sign).toHaveBeenCalledTimes(9);
  });
  it("honors a transport 401 and never retries a lost finalize", async () => {
    const u = user(actorA, [shopA]);
    const a = adapter(u, shopA);
    await a.currentAttempt(product, request);
    const guarded: typeof fetch = m.create.mock.calls[1][2].global.fetch;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    await guarded(`${origin}/rest/v1/rpc/test`);
    const op = {
      actor: actorA,
      shop: shopA,
      product,
      request,
      expected: null,
      sha256: "a".repeat(64),
      size: 1,
    };
    await expect(a.finalize(op, attempt)).rejects.toMatchObject({ status: 503 });
    expect(m.rpc).toHaveBeenCalledTimes(1);
    const b = adapter(u, shopA);
    m.rpc.mockRejectedValueOnce(new Error("unknown result with credentials"));
    await expect(b.finalize(op, attempt)).rejects.toThrow("Photo service unavailable");
    expect(m.rpc).toHaveBeenCalledTimes(2);
    expect(m.sign).toHaveBeenCalledTimes(2);
  });
  it("does not log secret auth failure and permits a later request to authenticate", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const u = user(actorA, [shopA]);
    m.sign.mockRejectedValueOnce(new Error(`secret-test-${generation}`));
    await expect(adapter(u, shopA).currentAttempt(product, request)).rejects.toThrow(
      "Photo service unavailable",
    );
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(await adapter(u, shopA).currentAttempt(product, request)).toBe(attempt);
    expect(m.sign).toHaveBeenCalledTimes(2);
  });
  it("rejects cross-origin requests and redirect responses without exposing credentials", async () => {
    const u = user(actorA, [shopA]);
    await adapter(u, shopA).currentAttempt(product, request);
    const safeFetch: typeof fetch = m.create.mock.calls[0][2].global.fetch;
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: "https://other.example/" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await expect(safeFetch("https://other.example/secret")).rejects.toThrow(
      "Supabase request failed.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(safeFetch(`${origin}/auth/v1/token`)).rejects.toThrow("Supabase request failed.");
    expect(fetchMock.mock.calls[0][1].redirect).toBe("error");
  });
});
