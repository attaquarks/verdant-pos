import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBrowserSupabaseConfig } from "../src/lib/supabase/browser-config";
import { supabaseSafeFetch } from "../src/lib/supabase/transport";

const origin = "https://abcdefghijklmnopqrst.supabase.co";
const other = "https://zyxwvutsrqponmlkjihg.supabase.co";
const fixture = "http://127.0.0.1:54321";
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", origin);
  vi.stubEnv("NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN", origin);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_synthetic");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_LOCAL_SUPABASE_FIXTURE_ALLOWED", "no");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public independent project pin", () => {
  it("accepts the pinned hosted origin", () =>
    expect(getBrowserSupabaseConfig()?.url).toBe(origin));
  it.each([
    other,
    "",
    `${origin}:443`,
    `${origin}/evil/..`,
    `${origin}?`,
    `${origin}#`,
    "https://user@abcdefghijklmnopqrst.supabase.co",
    "https://elsewhere.example",
  ])("refuses unexpected URL or malformed origin %s", (raw) => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", raw);
    expect(getBrowserSupabaseConfig()).toBeNull();
  });
  it("requires a separately configured browser pin", () => {
    vi.stubEnv("NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN", "");
    expect(getBrowserSupabaseConfig()).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN", other);
    expect(getBrowserSupabaseConfig()).toBeNull();
  });
  it("disallows loopback by default and restricts paired fixture to its local app", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", fixture);
    vi.stubEnv("NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN", fixture);
    expect(getBrowserSupabaseConfig()).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SUPABASE_FIXTURE_ALLOWED", "yes");
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:3000" } });
    expect(getBrowserSupabaseConfig()?.url).toBe(fixture);
    vi.stubGlobal("window", { location: { origin: "https://shop.example" } });
    expect(getBrowserSupabaseConfig()).toBeNull();
  });
  it("only generates the local fixture flag when server and browser pair and non-Vercel settings all agree", async () => {
    vi.stubEnv("R2_TEST_FIXTURE", "local-only");
    vi.stubEnv("APP_URL", "http://127.0.0.1:3000");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", fixture);
    vi.stubEnv("NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN", fixture);
    vi.stubEnv("SUPABASE_EXPECTED_ORIGIN", fixture);
    delete process.env.VERCEL;
    vi.resetModules();
    expect(
      (await import("../next.config")).default.env?.NEXT_PUBLIC_LOCAL_SUPABASE_FIXTURE_ALLOWED,
    ).toBe("yes");
    vi.stubEnv("VERCEL", "1");
    vi.resetModules();
    expect(
      (await import("../next.config")).default.env?.NEXT_PUBLIC_LOCAL_SUPABASE_FIXTURE_ALLOWED,
    ).toBe("no");
    delete process.env.VERCEL;
    vi.stubEnv("SUPABASE_EXPECTED_ORIGIN", "");
    vi.resetModules();
    expect(
      (await import("../next.config")).default.env?.NEXT_PUBLIC_LOCAL_SUPABASE_FIXTURE_ALLOWED,
    ).toBe("no");
  });
});

describe("per-request credential transport", () => {
  it.each([307, 308])(
    "rejects %s redirects without forwarding the password, refresh token, or JWT",
    async (status) => {
      const underlying = vi
        .fn()
        .mockResolvedValue(new Response(null, { status, headers: { location: other } }));
      vi.stubGlobal("fetch", underlying);
      for (const path of [
        "auth/v1/token?grant_type=password",
        "auth/v1/token?grant_type=refresh_token",
        "auth/v1/user",
      ]) {
        await expect(
          supabaseSafeFetch(origin)(`${origin}/${path}`, {
            method: "POST",
            body: "sensitive",
            headers: { authorization: "Bearer secret" },
            redirect: "follow",
          }),
        ).rejects.toThrow("Supabase request failed.");
      }
      expect(underlying).toHaveBeenCalledTimes(3);
      for (const [input, init] of underlying.mock.calls) {
        expect(input).toContain(origin);
        expect(init.redirect).toBe("error");
      }
    },
  );
  it("refuses cross-project, invalid and userinfo inputs without invoking fetch and sanitizes errors", async () => {
    const underlying = vi.fn();
    vi.stubGlobal("fetch", underlying);
    for (const input of [
      `${other}/auth/v1/token?password=secret`,
      "https://user:secret@abcdefghijklmnopqrst.supabase.co/token",
      "not a url secret",
    ]) {
      await expect(supabaseSafeFetch(origin)(input)).rejects.toThrow(/^Supabase request failed\.$/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });
  it("allows same-origin requests preserving headers, body, cookie credentials, and signal while overriding redirect", async () => {
    const signal = new AbortController().signal;
    const underlying = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", underlying);
    const request = new Request(`${origin}/auth/v1/user`, {
      headers: { authorization: "Bearer session" },
      credentials: "include",
      signal,
    });
    await expect(
      supabaseSafeFetch(origin)(request, { redirect: "follow", cache: "no-store" }),
    ).resolves.toBeInstanceOf(Response);
    expect(underlying).toHaveBeenCalledWith(request, { redirect: "error", cache: "no-store" });
  });
  it("sanitizes provider errors and blocks already-redirected responses", async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error("secret-url"));
    vi.stubGlobal("fetch", f);
    await expect(supabaseSafeFetch(origin)(`${origin}/token`)).rejects.toThrow(
      /^Supabase request failed\.$/,
    );
    f.mockResolvedValueOnce({ redirected: true, status: 200 });
    await expect(supabaseSafeFetch(origin)(`${origin}/token`)).rejects.toThrow(
      /^Supabase request failed\.$/,
    );
  });
});

describe("SDK email flow", () => {
  it.each([307, 308])("normal and isolated email clients never follow a %s", async (status) => {
    const f = vi
      .fn()
      .mockResolvedValue(new Response(null, { status, headers: { location: `${other}/stolen` } }));
    vi.stubGlobal("fetch", f);
    const { createEmailSupabase } = await import("../src/lib/supabase/email-client");
    const { createBrowserSupabase } = await import("../src/lib/supabase/client");
    const email = createEmailSupabase();
    const normal = createBrowserSupabase();
    const result = await email.auth.verifyOtp({ token_hash: "synthetic-hash", type: "recovery" });
    expect(result.error).toBeTruthy();
    await normal.auth.signInWithPassword({
      email: "synthetic@example.test",
      password: "synthetic",
    });
    expect(f).toHaveBeenCalledTimes(2);
    for (const [url, init] of f.mock.calls) {
      expect(String(url).startsWith(origin)).toBe(true);
      expect(init.redirect).toBe("error");
    }
  });
});
