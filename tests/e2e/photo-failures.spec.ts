import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import {
  APP_ORIGIN,
  FIXTURE_ORIGIN,
  FIXTURE_CONTROL_HEADER,
  FIXTURE_CONTROL_VALUE,
  FIXTURE_CREDENTIALS,
} from "./fixture-config";

const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
async function login(page: Page, who: "owner" | "staff" | "other" = "owner") {
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS[who].email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS[who].password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
}
async function upload(page: Page, product: string, expected = "none") {
  const version = randomUUID();
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const response = await page.request.put(`/api/products/${product}/photo`, {
    data: image,
    headers: {
      Origin: APP_ORIGIN,
      "Content-Type": "image/png",
      "X-Photo-Request-Id": version,
      "X-Photo-Expected-Version": expected,
    },
  });
  expect(response.status()).toBe(200);
  return version;
}

for (const status of [404, 503]) {
  test(`photo ${status} warns in inventory and card, manual retry recovers`, async ({
    page,
    request,
  }) => {
    const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
    const product = (await reset.json()).fixture.products.rice as string;
    await login(page);
    const version = await upload(page, product);
    let count = 0;
    await page.route(`**/api/products/${product}/photo?v=${version}`, (route) => {
      count++;
      return route.fulfill({ status });
    });
    await page.goto("/inventory");
    const row = page.locator(".inventory-table tbody tr").filter({ hasText: "Fixture Rice" });
    await expect(row.getByText("Photo could not be loaded.")).toBeAttached();
    await row.locator(".product-name-button").click();
    const card = page.getByRole("dialog", { name: "Fixture Rice" });
    await expect(card.getByText("Photo could not be loaded.")).toBeVisible();
    await expect(card.getByRole("button", { name: "Retry loading photo" })).toBeVisible();
    await page.unroute(`**/api/products/${product}/photo?v=${version}`);
    await card.getByRole("button", { name: "Retry loading photo" }).click();
    await expect(card.getByRole("img", { name: "Fixture Rice" })).toHaveAttribute(
      "src",
      new RegExp(version),
    );
    expect(count).toBeLessThanOrEqual(4);
    await card.getByRole("button", { name: "Close", exact: true }).click();
    await page
      .locator(".inventory-table tbody tr")
      .filter({ hasText: "Fixture Soap" })
      .locator(".product-name-button")
      .click();
    const empty = page.getByRole("dialog", { name: "Fixture Soap" });
    await expect(empty.getByText("Photo could not be loaded.")).toHaveCount(0);
    await expect(empty.getByRole("button", { name: "Retry loading photo" })).toHaveCount(0);
  });
}

test("network error marks retained photo stale; access denial clears it and explains recovery", async ({
  page,
  request,
}) => {
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await login(page);
  await upload(page, product);
  await page.goto("/inventory");
  await page
    .locator(".inventory-table tbody tr")
    .filter({ hasText: "Fixture Rice" })
    .locator(".product-name-button")
    .click();
  const card = page.getByRole("dialog", { name: "Fixture Rice" });
  await expect(card.getByRole("img", { name: "Fixture Rice" })).toBeVisible();
  await page.route("**/api/products/photo-versions?**", (route) => route.fulfill({ status: 503 }));
  await page.waitForTimeout(5100);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    card.getByText("Photo status unavailable. The displayed photo may be out of date."),
  ).toBeVisible();
  await expect(card.getByRole("img", { name: "Fixture Rice" })).toBeVisible();
  await page.unroute("**/api/products/photo-versions?**");
  await page.route("**/api/products/photo-versions?**", (route) => route.fulfill({ status: 403 }));
  await card.getByRole("button", { name: "Retry loading photo" }).click();
  await expect(
    card.getByText("Photo access changed. Refresh the page or sign in again."),
  ).toBeVisible();
  await expect(card.locator("img")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Retry loading photo" })).toHaveCount(0);
});

test("cookie-only switch cannot publish batch authorized for a different user", async ({
  page,
  context,
  browser,
  request,
}) => {
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await login(page);
  await upload(page, product);
  const otherContext = await browser.newContext({ baseURL: APP_ORIGIN });
  const other = await otherContext.newPage();
  await login(other, "other");
  const cookies = await otherContext.cookies(APP_ORIGIN);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route("**/api/products/photo-versions?**", async (route) => {
    const response = await route.fetch();
    held = true;
    await gate;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.goto("/inventory", { waitUntil: "domcontentloaded" });
  await expect.poll(() => held).toBe(true);
  await context.addCookies(cookies);
  release();
  await expect(
    page.getByText("Photo access changed. Refresh the page or sign in again."),
  ).toBeVisible();
  await expect(page.locator(`img[src*="${product}"]`)).toHaveCount(0);
  await otherContext.close();
});

test("actual same-user membership switch prevents stale batch publication", async ({
  page,
  browser,
  request,
}) => {
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  const ownerContext = await browser.newContext({ baseURL: APP_ORIGIN });
  const owner = await ownerContext.newPage();
  await login(owner);
  await upload(owner, product);
  await login(page, "staff");
  await page.goto("/inventory");
  await expect(page.locator(`img[src*="${product}"]`)).toBeVisible();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route("**/api/products/photo-versions?**", async (route) => {
    const response = await route.fetch();
    held = true;
    await gate;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.waitForTimeout(5100);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => held).toBe(true);
  expect(
    (
      await request.post(`${FIXTURE_ORIGIN}/__fixture/switch-staff-shop`, { headers: control })
    ).status(),
  ).toBe(200);
  release();
  await expect(
    page.getByText("Photo access changed. Refresh the page or sign in again."),
  ).toBeVisible();
  await expect(page.locator(`img[src*="${product}"]`)).toHaveCount(0);
  await ownerContext.close();
});

test("newest version wins when an actually authorized old batch is delayed", async ({
  page,
  request,
}) => {
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await login(page);
  const a = await upload(page, product);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  let batches = 0;
  await page.route("**/api/products/photo-versions?**", async (route) => {
    batches++;
    if (batches > 1) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    expect(body.photos.find((p: { product_id: string }) => p.product_id === product).version).toBe(
      a,
    );
    held = true;
    await gate;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.goto("/inventory", { waitUntil: "domcontentloaded" });
  await expect.poll(() => held).toBe(true);
  const b = await upload(page, product, a);
  release();
  const image = page.locator(`img[src*="${product}"]`);
  await expect(image).toHaveAttribute("src", new RegExp(b), { timeout: 20000 });
  await expect.poll(() => batches).toBe(2);
  await page.waitForTimeout(1000);
  expect(batches).toBe(2);
});

test("Urdu night narrow card shows accessible photo warning without overflow", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 320, height: 760 });
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.goto("/login");
  await page.getByRole("button", { name: "Night mode" }).click();
  await page.getByRole("button", { name: "اردو میں استعمال کریں" }).click();
  await page.getByLabel("ای میل پتہ", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("پاس ورڈ", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "سائن اِن", exact: true }).click();
  await expect(page.getByRole("heading", { name: "آج کا خلاصہ" })).toBeVisible();
  const version = await upload(page, product);
  await page.route(`**/api/products/${product}/photo?v=${version}`, (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.goto("/inventory");
  const row = page.locator(".inventory-table tbody tr").filter({ hasText: "Fixture Rice" });
  await row.locator(".product-name-button").click();
  const card = page.getByRole("dialog", { name: "Fixture Rice" });
  await expect(card.getByRole("status").getByText("تصویر لوڈ نہیں ہو سکی۔")).toBeVisible();
  await expect(card.getByRole("button", { name: "تصویر دوبارہ لوڈ کریں" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
  expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

test("failed replacement drops decoded old image and warns in the card", async ({
  page,
  request,
}) => {
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await login(page);
  const a = await upload(page, product);
  await page.goto("/inventory");
  const row = page.locator(".inventory-table tbody tr").filter({ hasText: "Fixture Rice" });
  await row.locator(".product-name-button").click();
  const card = page.getByRole("dialog", { name: "Fixture Rice" });
  await expect(card.getByRole("img", { name: "Fixture Rice" })).toHaveAttribute(
    "src",
    new RegExp(a),
  );
  const b = await upload(page, product, a);
  await page.route(`**/api/products/${product}/photo?v=${b}`, (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.waitForTimeout(5100);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(card.getByText("Photo could not be loaded.")).toBeVisible();
  await expect(card.locator("img")).toHaveCount(0);
  await expect(row.locator(`img[src*="${a}"]`)).toHaveCount(0);
  await page.unroute(`**/api/products/${product}/photo?v=${b}`);
  await card.getByRole("button", { name: "Retry loading photo" }).click();
  await expect(card.getByRole("img", { name: "Fixture Rice" })).toHaveAttribute(
    "src",
    new RegExp(b),
  );
});
