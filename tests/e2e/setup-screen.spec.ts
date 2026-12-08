import { expect, test } from "@playwright/test";

test("unconfigured setup is safe in English and Urdu with night mode", async ({ page }) => {
  await page.goto("/setup");
  await expect(
    page.getByText("This installation is not ready yet.", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Ask your administrator to check the installation instructions before continuing.",
    ),
  ).toBeVisible();
  for (const name of [
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    "SUPABASE_EXPECTED_ORIGIN",
    "NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN",
    "APP_URL",
  ]) {
    await expect(page.locator(".env-example")).toContainText(name);
  }
  await expect(page.locator(".env-example")).toContainText("https://<project>.supabase.co");
  await expect(
    page.getByText(
      "Both expected origins must match the project URL. Rebuild the application after changing the public origin.",
    ),
  ).toBeVisible();
  await expect(page.locator(".setup-steps li").nth(2)).toContainText(
    "Append each path to APP_URL and add both exact URLs separately",
  );
  await expect(page.locator(".setup-steps li").nth(2)).toContainText("/auth/callback");
  await expect(page.locator(".setup-steps li").nth(2)).toContainText("/reset-password");
  await expect(page.locator(".setup-steps li").nth(2)).toContainText(
    "Password recovery goes directly to the reset-password URL.",
  );
  await expect(page.getByRole("link", { name: /Continue to sign in/ })).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/migration|supabase\/migrations/i);
  await page.getByRole("button", { name: "Night mode" }).click();
  await page.getByRole("button", { name: "اردو میں استعمال کریں" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ur");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
  await expect(page.getByText("نظام کی تیاری جانچیں")).toBeVisible();
  await expect(
    page.getByText("پاس ورڈ کی بحالی براہ راست reset-password URL پر جاتی ہے۔"),
  ).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/migration|مائیگریشن/i);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
});
