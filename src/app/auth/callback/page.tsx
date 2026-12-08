import type { Metadata } from "next";
import { isServerSupabaseConfigured } from "@/lib/supabase/server-config";
import { EmailLinkView } from "@/components/email-link-view";
export const metadata: Metadata = { title: "Email verification", referrer: "no-referrer" };
export default function EmailCallbackPage() {
  if (!isServerSupabaseConfigured()) return <p>Authentication is not configured.</p>;
  return <EmailLinkView />;
}
