import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseSafeFetch } from "@/lib/supabase/transport";
import { createMachineSessionCache } from "@/lib/r2-machine-session-cache";
import { assertR2PhotoConfig } from "@/lib/r2-photo-objects";
import { getServerSupabaseConfig } from "@/lib/supabase/server-config";
import { AppError } from "@/lib/errors";
import { photoPath, photoUuid } from "@/lib/product-photos";
import type {
  PhotoOperation,
  PhotoReceipt,
  PhotoReservation,
  PhotoWorkflowAdapter,
} from "@/lib/r2-photo-workflow";

const unavailable = () =>
  new AppError("Photo service unavailable. Retry the same request safely.", 503);
async function timed<T>(work: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(work),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(unavailable()), 10000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function failure(error: { code?: string } | null): never {
  if (error?.code === "42501") throw new AppError("Shop access is no longer available.", 403);
  if (error?.code === "23514") throw new AppError("Photo storage limit reached.", 429);
  if (["23505", "22023"].includes(error?.code ?? ""))
    throw new AppError("Photo changed or request conflicts.", 409);
  throw unavailable();
}

/** Only the dedicated machine client is cached, never a customer client. */
const machineCache = createMachineSessionCache<SupabaseClient>({
  unavailable,
  config: () => {
    const config = getServerSupabaseConfig();
    const email = process.env.R2_MACHINE_EMAIL;
    const password = process.env.R2_MACHINE_PASSWORD;
    const expected = process.env.R2_MACHINE_USER_ID;
    if (
      !config ||
      !email ||
      !password ||
      !expected ||
      !process.env.R2_APPROVED_SUPABASE_ORIGIN ||
      config.url !== process.env.R2_APPROVED_SUPABASE_ORIGIN ||
      process.env.R2_OPERATOR_CONFIG_CONFIRMED !== "yes" ||
      process.env.R2_EXCLUSIVE_WRITER_CONFIRMED !== "yes"
    )
      return null;
    let id: string;
    try {
      id = photoUuid(expected);
      assertR2PhotoConfig();
    } catch {
      return null;
    }
    // Include every input to the independently pinned Auth and R2 config.
    // Values, including secrets, are compared directly and never logged or hashed.
    return {
      url: config.url,
      key: config.key,
      email,
      password,
      expected: id,
      rawExpected: expected,
      rawUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
      publicKey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
      anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      expectedOrigin: process.env.SUPABASE_EXPECTED_ORIGIN,
      approvedOrigin: process.env.R2_APPROVED_SUPABASE_ORIGIN,
      operator: process.env.R2_OPERATOR_CONFIG_CONFIRMED,
      writer: process.env.R2_EXCLUSIVE_WRITER_CONFIRMED,
      endpoint: process.env.R2_ENDPOINT,
      approvedEndpoint: process.env.R2_APPROVED_ENDPOINT,
      bucket: process.env.R2_BUCKET,
      approvedBucket: process.env.R2_APPROVED_BUCKET,
      accessKey: process.env.R2_ACCESS_KEY_ID,
      secretKey: process.env.R2_SECRET_ACCESS_KEY,
      fixture: process.env.R2_TEST_FIXTURE,
      nodeEnv: process.env.NODE_ENV,
      vercel: process.env.VERCEL,
      appUrl: process.env.APP_URL,
    };
  },
  signIn: async (config, unauthorized) => {
    const safeFetch = supabaseSafeFetch(config.url!, { timeoutMs: 10000 });
    const guardedFetch: typeof fetch = async (input, init) => {
      const response = await safeFetch(input, init);
      // HTTP 403 alone is not evidence of a bad machine token: PostgREST
      // also uses it for SQL permission/business denials. Do not read or clone
      // the body here; the SDK consumes and parses it for the RPC below.
      if (response.status === 401) unauthorized();
      return response;
    };
    const authClient = createClient(config.url!, config.key!, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: safeFetch },
    });
    const result = await timed(
      authClient.auth.signInWithPassword({
        email: config.email!,
        password: config.password!,
      }),
    );
    const token = result.data.session?.access_token;
    if (result.error || !token || result.data.user?.id !== config.expected) throw unavailable();
    // An explicit token avoids GoTrue's getSession path, which can refresh even
    // when its background autoRefreshToken option is false.
    const verified = await timed(authClient.auth.getUser(token));
    if (verified.error || verified.data.user?.id !== config.expected) throw unavailable();
    // This separate RPC-only client uses the verified machine access token and
    // never invokes GoTrue getSession or a refresh flow. No customer token enters it.
    const client = createClient(config.url!, config.key!, {
      accessToken: async () => token,
      db: { retry: false },
      global: { fetch: guardedFetch },
    });
    return {
      client,
      expiresAt: (result.data.session?.expires_at ?? NaN) * 1000,
      validate: async () => {
        // A read-only check, before the request dispatches any operation. Do
        // not turn timeouts, 403s or a mismatched identity into a login loop.
        const checked = await timed(authClient.auth.getUser(token));
        if (checked.error) {
          if (
            checked.error.status === 401 ||
            ["bad_jwt", "session_not_found", "session_expired"].includes(checked.error.code ?? "")
          )
            return "invalid" as const;
          throw unavailable();
        }
        if (checked.data.user?.id !== config.expected) throw unavailable();
        return "valid" as const;
      },
    };
  },
});

export class R2PhotoAdapter implements PhotoWorkflowAdapter {
  constructor(
    private readonly user: SupabaseClient,
    private readonly expectedShop: string,
  ) {}
  private session: Promise<SupabaseClient> | undefined;
  private async machine() {
    // Once this request has acquired a client, eviction or rotation must fail
    // this request rather than silently signing in again partway through it.
    const session = await (this.session ??= machineCache.get());
    if (!machineCache.valid(session)) throw unavailable();
    return session;
  }
  private async machineRpc(name: string, args: Record<string, unknown>) {
    const client = await this.machine();
    let result;
    try {
      result = await client.rpc(name, args);
    } catch {
      throw unavailable();
    }
    // Only inspect the SDK's parsed PostgREST error, never log or expose its
    // body. 403/42501 and malformed/unknown 403s affect only this operation.
    // Supabase documents these two codes as JWT errors (normally HTTP 401).
    if (
      result.status === 401 ||
      (result.status === 403 && ["PGRST301", "PGRST303"].includes(result.error?.code ?? ""))
    )
      machineCache.evict(client);
    return result;
  }
  async preflight() {
    await this.machine();
  }

  async authorize(): Promise<{ actor: string; shop: string }> {
    const verified = await this.user.auth.getUser();
    if (verified.error || !verified.data.user) throw new AppError("Sign in to continue.", 401);
    const actor = photoUuid(verified.data.user.id);
    const membership = await this.user
      .from("shop_memberships")
      .select("shop_id,is_active")
      .eq("user_id", actor)
      .eq("shop_id", this.expectedShop)
      .eq("is_active", true)
      .maybeSingle();
    if (membership.error) throw unavailable();
    if (!membership.data) throw new AppError("Shop access is no longer available.", 403);
    return { actor, shop: this.expectedShop };
  }
  async reserve(op: PhotoOperation): Promise<PhotoReservation> {
    const { data, error } = await timed(
      this.user.rpc("reserve_r2_photo", {
        p_shop_id: op.shop,
        p_product_id: op.product,
        p_request_id: op.request,
        p_expected_version: op.expected,
        p_digest: op.sha256,
        p_byte_size: op.size,
      }),
    );
    if (error) failure(error);
    if (data?.state === "pending") return { state: "pending" };
    if (data?.state === "committed")
      return { state: "committed", receipt: { product: data.product, version: data.version } };
    throw unavailable();
  }
  async beginAttempt(op: PhotoOperation, attempt: string): Promise<void> {
    // Reservation is made with the independently authenticated user's JWT.
    // Re-authenticate before exercising the isolated machine privilege.
    const session = await this.authorize();
    if (session.actor !== op.actor || session.shop !== op.shop) throw unavailable();
    const { data, error } = await timed(
      this.machineRpc("begin_r2_photo_attempt", {
        p_request_id: op.request,
        p_attempt_id: attempt,
        p_actor_id: op.actor,
        p_shop_id: op.shop,
        p_product_id: op.product,
        p_expected_version: op.expected,
        p_digest: op.sha256,
        p_byte_size: op.size,
      }),
    );
    if (error) failure(error);
    if (data?.attempt !== attempt || data?.key !== photoPath(op.shop, op.product, attempt))
      throw unavailable();
  }
  async fenceRegistration(op: PhotoOperation, attempt: string): Promise<"fenced"> {
    // This may run after membership revocation: SQL checks the immutable
    // user-bound reservation, not a fresh membership, and requires the machine.
    const { data, error } = await timed(
      this.machineRpc("fence_r2_photo_registration", {
        p_request_id: op.request,
        p_attempt_id: attempt,
        p_actor_id: op.actor,
        p_shop_id: op.shop,
        p_product_id: op.product,
        p_expected_version: op.expected,
        p_digest: op.sha256,
        p_byte_size: op.size,
      }),
    );
    if (error || data?.state !== "fenced" || data?.attempt !== attempt) throw unavailable();
    return "fenced";
  }
  /** Internal only: resolve exactly a version already read under the user's JWT. */
  async currentAttempt(product: string, version: string): Promise<string> {
    const { actor, shop } = await this.authorize();
    const { data, error } = await timed(
      this.machineRpc("r2_photo_current_for_actor", {
        p_actor_id: actor,
        p_shop_id: shop,
        p_product_id: product,
        p_version: version,
      }),
    );
    if (error) failure(error);
    if (!data || data.shop !== shop || data.product !== product || data.version !== version)
      throw new AppError("Photo unavailable.", 404);
    const attempt = photoUuid(data.attempt);
    if (data.key !== photoPath(shop, product, attempt)) throw unavailable();
    return attempt;
  }
  async finalize(op: PhotoOperation, attempt: string): Promise<PhotoReceipt> {
    const { data, error } = await this.machineRpc("finalize_r2_photo", {
      p_request_id: op.request,
      p_attempt_id: attempt,
    });
    if (error) failure(error);
    if (data?.product !== op.product || data?.version !== op.request) throw unavailable();
    return { product: data.product, version: data.version };
  }
  async abandon(op: PhotoOperation, attempt: string): Promise<void> {
    const { error } = await this.machineRpc("abandon_r2_photo_attempt", {
      p_request_id: op.request,
      p_attempt_id: attempt,
    });
    if (error) throw unavailable();
  }
  async cleanup(product: string, request: string): Promise<"none" | "accepted" | "pending"> {
    const { actor, shop } = await this.authorize();
    const status = await this.user.rpc("r2_photo_cleanup_status", { p_request_id: request });
    if (status.error) failure(status.error);
    const receipt = status.data;
    if (
      receipt?.product !== product ||
      receipt?.version !== request ||
      !["none", "accepted", "pending"].includes(receipt?.state)
    )
      throw unavailable();
    if (receipt.state !== "pending") return receipt.state;
    try {
      const target = await this.machineRpc("r2_photo_cleanup_for_request", {
        p_request_id: request,
        p_actor_id: actor,
        p_shop_id: shop,
      });
      if (target.error) throw unavailable();
      // Another cleanup may have completed after status; recheck under user JWT.
      if (!target.data) {
        const check = await this.user.rpc("r2_photo_cleanup_status", { p_request_id: request });
        if (
          !check.error &&
          check.data?.product === product &&
          check.data?.version === request &&
          check.data?.state === "accepted"
        )
          return "accepted";
        return "pending";
      }
      const attempt = photoUuid(target.data.attempt);
      if (target.data.key !== photoPath(shop, product, attempt)) throw unavailable();
      // Only committed predecessors are eligible. This guarantee requires the
      // explicitly confirmed exclusive-writer, no-retry protocol (see ops doc).
      // Recheck immediately before the external delete. Revocation cannot be
      // transactionally locked across the separate database and object service.
      const fresh = await this.authorize();
      if (fresh.actor !== actor || fresh.shop !== shop) return "pending";
      const check = await this.user.rpc("r2_photo_cleanup_status", { p_request_id: request });
      if (
        check.error ||
        check.data?.product !== product ||
        check.data?.version !== request ||
        check.data?.state !== "pending"
      )
        return "pending";
      const { deleteR2Photo } = await import("@/lib/r2-photo-objects");
      await deleteR2Photo({ shop, product, version: attempt });
      const ack = await this.machineRpc("accept_r2_photo_cleanup", { p_attempt_id: attempt });
      if (ack.error || ack.data?.state !== "accepted") return "pending";
      return "accepted";
    } catch {
      return "pending";
    }
  }
}
