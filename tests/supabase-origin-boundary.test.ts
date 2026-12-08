import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({ server: vi.fn(), machine: vi.fn(), cookies: vi.fn() }));
vi.mock("@supabase/ssr", () => ({ createServerClient: m.server }));
vi.mock("@supabase/supabase-js", () => ({ createClient: m.machine }));
vi.mock("next/headers", () => ({ cookies: m.cookies }));
vi.mock("@/lib/r2-photo-objects", () => ({ assertR2PhotoConfig: vi.fn() }));
import { getServerSupabaseConfig } from "../src/lib/supabase/server-config";
import { createServerSupabase } from "../src/lib/supabase/server";
import { proxy } from "../src/proxy";
import { POST } from "../src/app/auth/email-code/route";
import { R2PhotoAdapter } from "../src/lib/r2-photo-adapter";
import { readPhotoObject } from "../src/lib/photo-storage";

const selected = "https://abcdefghijklmnopqrst.supabase.co";
const other = "https://zyxwvutsrqponmlkjihg.supabase.co";
const key = "sb_publishable_fake";
const fetchMock = vi.fn();
let testGeneration = 0;
beforeEach(() => {
  testGeneration++;
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", selected);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", key);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  vi.stubEnv("SUPABASE_EXPECTED_ORIGIN", selected);
  vi.stubEnv("APP_URL", "https://shop.example");
  vi.stubEnv("R2_TEST_FIXTURE", "");
  delete process.env.VERCEL;
  vi.stubEnv("R2_MACHINE_EMAIL", "synthetic@example.test");
  vi.stubEnv("R2_MACHINE_PASSWORD", `synthetic-password-${testGeneration}`);
  vi.stubEnv("R2_MACHINE_USER_ID", "10000000-0000-4000-8000-000000000006");
  vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", selected);
  vi.stubEnv("R2_OPERATOR_CONFIG_CONFIRMED", "yes");
  vi.stubEnv("R2_EXCLUSIVE_WRITER_CONFIRMED", "yes");
  vi.stubGlobal("fetch", fetchMock.mockReset());
  m.server.mockReset();
  m.machine.mockReset();
  m.cookies.mockReset().mockResolvedValue({
    getAll: () => [{ name: "sb-test-code-verifier", value: "x" }],
    set: vi.fn(),
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("independent Supabase credential destination pin", () => {
  it("accepts only the selected canonical hosted origin", () => {
    expect(getServerSupabaseConfig()).toEqual({ url: selected, key });
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", `${selected}/`);
    expect(getServerSupabaseConfig()?.url).toBe(selected);
  });
  it.each([
    ["other valid project", other, selected],
    ["arbitrary HTTPS host", "https://evil.example", "https://evil.example"],
    [
      "subdomain impersonation",
      "https://evil.supabase.co.evil.test",
      "https://evil.supabase.co.evil.test",
    ],
    ["localhost in production", "http://127.0.0.1:54321", "http://127.0.0.1:54321"],
    ["fragment", `${selected}#x`, selected],
    ["empty fragment", `${selected}#`, selected],
    ["query", `${selected}?x=1`, selected],
    ["path", `${selected}/auth/v1`, selected],
    ["normalized-away path", `${selected}/foo/..`, selected],
    ["nondefault port", `${selected}:444`, selected],
    ["explicit default port", `${selected}:443`, selected],
    ["userinfo", "https://user:pass@abcdefghijklmnopqrst.supabase.co", selected],
    ["missing pin", selected, ""],
    ["malformed pin", selected, `${selected}#x`],
  ])("rejects %s before any server factory or request", async (_name, raw, pin) => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", raw);
    vi.stubEnv("SUPABASE_EXPECTED_ORIGIN", pin);
    // Even the independent R2 pin agreeing with the bad URL cannot bypass the global boundary.
    vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", raw);
    expect(getServerSupabaseConfig()).toBeNull();
    await expect(createServerSupabase()).rejects.toThrow();
    await proxy(new NextRequest("https://shop.example/inventory"));
    const response = await POST(
      new Request("https://shop.example/auth/email-code", {
        method: "POST",
        headers: { origin: "https://shop.example", "content-type": "application/json" },
        body: JSON.stringify({ code: "synthetic" }),
      }),
    );
    expect(response.status).toBe(400);
    const user = { auth: { getSession: vi.fn() } } as unknown as SupabaseClient;
    await expect(readPhotoObject(user, "test")).rejects.toThrow();
    await expect(new R2PhotoAdapter(user, "shop").preflight()).rejects.toThrow();
    expect(m.server).not.toHaveBeenCalled();
    expect(m.machine).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("creates the selected project clients when all independent pins agree", async () => {
    const id = "10000000-0000-4000-8000-000000000006";
    const signIn = vi.fn().mockResolvedValue({
      data: {
        session: {
          access_token: "synthetic-machine-token",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
        user: { id },
      },
      error: null,
    });
    m.machine.mockReturnValue({
      auth: {
        signInWithPassword: signIn,
        getUser: vi.fn().mockResolvedValue({ data: { user: { id } }, error: null }),
      },
    });
    m.server.mockReturnValue({});
    await createServerSupabase();
    await new R2PhotoAdapter({} as SupabaseClient, "shop").preflight();
    expect(m.server).toHaveBeenCalledWith(selected, key, expect.anything());
    expect(m.machine).toHaveBeenCalledWith(selected, key, expect.anything());
    expect(signIn).toHaveBeenCalledOnce();
  });
  it("installs the guarded fetch on SSR, proxy, email code, and machine clients", async () => {
    const id = "10000000-0000-4000-8000-000000000006";
    m.machine.mockReturnValue({
      auth: {
        signInWithPassword: vi.fn().mockResolvedValue({
          data: {
            session: {
              access_token: "synthetic-machine-token",
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
            user: { id },
          },
          error: null,
        }),
        getUser: vi.fn().mockResolvedValue({ data: { user: { id } }, error: null }),
      },
    });
    m.server.mockReturnValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: null } }),
        exchangeCodeForSession: vi.fn().mockResolvedValue({
          data: { session: { access_token: "a", refresh_token: "r" } },
          error: null,
        }),
      },
    });
    await createServerSupabase();
    await proxy(new NextRequest("https://shop.example/inventory"));
    await POST(
      new Request("https://shop.example/auth/email-code", {
        method: "POST",
        headers: { origin: "https://shop.example", "content-type": "application/json" },
        body: JSON.stringify({ code: "synthetic" }),
      }),
    );
    await new R2PhotoAdapter({} as SupabaseClient, "shop").preflight();
    expect(m.server).toHaveBeenCalledTimes(3);
    for (const call of [...m.server.mock.calls, ...m.machine.mock.calls]) {
      const guarded = call[2].global.fetch as typeof fetch;
      await expect(
        guarded(`${other}/auth/v1/token`, { body: "secret", method: "POST" }),
      ).rejects.toThrow("Supabase request failed.");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("does not construct clients for a fixture on Vercel", async () => {
    vi.stubEnv("APP_URL", "http://127.0.0.1:3000");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321");
    vi.stubEnv("SUPABASE_EXPECTED_ORIGIN", "http://127.0.0.1:54321");
    vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", "http://127.0.0.1:54321");
    vi.stubEnv("R2_TEST_FIXTURE", "local-only");
    vi.stubEnv("VERCEL", "1");
    await expect(createServerSupabase()).rejects.toThrow();
    await expect(new R2PhotoAdapter({} as SupabaseClient, "shop").preflight()).rejects.toThrow();
    expect(m.server).not.toHaveBeenCalled();
    expect(m.machine).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("permits only the explicit local fixture pair including Next production test build", () => {
    vi.stubEnv("APP_URL", "http://127.0.0.1:3000");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321");
    vi.stubEnv("SUPABASE_EXPECTED_ORIGIN", "http://127.0.0.1:54321");
    vi.stubEnv("R2_TEST_FIXTURE", "local-only");
    expect(getServerSupabaseConfig()?.url).toBe("http://127.0.0.1:54321");
    vi.stubEnv("VERCEL", "1");
    expect(getServerSupabaseConfig()).toBeNull();
    delete process.env.VERCEL;
    vi.stubEnv("APP_URL", "http://localhost:3000");
    expect(getServerSupabaseConfig()).toBeNull();
    vi.stubEnv("APP_URL", "http://127.0.0.1:3000");
    vi.stubEnv("R2_TEST_FIXTURE", "");
    expect(getServerSupabaseConfig()).toBeNull();
  });
});
