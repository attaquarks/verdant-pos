import "server-only";
import { getSupabaseConfig } from "@/lib/env";
import { canonicalSupabaseOrigin } from "@/lib/supabase/transport";

/** Independent deployment pin; never expose this module or its value to browsers. */
export function getServerSupabaseConfig(): { url: string; key: string } | null {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const expected = process.env.SUPABASE_EXPECTED_ORIGIN;
  const config = getSupabaseConfig();
  if (!raw || !expected || !config) return null;

  // Next's local end-to-end harness runs `next start` in production mode.
  // This exception is only for its explicitly opted-in, isolated fixture pair.
  const fixture =
    process.env.R2_TEST_FIXTURE === "local-only" &&
    ["test", "development", "production"].includes(process.env.NODE_ENV || "") &&
    process.env.VERCEL === undefined &&
    process.env.APP_URL === "http://127.0.0.1:3000" &&
    raw === "http://127.0.0.1:54321" &&
    expected === raw;
  const origin = canonicalSupabaseOrigin(raw, fixture);
  if (!origin || origin !== canonicalSupabaseOrigin(expected, fixture) || config.url !== origin)
    return null;
  return config;
}

export function isServerSupabaseConfigured(): boolean {
  return getServerSupabaseConfig() !== null;
}
