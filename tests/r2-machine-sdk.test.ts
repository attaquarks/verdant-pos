import { expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/r2-photo-objects", () => ({ assertR2PhotoConfig: vi.fn() }));
vi.mock("@/lib/supabase/server-config", () => ({
  getServerSupabaseConfig: () => ({
    url: "https://fixture.supabase.co",
    key: "sb_publishable_fixture",
  }),
}));
import { R2PhotoAdapter } from "../src/lib/r2-photo-adapter";

it("uses real SDK without any refresh request even inside its 90 second refresh margin", async () => {
  const shop = "10000000-0000-4000-8000-000000000001";
  const actor = "10000000-0000-4000-8000-000000000002";
  const product = "10000000-0000-4000-8000-000000000003";
  const version = "10000000-0000-4000-8000-000000000004";
  const attempt = "10000000-0000-4000-8000-000000000005";
  const id = "10000000-0000-4000-8000-000000000006";
  const expires = Math.floor(Date.now() / 1000) + 70;
  const token = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: id, role: "authenticated", exp: expires })).toString("base64url")}.x`;
  vi.stubEnv("R2_MACHINE_EMAIL", "machine@example.test");
  vi.stubEnv("R2_MACHINE_PASSWORD", "synthetic-secret");
  vi.stubEnv("R2_MACHINE_USER_ID", id);
  vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", "https://fixture.supabase.co");
  vi.stubEnv("R2_OPERATOR_CONFIG_CONFIRMED", "yes");
  vi.stubEnv("R2_EXCLUSIVE_WRITER_CONFIRMED", "yes");
  const paths: string[] = [];
  const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    paths.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password")
      return Response.json({
        access_token: token,
        refresh_token: "synthetic-refresh",
        token_type: "bearer",
        expires_in: 70,
        expires_at: expires,
        user: { id },
      });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    if (url.pathname === "/auth/v1/user") return Response.json({ id });
    if (url.pathname === "/rest/v1/rpc/r2_photo_current_for_actor")
      return Response.json({
        shop,
        product,
        version,
        attempt,
        key: `${shop}/${product}/${attempt}`,
      });
    throw new Error("unexpected request");
  });
  vi.stubGlobal("fetch", fakeFetch);
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({ data: { shop_id: shop }, error: null }),
  };
  const user = {
    auth: { getUser: async () => ({ data: { user: { id: actor } }, error: null }) },
    from: () => chain,
  } as unknown as SupabaseClient;
  try {
    const a = new R2PhotoAdapter(user, shop);
    expect(await a.currentAttempt(product, version)).toBe(attempt);
    expect(await new R2PhotoAdapter(user, shop).currentAttempt(product, version)).toBe(attempt);
    expect(paths.filter((x) => x.includes("grant_type=password"))).toHaveLength(1);
    expect(paths.filter((x) => x.includes("grant_type=refresh_token"))).toHaveLength(0);
    expect(paths.filter((x) => x === "/auth/v1/user")).toHaveLength(2);
    expect(paths.filter((x) => x.endsWith("r2_photo_current_for_actor"))).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
