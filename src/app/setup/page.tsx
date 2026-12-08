import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SetupView } from "@/components/setup-view";
import { isServerSupabaseConfigured } from "@/lib/supabase/server-config";

export const metadata: Metadata = { title: "Project setup" };
export default function SetupPage() {
  if (isServerSupabaseConfigured()) redirect("/login");
  return <SetupView />;
}
