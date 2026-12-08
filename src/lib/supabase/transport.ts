/** Credential-bearing Supabase traffic is confined to an independently pinned origin. */
export function canonicalSupabaseOrigin(raw: string, fixture = false): string | null {
  if (fixture && raw === "http://127.0.0.1:54321") return raw;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.supabase\.co$/.test(url.hostname) ||
      url.username ||
      url.password ||
      url.port ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      (raw !== url.origin && raw !== `${url.origin}/`)
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Never report the URL or underlying fetch error: either can contain credentials. */
export function supabaseSafeFetch(
  origin: string,
  options: { timeoutMs?: number } = {},
): typeof fetch {
  return async (input, init) => {
    try {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.origin !== origin || url.username || url.password || url.hash) throw new Error();
      const originalSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const signal = options.timeoutMs
        ? originalSignal
          ? AbortSignal.any([originalSignal, AbortSignal.timeout(options.timeoutMs)])
          : AbortSignal.timeout(options.timeoutMs)
        : init?.signal;
      const response = await fetch(input, {
        ...init,
        ...(options.timeoutMs ? { cache: "no-store", signal } : {}),
        redirect: "error",
      });
      // Also guard against nonconforming/mocked fetch implementations.
      if (response.redirected || (response.status >= 300 && response.status < 400))
        throw new Error();
      return response;
    } catch {
      throw new Error("Supabase request failed.");
    }
  };
}
