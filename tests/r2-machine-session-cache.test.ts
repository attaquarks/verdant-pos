import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createMachineSessionCache } from "../src/lib/r2-machine-session-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup() {
  let time = 1_000_000;
  let config: Record<string, string> | null = {
    origin: "one",
    key: "key",
    email: "email",
    password: "secret",
    id: "id",
    flags: "yes",
  };
  const signIn = vi.fn(
    async (_config: Record<string, string | undefined>, _unauthorized: () => void) => ({
      client: {},
      expiresAt: time + 3_600_000,
      validate: async () => "valid" as const,
    }),
  );
  const cache = createMachineSessionCache({
    config: () => config,
    signIn,
    now: () => time,
    ageNow: () => time,
    unavailable: () => new Error("unavailable"),
  });
  return {
    cache,
    signIn,
    setTime: (n: number) => {
      time = n;
    },
    setConfig: (c: typeof config) => {
      config = c;
    },
  };
}

describe("private machine cache", () => {
  it("single-flights 20 concurrent callers and does not refresh", async () => {
    const { cache, signIn } = setup();
    const clients = await Promise.all(Array.from({ length: 20 }, () => cache.get()));
    expect(signIn).toHaveBeenCalledOnce();
    expect(clients.every((c) => c === clients[0])).toBe(true);
  });
  it("reauthenticates at the five minute cap and before provider expiry with safety margin", async () => {
    const { cache, signIn, setTime } = setup();
    const first = await cache.get();
    setTime(1_299_999);
    expect(await cache.get()).toBe(first);
    setTime(1_300_000);
    expect(await cache.get()).not.toBe(first);
    signIn.mockImplementationOnce(async () => ({
      client: {},
      expiresAt: 1_650_000,
      validate: async () => "valid" as const,
    }));
    setTime(1_600_000);
    const second = await cache.get();
    setTime(1_619_999);
    expect(await cache.get()).toBe(second);
    setTime(1_620_000);
    expect(await cache.get()).not.toBe(second);
  });
  it("caps age using a monotonic clock even if wall time moves backwards", async () => {
    let wall = 1_000_000;
    let age = 0;
    const signIn = vi.fn(async () => ({
      client: {},
      expiresAt: 10_000_000,
      validate: async () => "valid" as const,
    }));
    const cache = createMachineSessionCache({
      config: () => ({ valid: "yes" }),
      signIn,
      now: () => wall,
      ageNow: () => age,
      unavailable: () => new Error("unavailable"),
    });
    const first = await cache.get();
    wall -= 600_000;
    age = 300_000;
    expect(await cache.get()).not.toBe(first);
    expect(signIn).toHaveBeenCalledTimes(2);
  });
  it("rejects missing, invalid or nearly expired provider expiration", async () => {
    const { cache, signIn } = setup();
    for (const expiresAt of [NaN, Infinity, 1_030_000, 0]) {
      signIn.mockResolvedValueOnce({ client: {}, expiresAt, validate: async () => "valid" });
      await expect(cache.get()).rejects.toThrow("unavailable");
    }
    await expect(cache.get()).resolves.toBeDefined();
  });
  it("invalidates on each trusted field change or missing config", async () => {
    const { cache, signIn, setConfig } = setup();
    let config = {
      origin: "one",
      key: "key",
      email: "email",
      password: "secret",
      id: "id",
      flags: "yes",
    };
    let previous = await cache.get();
    for (const key of Object.keys(config)) {
      config = { ...config, [key]: `${config[key as keyof typeof config]}-new` };
      setConfig(config);
      const current = await cache.get();
      expect(current).not.toBe(previous);
      previous = current;
    }
    setConfig(null);
    await expect(cache.get()).rejects.toThrow("unavailable");
    setConfig(config);
    expect(await cache.get()).not.toBe(previous);
    expect(signIn).toHaveBeenCalledTimes(8);
  });
  it("does not poison the cache when simultaneous auth fails", async () => {
    const { cache, signIn } = setup();
    const d = deferred<{
      client: object;
      expiresAt: number;
      validate: () => Promise<"valid">;
    }>();
    signIn.mockReturnValueOnce(d.promise);
    const callers = Array.from({ length: 20 }, () => cache.get());
    d.reject(new Error("secret remote message"));
    const failures = await Promise.allSettled(callers);
    expect(
      failures.every((x) => x.status === "rejected" && x.reason.message === "unavailable"),
    ).toBe(true);
    expect(signIn).toHaveBeenCalledOnce();
    await expect(cache.get()).resolves.toBeDefined();
    expect(signIn).toHaveBeenCalledTimes(2);
  });
  it("cannot publish stale in-flight auth after a config generation changes", async () => {
    const { cache, signIn, setConfig } = setup();
    const d = deferred<{
      client: object;
      expiresAt: number;
      validate: () => Promise<"valid">;
    }>();
    signIn.mockReturnValueOnce(d.promise);
    const old = cache.get();
    setConfig({
      origin: "two",
      key: "key",
      email: "email",
      password: "secret",
      id: "id",
      flags: "yes",
    });
    const current = await cache.get();
    d.resolve({ client: {}, expiresAt: 9_000_000, validate: async () => "valid" });
    await expect(old).rejects.toThrow("unavailable");
    expect(await cache.get()).toBe(current);
    expect(signIn).toHaveBeenCalledTimes(2);
  });
  it("drops idle generations on an unref'ed timer and cancels old timers on rotation", async () => {
    vi.useFakeTimers();
    try {
      let config = { value: "old" };
      const signIn = vi.fn(async () => ({
        client: {},
        expiresAt: Date.now() + 3_600_000,
        validate: async () => "valid" as const,
      }));
      const cache = createMachineSessionCache({
        config: () => config,
        signIn,
        unavailable: () => new Error("unavailable"),
      });
      const first = await cache.get();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(120_000);
      config = { value: "new" };
      const second = await cache.get();
      expect(cache.valid(first)).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(cache.valid(second)).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(cache.valid(second)).toBe(false);
      expect(await cache.get()).not.toBe(second);
      expect(signIn).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it("evicts only the generation receiving an unauthorized response", async () => {
    const { cache, signIn } = setup();
    const first = await cache.get();
    const oldUnauthorized = signIn.mock.calls[0][1];
    oldUnauthorized();
    expect(cache.valid(first)).toBe(false);
    const second = await cache.get();
    oldUnauthorized();
    expect(await cache.get()).toBe(second);
    signIn.mock.calls[1][1]();
    expect(await cache.get()).not.toBe(second);
  });
});
