import type { Metadata } from "next";
import { isServerSupabaseConfigured } from "@/lib/supabase/server-config";
import { EmailLinkView } from "@/components/email-link-view";
export const metadata: Metadata = { title: "Reset password", referrer: "no-referrer" };
// Public shell only. The form requires a verified, isolated recovery link, not an app cookie.
export default function ResetPasswordPage() {
  if (!isServerSupabaseConfigured()) return <p>Authentication is not configured.</p>;
  return <EmailLinkView recoveryOnly />;
}
