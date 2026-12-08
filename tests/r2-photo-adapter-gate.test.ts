import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({ create: vi.fn(), config: vi.fn(), deletePhoto: vi.fn() }));
vi.mock("@/lib/r2-photo-objects", () => ({
  deleteR2Photo: m.deletePhoto,
  assertR2PhotoConfig: vi.fn(),
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: m.create }));
vi.mock("@/lib/supabase/server-config", () => ({ getServerSupabaseConfig: m.config }));
import { R2PhotoAdapter } from "../src/lib/r2-photo-adapter";

const shop = "10000000-0000-4000-8000-000000000001";
const actor = "10000000-0000-4000-8000-000000000002";
const product = "10000000-0000-4000-8000-000000000003";
const request = "10000000-0000-4000-8000-000000000004";
const attempt = "10000000-0000-4000-8000-000000000005";
const machineId = "10000000-0000-4000-8000-000000000006";
const op = { actor, shop, product, request, expected: null, sha256: "a".repeat(64), size: 100 };
let userRpc: ReturnType<typeof vi.fn>,
  machineRpc: ReturnType<typeof vi.fn>,
  adapter: R2PhotoAdapter;
let testGeneration = 0;
beforeEach(() => {
  testGeneration++;
  vi.stubEnv("R2_MACHINE_EMAIL", "fixture@example.test");
  vi.stubEnv("R2_MACHINE_PASSWORD", `fixture-${testGeneration}`);
  vi.stubEnv("R2_MACHINE_USER_ID", machineId);
  vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", "https://fixture.example.test");
  vi.stubEnv("R2_OPERATOR_CONFIG_CONFIRMED", "yes");
  vi.stubEnv("R2_EXCLUSIVE_WRITER_CONFIRMED", "yes");
  m.config.mockReturnValue({ url: "https://fixture.example.test", key: "sb_publishable_fixture" });
  userRpc = vi.fn().mockResolvedValue({ data: { state: "pending" }, error: null });
  machineRpc = vi.fn().mockImplementation(async (name) => ({
    data:
      name === "begin_r2_photo_attempt"
        ? { attempt, key: `${shop}/${product}/${attempt}` }
        : { shop, product, version: request, attempt, key: `${shop}/${product}/${attempt}` },
    error: null,
  }));
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({ data: { shop_id: shop, is_active: true }, error: null }),
  };
  const user = {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: actor } }, error: null }) },
    from: () => chain,
    rpc: userRpc,
  };
  const machine = {
    auth: {
      signInWithPassword: vi.fn().mockResolvedValue({
        data: {
          session: {
            access_token: "synthetic-machine-token",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          },
          user: { id: machineId },
        },
        error: null,
      }),
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: machineId } }, error: null }),
    },
    rpc: machineRpc,
  };
  m.create.mockReset().mockReturnValue(machine);
  adapter = new R2PhotoAdapter(user as unknown as SupabaseClient, shop);
});
describe("trusted application machine boundary", () => {
  it("reserves with user JWT and begins only on the isolated machine with all intent fields", async () => {
    await adapter.reserve(op);
    await adapter.beginAttempt(op, attempt);
    expect(userRpc).toHaveBeenCalledOnce();
    expect(userRpc).toHaveBeenCalledWith(
      "reserve_r2_photo",
      expect.objectContaining({ p_request_id: request }),
    );
    expect(machineRpc).toHaveBeenCalledWith("begin_r2_photo_attempt", {
      p_request_id: request,
      p_attempt_id: attempt,
      p_actor_id: actor,
      p_shop_id: shop,
      p_product_id: product,
      p_expected_version: null,
      p_digest: op.sha256,
      p_byte_size: 100,
    });
  });
  it("fences only via the machine with the complete bound operation and checks the response", async () => {
    machineRpc.mockResolvedValueOnce({ data: { state: "fenced", attempt }, error: null });
    await expect(adapter.fenceRegistration(op, attempt)).resolves.toBe("fenced");
    expect(userRpc).not.toHaveBeenCalled();
    expect(machineRpc).toHaveBeenCalledWith("fence_r2_photo_registration", {
      p_request_id: request,
      p_attempt_id: attempt,
      p_actor_id: actor,
      p_shop_id: shop,
      p_product_id: product,
      p_expected_version: null,
      p_digest: op.sha256,
      p_byte_size: 100,
    });
    machineRpc.mockResolvedValueOnce({ data: { state: "fenced", attempt: request }, error: null });
    await expect(adapter.fenceRegistration(op, attempt)).rejects.toThrow();
  });
  it("refuses a mismatched user, physical path, or independently approved project", async () => {
    await expect(adapter.beginAttempt({ ...op, actor: machineId }, attempt)).rejects.toThrow();
    expect(machineRpc).not.toHaveBeenCalled();
    vi.stubEnv("R2_APPROVED_SUPABASE_ORIGIN", "https://different.example.test");
    await expect(adapter.beginAttempt(op, attempt)).rejects.toThrow();
    expect(m.create).not.toHaveBeenCalled();
  });
  it("resolves only exact machine-returned pair and rejects path substitution", async () => {
    expect(await adapter.currentAttempt(product, request)).toBe(attempt);
    expect(machineRpc).toHaveBeenCalledWith("r2_photo_current_for_actor", {
      p_actor_id: actor,
      p_shop_id: shop,
      p_product_id: product,
      p_version: request,
    });
    machineRpc.mockResolvedValueOnce({
      data: { shop, product, version: request, attempt, key: "wrong" },
      error: null,
    });
    await expect(adapter.currentAttempt(product, request)).rejects.toThrow();
  });
  it("does not delete or acknowledge when authorization is revoked after target lookup", async () => {
    m.deletePhoto.mockReset();
    userRpc.mockResolvedValue({
      data: { product, version: request, state: "pending" },
      error: null,
    });
    vi.spyOn(adapter, "authorize")
      .mockResolvedValueOnce({ actor, shop })
      .mockRejectedValueOnce(new Error("revoked"));
    expect(await adapter.cleanup(product, request)).toBe("pending");
    expect(machineRpc).toHaveBeenCalledWith("r2_photo_cleanup_for_request", {
      p_request_id: request,
      p_actor_id: actor,
      p_shop_id: shop,
    });
    expect(m.deletePhoto).not.toHaveBeenCalled();
    expect(machineRpc).not.toHaveBeenCalledWith("accept_r2_photo_cleanup", expect.anything());
  });
});
