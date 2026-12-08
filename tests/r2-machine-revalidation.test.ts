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

describe("per-acquisition machine authentication", () => {
  it("coalesces concurrent invalid checks and signs in only once, then rechecks the next request", async () => {
    const gate = deferred<"valid" | "invalid">();
    let validate = vi.fn((): Promise<"valid" | "invalid"> => gate.promise);
    const signIn = vi.fn(async () => ({ client: {}, expiresAt: Date.now() + 3600000, validate }));
    const cache = createMachineSessionCache({
      config: () => ({ id: "one" }),
      signIn,
      unavailable: () => new Error("unavailable"),
    });
    const first = await cache.get();
    const callers = Array.from({ length: 40 }, () => cache.get());
    expect(validate).toHaveBeenCalledTimes(1);
    expect(signIn).toHaveBeenCalledTimes(1);
    validate = vi.fn(async () => "valid" as const);
    gate.resolve("invalid");
    const clients = await Promise.all(callers);
    expect(signIn).toHaveBeenCalledTimes(2);
    expect(clients.every((c) => c === clients[0] && c !== first)).toBe(true);
    expect(validate).not.toHaveBeenCalled(); // fresh login itself verified by signIn
    expect(await cache.get()).toBe(clients[0]);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(signIn).toHaveBeenCalledTimes(2);
  });
  it("does not reauthenticate on inconclusive validation and checks again later", async () => {
    const validate = vi
      .fn<() => Promise<"valid" | "invalid">>()
      .mockRejectedValueOnce(new Error("secret network data"))
      .mockResolvedValue("valid");
    const signIn = vi.fn(async () => ({ client: {}, expiresAt: Date.now() + 3600000, validate }));
    const cache = createMachineSessionCache({
      config: () => ({ id: "one" }),
      signIn,
      unavailable: () => new Error("unavailable"),
    });
    const first = await cache.get();
    await expect(cache.get()).rejects.toThrow("unavailable");
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(await cache.get()).toBe(first);
    expect(validate).toHaveBeenCalledTimes(2);
  });
  it("does not publish old validation after rotation; its completion cannot evict the new generation", async () => {
    const gate = deferred<"valid" | "invalid">();
    let config = { id: "old" };
    const signIn = vi.fn(async (c: { id?: string }) => ({
      client: {},
      expiresAt: Date.now() + 3600000,
      validate: () => (c.id === "old" ? gate.promise : Promise.resolve("valid" as const)),
    }));
    const cache = createMachineSessionCache({
      config: () => config,
      signIn,
      unavailable: () => new Error("unavailable"),
    });
    const first = await cache.get();
    const old = cache.get();
    config = { id: "new" };
    const current = await cache.get();
    gate.resolve("invalid");
    await expect(old).rejects.toThrow("unavailable");
    expect(current).not.toBe(first);
    expect(await cache.get()).toBe(current);
    expect(signIn).toHaveBeenCalledTimes(2);
  });
  it("background expiry during validation rejects stale waiters and permits a fresh login", async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred<"valid" | "invalid">();
      let validations = 0;
      const signIn = vi.fn(async () => ({
        client: {},
        expiresAt: Date.now() + 3_600_000,
        validate: () => (++validations === 1 ? gate.promise : Promise.resolve("valid" as const)),
      }));
      const cache = createMachineSessionCache({
        config: () => ({ id: "one" }),
        signIn,
        unavailable: () => new Error("unavailable"),
      });
      const first = await cache.get();
      const old = cache.get();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(cache.valid(first)).toBe(false);
      const current = await cache.get();
      gate.resolve("valid");
      await expect(old).rejects.toThrow("unavailable");
      expect(await cache.get()).toBe(current);
      expect(signIn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
