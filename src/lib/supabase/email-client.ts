"use client";

import { createClient } from "@supabase/supabase-js";
import { getBrowserSupabaseConfig } from "@/lib/supabase/browser-config";
import { supabaseSafeFetch } from "@/lib/supabase/transport";

/** Email links must work without the requesting browser's PKCE verifier.
 * Never share this client with the cookie-backed application client.
 */
export function createEmailSupabase() {
  const config = getBrowserSupabaseConfig();
  if (!config) throw new Error("Authentication is not configured.");
  return createClient(config.url, config.key, {
    global: { fetch: supabaseSafeFetch(config.url) },
    auth: {
      flowType: "implicit",
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      // Disable BroadcastChannel sharing with the application client too.
      storageKey: "verdant-email-only",
    },
  });
}
