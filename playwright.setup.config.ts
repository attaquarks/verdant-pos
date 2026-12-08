import { defineConfig, devices } from "@playwright/test";
import chromium from "@sparticuz/chromium";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "setup-screen.spec.ts",
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:3001",
    ...devices["Desktop Chrome"],
    launchOptions: { executablePath: await chromium.executablePath(), args: chromium.args },
  },
  webServer: {
    command: "npm start -- --port 3001",
    url: "http://127.0.0.1:3001/setup",
    reuseExistingServer: false,
    timeout: 60000,
    env: {
      NEXT_PUBLIC_SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
      SUPABASE_EXPECTED_ORIGIN: "",
      APP_URL: "http://127.0.0.1:3001",
    },
  },
});
