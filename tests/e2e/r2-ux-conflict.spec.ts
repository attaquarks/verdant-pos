import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import {
  APP_ORIGIN,
  FIXTURE_ORIGIN,
  FIXTURE_CONTROL_HEADER,
  FIXTURE_CONTROL_VALUE,
  FIXTURE_CREDENTIALS,
} from "./fixture-config";

test("a conflicting replacement refreshes the version, preserves the file and requires an explicit save", async ({
  page,
  request,
  browser,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  const staff = await browser.newContext({ baseURL: APP_ORIGIN });
  const staffPage = await staff.newPage();
  await staffPage.goto("/login");
  await staffPage
    .getByLabel("Email address", { exact: true })
    .fill(FIXTURE_CREDENTIALS.staff.email);
  await staffPage.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.staff.password);
  await staffPage.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(staffPage.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const red = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const blue = await sharp({ create: { width: 10, height: 10, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
  const put = (id: string, expected: string, bytes: Buffer) =>
    staffPage.request.put(`/api/products/${product}/photo`, {
      data: bytes,
      headers: {
        Origin: APP_ORIGIN,
        "Content-Type": "image/png",
        "X-Photo-Request-Id": id,
        "X-Photo-Expected-Version": expected,
      },
    });
  const a = randomUUID(),
    b = randomUUID();
  expect((await put(a, "none", red)).status()).toBe(200);
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await page.goto("/inventory");
  const row = page.locator(".inventory-table tbody tr").filter({ hasText: "Fixture Rice" });
  await expect(row.locator("img.product-photo:visible")).toHaveAttribute("src", new RegExp(a));
  await row.locator(".product-name-button").click();
  const card = page.getByRole("dialog", { name: "Fixture Rice", exact: true });
  await expect(card.locator("img.product-photo:visible")).toHaveAttribute("src", new RegExp(a));
  const details = await card.locator(".product-card-details").innerText();
  const input = card.getByLabel(/^Product photo/);
  await input.setInputFiles({ name: "chosen.png", mimeType: "image/png", buffer: red });
  expect((await put(b, a, blue)).status()).toBe(200);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let versionRequests = 0;
  const uploads: { id: string; expected: string }[] = [];
  await page.route("**/api/products/photo-versions?**", async (route) => {
    versionRequests++;
    await gate;
    await route.fulfill({ status: 503 });
  });
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().includes(`/api/products/${product}/photo`))
      uploads.push({
        id: r.headers()["x-photo-request-id"],
        expected: r.headers()["x-photo-expected-version"],
      });
  });
  const response = page.waitForResponse(
    (r) => r.url().includes(`/api/products/${product}/photo`) && r.request().method() === "PUT",
  );
  await card.getByRole("button", { name: "Save photo", exact: true }).click();
  expect((await response).status()).toBe(409);
  await expect.poll(() => versionRequests).toBe(1);
  await expect(card.getByRole("alert")).toContainText("Review the current photo");
  await expect(card.getByRole("button", { name: "Save photo", exact: true })).toBeDisabled();
  expect(await input.evaluate((e: HTMLInputElement) => e.files?.[0]?.name)).toBe("chosen.png");
  expect(uploads).toHaveLength(1);
  expect(uploads[0].expected).toBe(a);
  release();
  await expect(
    card.getByText("Photo status unavailable. The displayed photo may be out of date."),
  ).toBeVisible();
  await expect(card.getByRole("button", { name: "Save photo", exact: true })).toBeDisabled();
  expect(uploads).toHaveLength(1);
  await page.unroute("**/api/products/photo-versions?**");
  const refreshed = page.waitForResponse(
    (r) => r.url().includes("/api/products/photo-versions?") && r.status() === 200,
  );
  await card.getByRole("button", { name: "Retry loading photo", exact: true }).click();
  await refreshed;
  await expect(card.locator("img.product-photo:visible")).toHaveAttribute("src", new RegExp(b));
  await expect(card.getByRole("button", { name: "Save photo", exact: true })).toBeEnabled();
  expect(uploads).toHaveLength(1); // no automatic destructive retry
  expect(await card.locator(".product-card-details").innerText()).toBe(details);
  expect(await input.evaluate((e: HTMLInputElement) => e.files?.[0]?.name)).toBe("chosen.png");
  const saved = page.waitForResponse(
    (r) => r.url().includes(`/api/products/${product}/photo`) && r.request().method() === "PUT",
  );
  await card.getByRole("button", { name: "Save photo", exact: true }).click();
  expect((await saved).status()).toBe(200);
  await expect(card.getByText("Photo saved.", { exact: true })).toBeVisible();
  expect(uploads).toHaveLength(2);
  expect(uploads[1].id).not.toBe(uploads[0].id);
  expect(uploads[1].expected).toBe(b);
  await expect(card.locator("img.product-photo:visible")).toHaveAttribute(
    "src",
    new RegExp(uploads[1].id),
  );
  const state = await (
    await request.get(`${FIXTURE_ORIGIN}/__fixture/r2-state`, { headers: control })
  ).json();
  expect(state.count).toBe(1);
  expect(state.putCount).toBe(3);
  await staff.close();
});
