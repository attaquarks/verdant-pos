import { supabaseSafeFetch } from "@/lib/supabase/transport";
import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { getServerSupabaseConfig } from "@/lib/supabase/server-config";
import { authCookiesSecure } from "@/lib/auth-cookie-options";

export async function createServerSupabase() {
  const config = getServerSupabaseConfig();
  if (!config) throw new Error("Supabase is not configured.");
  const cookieStore = await cookies();
  return createServerClient(config.url, config.key, {
    global: { fetch: supabaseSafeFetch(config.url) },
    cookieOptions: { secure: authCookiesSecure(process.env.APP_URL) },
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(values) {
        try {
          values.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
        } catch {
          // Server Components cannot write cookies. The proxy refreshes them before rendering.
        }
      },
    },
  });
}
