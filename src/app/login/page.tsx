import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthView } from "@/components/auth-view";
import { isServerSupabaseConfigured } from "@/lib/supabase/server-config";

export const metadata: Metadata = { title: "Sign in" };
export default function LoginPage() {
  if (!isServerSupabaseConfigured()) redirect("/setup");
  return <AuthView mode="login" />;
}
