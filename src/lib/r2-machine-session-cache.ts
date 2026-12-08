import "server-only";

// Private to this server process: no customer JWTs, durable/browser/DB session
// persistence, automatic refresh, or retries. The auth SDK may serialize the
// session into in-memory storage; access and refresh tokens can remain in server
// memory until their references are released and garbage collected.
type Config = Readonly<Record<string, string | undefined>>;
type Session<C> = {
  client: C;
  expiresAt: number;
  // Invoked once per independent acquisition of an already-cached client.
  // "invalid" means confirmed authentication failure, never network/403 ambiguity.
  validate: () => Promise<"valid" | "invalid">;
};

export function createMachineSessionCache<C>(options: {
  config: () => Config | null;
  signIn: (config: Config, unauthorized: () => void) => Promise<Session<C>>;
  unavailable: () => Error;
  now?: () => number;
  ageNow?: () => number;
}) {
  const now = options.now ?? Date.now;
  const ageNow = options.ageNow ?? (() => performance.now());
  let generation = 0;
  let snapshot: Config | null = null;
  let ready: (Session<C> & { maxAgeAt: number }) | null = null;
  let pending: Promise<Session<C>> | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  const equal = (a: Config, b: Config) => {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
  };
  function clear(clearPending = true) {
    generation++;
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = null;
    snapshot = null;
    ready = null;
    if (clearPending) pending = null;
  }
  function checkConfig(): Config {
    let config: Config | null;
    try {
      config = options.config();
    } catch {
      config = null;
    }
    if (!config) {
      clear();
      throw options.unavailable();
    }
    if (snapshot && !equal(snapshot, config)) clear();
    if (!snapshot) snapshot = config;
    return config;
  }
  function valid(client: C): boolean {
    checkConfig();
    if (!ready || ready.client !== client) return false;
    if (now() >= ready.expiresAt || ageNow() >= ready.maxAgeAt) {
      clear();
      return false;
    }
    return true;
  }
  async function login(config: Config, current: number): Promise<Session<C>> {
    const started = now();
    const ageStarted = ageNow();
    const unauthorized = () => {
      if (generation === current) clear();
    };
    const session = await options.signIn(config, unauthorized);
    checkConfig();
    if (generation !== current) throw options.unavailable();
    if (!Number.isFinite(session.expiresAt)) throw options.unavailable();
    const expiresAt = Math.min(session.expiresAt - 30_000, started + 5 * 60_000);
    if (expiresAt <= now() || ageNow() >= ageStarted + 5 * 60_000) throw options.unavailable();
    ready = { ...session, expiresAt, maxAgeAt: ageStarted + 5 * 60_000 };
    const remaining = Math.max(0, Math.min(expiresAt - now(), ready.maxAgeAt - ageNow()));
    expiryTimer = setTimeout(() => {
      if (generation === current) clear();
    }, remaining);
    expiryTimer.unref?.();
    return ready;
  }
  async function get(): Promise<C> {
    let config = checkConfig();
    if (ready && (now() >= ready.expiresAt || ageNow() >= ready.maxAgeAt)) {
      clear();
      config = checkConfig();
    }
    if (!pending) {
      const current = generation;
      const cached = ready;
      const attempt = (async () => {
        let ownedGeneration = current;
        try {
          if (cached) {
            const result = await cached.validate();
            checkConfig();
            if (generation !== current || !valid(cached.client)) throw options.unavailable();
            if (result === "valid") return cached;
            if (result !== "invalid") throw options.unavailable();
            // Preserve this acquisition's shared promise while replacing the
            // invalid generation. No operation has been dispatched yet.
            clear(false);
            config = checkConfig();
            ownedGeneration = generation;
          }
          return await login(config, ownedGeneration);
        } catch {
          // A failed read-only validation is not proof of invalid credentials.
          // Retain a still-current cached generation for the next request.
          if ((!cached || !ready) && generation === ownedGeneration) clear();
          throw options.unavailable();
        }
      })();
      pending = attempt;
      // A settled validation is not a TTL: the next non-overlapping request
      // must check again. Avoid one waiter's cleanup clearing a newer promise.
      void attempt.then(
        () => {
          if (pending === attempt) pending = null;
        },
        () => {
          if (pending === attempt) pending = null;
        },
      );
    }
    const session = await pending;
    if (!valid(session.client)) throw options.unavailable();
    return session.client;
  }
  return {
    get,
    valid,
    evict: (client: C) => {
      if (ready?.client === client) clear();
    },
  };
}
