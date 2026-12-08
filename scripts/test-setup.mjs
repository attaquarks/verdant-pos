// Build an intentionally unconfigured app before running the setup-screen test.
// Empty values override any developer-local .env file for these settings.
import { spawnSync } from "node:child_process";
import process from "node:process";

const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", APP_URL: "http://127.0.0.1:3001" };
for (const name of [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN",
  "SUPABASE_EXPECTED_ORIGIN",
  "R2_TEST_FIXTURE",
  "R2_ENDPOINT",
  "R2_BUCKET",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_MACHINE_EMAIL",
  "R2_MACHINE_PASSWORD",
  "R2_MACHINE_USER_ID",
  "R2_APPROVED_SUPABASE_ORIGIN",
  "R2_APPROVED_ENDPOINT",
  "R2_APPROVED_BUCKET",
  "R2_OPERATOR_CONFIG_CONFIRMED",
  "R2_EXCLUSIVE_WRITER_CONFIRMED",
])
  env[name] = "";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
for (const args of [
  ["run", "build"],
  ["exec", "--no", "--", "playwright", "test", "--config=playwright.setup.config.ts"],
]) {
  const result = spawnSync(npm, args, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
