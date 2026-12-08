import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { createClient } from "@supabase/supabase-js";
import { productInput, USERS } from "../helpers/database";
import {
  APP_ORIGIN,
  FIXTURE_ORIGIN,
  FIXTURE_CONTROL_HEADER,
  FIXTURE_CONTROL_VALUE,
  FIXTURE_CREDENTIALS,
  FIXTURE_PUBLISHABLE_KEY,
} from "./fixture-config";

test("R2 A→B→C, exact retry, failed cleanup and tenant separation", async ({
  page,
  request,
  browser,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.goto(`${APP_ORIGIN}/login`);
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const data = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const a = randomUUID(),
    b = randomUUID(),
    c = randomUUID();
  const put = (id: string, expected: string) =>
    page.request.put(`/api/products/${product}/photo`, {
      data,
      headers: {
        Origin: APP_ORIGIN,
        "Content-Type": "image/png",
        "X-Photo-Request-Id": id,
        "X-Photo-Expected-Version": expected,
      },
    });
  const count = async () =>
    await (await request.get(`${FIXTURE_ORIGIN}/__fixture/r2-state`, { headers: control })).json();
  expect((await put(a, "none")).status()).toBe(200);
  expect((await count()).count).toBe(1);
  await request.post(`${FIXTURE_ORIGIN}/__fixture/r2-fail-delete`, {
    headers: control,
    data: { fail: true },
  });
  const savedB = await put(b, a);
  expect(savedB.status()).toBe(200);
  expect((await savedB.json()).cleanup).toBe("pending");
  expect((await count()).count).toBe(2);
  await request.post(`${FIXTURE_ORIGIN}/__fixture/r2-fail-delete`, {
    headers: control,
    data: { fail: false },
  });
  const retry = await page.request.post(`/api/products/${product}/photo`, {
    headers: { Origin: APP_ORIGIN, "X-Photo-Request-Id": b },
  });
  expect((await retry.json()).cleanup).toBe("accepted");
  expect((await count()).count).toBe(1);
  expect((await put(c, b)).status()).toBe(200);
  expect((await count()).count).toBe(1);
  const replay = await put(a, "none");
  expect(await replay.json()).toMatchObject({ version: a, current_version: c });
  expect((await count()).putCount).toBe(3);
  expect((await page.request.get(`/api/products/${product}/photo`)).status()).toBe(200);
  const owner = createClient(FIXTURE_ORIGIN, FIXTURE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  expect((await owner.auth.signInWithPassword(FIXTURE_CREDENTIALS.owner)).error).toBeNull();
  const privateColumn = await owner.from("r2_product_photos").select("attempt_id");
  expect(privateColumn.error?.code).toBe("42501");
  const logical = await owner.from("r2_product_photos").select("shop_id,product_id,version");
  expect(logical.error).toBeNull();
  expect(JSON.stringify(logical.data)).not.toContain("attempt_id");
  const directBegin = await owner.rpc("begin_r2_photo_attempt", {
    p_request_id: c,
    p_attempt_id: randomUUID(),
    p_actor_id: USERS.owner,
    p_shop_id: (await reset.json()).fixture.shopId,
    p_product_id: product,
    p_expected_version: b,
    p_digest: "a".repeat(64),
    p_byte_size: 100,
  });
  expect(directBegin.error?.code).toBe("42501");
  const forbidden = await owner.rpc("finalize_r2_photo", {
    p_request_id: c,
    p_attempt_id: randomUUID(),
  });
  expect(forbidden.error?.code).toBe("42501");
  const staff = await browser.newContext({ baseURL: APP_ORIGIN });
  const staffPage = await staff.newPage();
  await staffPage.goto("/login");
  await staffPage
    .getByLabel("Email address", { exact: true })
    .fill(FIXTURE_CREDENTIALS.staff.email);
  await staffPage.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.staff.password);
  await staffPage.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(staffPage.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  expect((await staffPage.request.get(`/api/products/${product}/photo`)).status()).toBe(200);
  expect(
    await (await staffPage.request.get(`/api/products/${product}/photo/cleanup`)).json(),
  ).toEqual({ requests: [] });
  const revoked = await owner.rpc("revoke_staff", {
    p_shop_id: (await reset.json()).fixture.shopId,
    p_user_id: USERS.staff,
    p_reason: "Synthetic test",
    p_request_id: randomUUID(),
  });
  expect(revoked.error).toBeNull();
  expect((await staffPage.request.get(`/api/products/${product}/photo`)).status()).toBe(403);
  expect((await staffPage.request.get(`/api/products/${product}/photo/cleanup`)).status()).toBe(
    403,
  );
  await staff.close();
  await request.post(`${FIXTURE_ORIGIN}/__fixture/r2-corrupt`, { headers: control });
  expect((await page.request.get(`/api/products/${product}/photo`)).status()).toBe(404);

  const other = await browser.newContext({ baseURL: APP_ORIGIN });
  const p = await other.newPage();
  await p.goto("/login");
  await p.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.other.email);
  await p.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.other.password);
  await p.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(p.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  expect((await p.request.get(`/api/products/${product}/photo`)).status()).toBe(404);
  expect((await p.request.get(`/api/products/${product}/photo/cleanup`)).status()).not.toBe(200);
  expect(
    (
      await p.request.post(`/api/products/${product}/photo`, {
        headers: { Origin: APP_ORIGIN, "X-Photo-Request-Id": b },
      })
    ).status(),
  ).toBe(403);
  await other.close();
});

test("Urdu night photo replacement shows localized pending cleanup and retry without another PUT", async ({
  page,
  request,
  browser,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.goto(`${APP_ORIGIN}/login`);
  await page.getByRole("button", { name: "Night mode" }).click();
  await page.getByRole("button", { name: "اردو میں استعمال کریں" }).click();
  await page.getByLabel("ای میل پتہ", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("پاس ورڈ", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "سائن اِن", exact: true }).click();
  await expect(page.getByRole("heading", { name: "آج کا خلاصہ", exact: true })).toBeVisible();
  await expect(page.locator(".daily-tasks .task-card")).toHaveCount(4);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
  const first = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const second = await sharp({ create: { width: 10, height: 10, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
  const a = randomUUID();
  const uploaded = await page.request.put(`/api/products/${product}/photo`, {
    data: first,
    headers: {
      Origin: APP_ORIGIN,
      "Content-Type": "image/png",
      "X-Photo-Request-Id": a,
      "X-Photo-Expected-Version": "none",
    },
  });
  expect(uploaded.status()).toBe(200);
  await request.post(`${FIXTURE_ORIGIN}/__fixture/r2-fail-delete`, {
    headers: control,
    data: { fail: true },
  });
  await page.goto(`${APP_ORIGIN}/inventory`);
  const row = page.locator(".inventory-table tbody tr").filter({ hasText: "Fixture Rice" });
  await row.locator(".product-name-button").click();
  const card = page.getByRole("dialog", { name: "Fixture Rice", exact: true });
  await card
    .getByLabel(/^چیز کی تصویر/)
    .setInputFiles({ name: "blue.png", mimeType: "image/png", buffer: second });
  await card.getByRole("button", { name: "تصویر محفوظ کریں", exact: true }).click();
  await expect(
    card.getByText("تصویر محفوظ ہو گئی؛ پچھلی تصویر کی صفائی ابھی باقی ہے۔", { exact: true }),
  ).toBeVisible();
  const state = async () =>
    await (await request.get(`${FIXTURE_ORIGIN}/__fixture/r2-state`, { headers: control })).json();
  expect((await state()).count).toBe(2);
  const pending = async () =>
    (await page.request.get(`/api/products/${product}/photo/cleanup`)).json();
  const firstPending = await pending();
  expect(firstPending.requests).toHaveLength(1);
  expect(JSON.stringify(firstPending)).not.toContain("attempt");
  const c = randomUUID();
  const newer = await page.request.put(`/api/products/${product}/photo`, {
    data: first,
    headers: {
      Origin: APP_ORIGIN,
      "Content-Type": "image/png",
      "X-Photo-Request-Id": c,
      "X-Photo-Expected-Version": firstPending.requests[0],
    },
  });
  expect((await newer.json()).cleanup).toBe("pending");
  expect((await pending()).requests).toHaveLength(2);
  expect((await state()).count).toBe(3);
  // The receipts belong to the actor and shop; other actors cannot discover or retry them.
  const foreignReceipt = (await pending()).requests[0];
  const staff = await browser.newContext({ baseURL: APP_ORIGIN });
  const staffPage = await staff.newPage();
  await staffPage.goto("/login");
  await staffPage
    .getByLabel("Email address", { exact: true })
    .fill(FIXTURE_CREDENTIALS.staff.email);
  await staffPage.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.staff.password);
  await staffPage.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(staffPage.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  expect(
    await (await staffPage.request.get(`/api/products/${product}/photo/cleanup`)).json(),
  ).toEqual({ requests: [] });
  expect(
    (
      await staffPage.request.post(`/api/products/${product}/photo`, {
        headers: { Origin: APP_ORIGIN, "X-Photo-Request-Id": foreignReceipt },
      })
    ).status(),
  ).not.toBe(200);
  await staff.close();
  const other = await browser.newContext({ baseURL: APP_ORIGIN });
  const otherPage = await other.newPage();
  await otherPage.goto("/login");
  await otherPage
    .getByLabel("Email address", { exact: true })
    .fill(FIXTURE_CREDENTIALS.other.email);
  await otherPage.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.other.password);
  await otherPage.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(otherPage.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  expect((await otherPage.request.get(`/api/products/${product}/photo/cleanup`)).status()).not.toBe(
    200,
  );
  expect(
    (
      await otherPage.request.post(`/api/products/${product}/photo`, {
        headers: { Origin: APP_ORIGIN, "X-Photo-Request-Id": foreignReceipt },
      })
    ).status(),
  ).not.toBe(200);
  await other.close();
  expect((await pending()).requests).toHaveLength(2);
  const writes = (await state()).putCount;
  await page.reload();
  await page
    .locator(".inventory-table tbody tr")
    .filter({ hasText: "Fixture Rice" })
    .locator(".product-name-button")
    .click();
  const retryButton = card.getByRole("button", {
    name: "پچھلی تصویر کی تبدیلی مکمل کریں",
    exact: true,
  });
  await expect(retryButton).toBeVisible();
  const warning = card
    .getByRole("status")
    .filter({ hasText: "تصویر محفوظ ہو گئی؛ پچھلی تصویر کی صفائی ابھی باقی ہے۔" });
  await expect(warning).toBeVisible();
  await expect(card.getByText("تصویر محفوظ ہو گئی۔", { exact: true })).toHaveCount(0);
  await retryButton.click(); // still failing; receipt must remain
  await expect(
    card.getByText("تصویر محفوظ ہو گئی؛ پچھلی تصویر کی صفائی ابھی باقی ہے۔", { exact: true }),
  ).toBeVisible();
  expect((await pending()).requests).toHaveLength(2);
  expect((await state()).count).toBe(3);
  await request.post(`${FIXTURE_ORIGIN}/__fixture/r2-fail-delete`, {
    headers: control,
    data: { fail: false },
  });
  // Hold a retry to exercise rapid clicks, and fail the following discovery.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let postCount = 0;
  await page.route(`**/api/products/${product}/photo`, async (route) => {
    if (route.request().method() === "POST") {
      postCount++;
      await gate;
    }
    await route.continue();
  });
  await page.route(`**/api/products/${product}/photo/cleanup`, (route) =>
    route.fulfill({ status: 503 }),
  );
  await retryButton.click();
  await expect(retryButton).toBeDisabled();
  await retryButton.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect.poll(() => postCount).toBe(1);
  release();
  await expect(
    card.getByText("تصویر کی صفائی کی حالت دستیاب نہیں۔ حالت دوبارہ چیک کریں۔"),
  ).toBeVisible();
  await expect(warning).toBeVisible();
  await expect(card.getByText("تصویر محفوظ ہو گئی۔", { exact: true })).toHaveCount(0);
  await expect.poll(async () => (await pending()).requests.length).toBe(1);
  await page.unroute(`**/api/products/${product}/photo/cleanup`);
  await page.unroute(`**/api/products/${product}/photo`);
  await card.getByRole("button", { name: "صفائی کی حالت دوبارہ چیک کریں", exact: true }).click();
  await expect(retryButton).toBeVisible();
  await expect(warning).toBeVisible();
  await expect(card.getByText("تصویر محفوظ ہو گئی۔", { exact: true })).toHaveCount(0);
  await retryButton.click();
  await expect(retryButton).toBeHidden();
  await expect(warning).toHaveCount(0);
  await expect(card.getByText("تصویر محفوظ ہو گئی۔", { exact: true })).toBeVisible();
  expect((await pending()).requests).toEqual([]);
  expect((await state()).count).toBe(1);
  expect((await state()).putCount).toBe(writes);
  expect((await page.request.get(`/api/products/${product}/photo`)).status()).toBe(200);
});

test("inventory revalidates private versions across sessions only while visible", async ({
  page,
  request,
  browser,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.clock.install();
  await page.goto("/login");
  await page.getByRole("button", { name: "Night mode" }).click();
  await page.getByRole("button", { name: "اردو میں استعمال کریں" }).click();
  await page.getByLabel("ای میل پتہ", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("پاس ورڈ", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "سائن اِن", exact: true }).click();
  await expect(page.getByRole("heading", { name: "آج کا خلاصہ", exact: true })).toBeVisible();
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
  const a = randomUUID(),
    b = randomUUID();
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
  expect((await put(a, "none", red)).status()).toBe(200);
  let batches = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/products/photo-versions?")) batches++;
  });
  await page.goto("/inventory");
  const row = page.locator(".inventory-table tbody tr").filter({ hasText: "Fixture Rice" });
  const photo = row.locator("img.product-photo:visible");
  await expect(photo).toHaveAttribute("src", new RegExp(a));
  await row.locator(".product-name-button").click();
  const card = page.getByRole("dialog", { name: "Fixture Rice", exact: true });
  await card
    .getByLabel(/^چیز کی تصویر/)
    .setInputFiles({ name: "pending.png", mimeType: "image/png", buffer: red });
  expect((await put(b, a, blue)).status()).toBe(200);
  await page.clock.fastForward(6000);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  await expect(photo).toHaveAttribute("src", new RegExp(b));
  await expect(card.locator("img.product-photo:visible")).toHaveAttribute("src", new RegExp(b));
  expect(
    await card.locator('input[type="file"]').evaluate((e: HTMLInputElement) => e.files?.[0]?.name),
  ).toBe("pending.png");
  expect(batches).toBe(2);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(180000);
  expect(batches).toBe(2);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => batches).toBe(3);
  await expect(card.getByRole("button", { name: "تصویر محفوظ کریں" })).toBeEnabled();
  await page.clock.fastForward(60000);
  await expect.poll(() => batches).toBe(4);
  await expect(card.getByRole("button", { name: "تصویر محفوظ کریں" })).toBeEnabled();
  await page.route("**/api/products/photo-versions?**", (route) => route.fulfill({ status: 503 }));
  await page.clock.fastForward(60000);
  await expect.poll(() => batches).toBe(5);
  await expect(card.getByRole("button", { name: "تصویر محفوظ کریں" })).toBeDisabled();
  await expect(photo).toHaveAttribute("src", new RegExp(b));
  await expect(card.locator("img.product-photo:visible")).toHaveAttribute("src", new RegExp(b));
  await page.unroute("**/api/products/photo-versions?**");
  await page.route("**/api/products/photo-versions?**", (route) => route.fulfill({ status: 403 }));
  await page.clock.fastForward(60000);
  await expect.poll(() => batches).toBe(6);
  await expect(photo).toHaveCount(0);
  await expect(card.locator("img.product-photo:visible")).toHaveCount(0);
  expect(
    await card.locator('input[type="file"]').evaluate((e: HTMLInputElement) => e.files?.[0]?.name),
  ).toBe("pending.png");
  await page.unroute("**/api/products/photo-versions?**");
  await page.goto("/");
  await page.clock.fastForward(180000);
  expect(batches).toBe(6);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
  // Hold an old-shop batch open across sign-out and a different user's sign-in.
  await page.goto("/inventory");
  await expect(row.locator("img.product-photo:visible")).toHaveAttribute("src", new RegExp(b));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route("**/api/products/photo-versions?**", async (route) => {
    if (held) return route.continue();
    held = true;
    await gate;
    await route
      .fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ photos: [{ product_id: product, version: b }] }),
      })
      .catch(() => {});
  });
  await page.clock.fastForward(6000);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => held).toBe(true);
  await page.getByRole("button", { name: new RegExp(FIXTURE_CREDENTIALS.owner.email) }).click();
  await page.getByRole("menuitem", { name: "سائن آؤٹ", exact: true }).click();
  await expect(page).toHaveURL(`${APP_ORIGIN}/login`);
  await page.getByLabel("ای میل پتہ", { exact: true }).fill(FIXTURE_CREDENTIALS.other.email);
  await page.getByLabel("پاس ورڈ", { exact: true }).fill(FIXTURE_CREDENTIALS.other.password);
  await page.locator("form").getByRole("button", { name: "سائن اِن", exact: true }).click();
  await page.goto("/inventory");
  release();
  await expect(page.locator(`img[src*="${product}"]`)).toHaveCount(0);
  await page.unroute("**/api/products/photo-versions?**");
  const other = await browser.newContext({ baseURL: APP_ORIGIN });
  const otherPage = await other.newPage();
  await otherPage.goto("/login");
  await otherPage
    .getByLabel("Email address", { exact: true })
    .fill(FIXTURE_CREDENTIALS.other.email);
  await otherPage.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.other.password);
  await otherPage.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await otherPage.goto("/inventory");
  await expect(otherPage.locator(`img[src*="${product}"]`)).toHaveCount(0);
  expect((await otherPage.request.get(`/api/products/${product}/photo`)).status()).toBe(404);
  await staff.close();
  await other.close();
});

test("transient replacement image failure drops the previous photo and retries on revalidation", async ({
  page,
  request,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.clock.install();
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const a = randomUUID(),
    b = randomUUID();
  const put = (id: string, expected: string) =>
    page.request.put(`/api/products/${product}/photo`, {
      data: image,
      headers: {
        Origin: APP_ORIGIN,
        "Content-Type": "image/png",
        "X-Photo-Request-Id": id,
        "X-Photo-Expected-Version": expected,
      },
    });
  expect((await put(a, "none")).status()).toBe(200);
  await page.goto("/inventory");
  const visible = page
    .locator(".inventory-table tbody tr")
    .filter({ hasText: "Fixture Rice" })
    .locator("img.product-photo:visible");
  await expect(visible).toHaveAttribute("src", new RegExp(a));
  await expect
    .poll(() => visible.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  await visible.evaluate((img: HTMLImageElement) => {
    img.dataset.originalImage = "yes";
  });
  let failed = 0;
  await page.route(`**/api/products/${product}/photo?v=${b}`, (route) => {
    failed++;
    return route.fulfill({ status: 503 });
  });
  expect((await put(b, a)).status()).toBe(200);
  await page.clock.fastForward(6000);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  // Image errors schedule a bounded metadata refresh rather than a retry burst.
  await expect.poll(() => failed).toBe(1);
  await expect(visible).toHaveCount(0);
  await expect(page.getByText("Photo could not be loaded.")).toBeAttached();
  await page.unroute(`**/api/products/${product}/photo?v=${b}`);
  await page.clock.fastForward(60000);
  await expect(visible).toHaveAttribute("src", new RegExp(b));
});

test("delayed A batch cannot appear after a different account signs in from another tab", async ({
  page,
  request,
  context,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const version = randomUUID();
  expect(
    (
      await page.request.put(`/api/products/${product}/photo`, {
        data: image,
        headers: {
          Origin: APP_ORIGIN,
          "Content-Type": "image/png",
          "X-Photo-Request-Id": version,
          "X-Photo-Expected-Version": "none",
        },
      })
    ).status(),
  ).toBe(200);
  await page.goto("/inventory");
  const oldPhoto = page.locator(`img[src*="${product}"]:visible`);
  await expect(oldPhoto).toHaveAttribute("src", new RegExp(version));
  const replacement = randomUUID();
  expect(
    (
      await page.request.put(`/api/products/${product}/photo`, {
        data: image,
        headers: {
          Origin: APP_ORIGIN,
          "Content-Type": "image/png",
          "X-Photo-Request-Id": replacement,
          "X-Photo-Expected-Version": version,
        },
      })
    ).status(),
  ).toBe(200);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route("**/api/products/photo-versions?**", async (route) => {
    const response = await route.fetch(); // A authorized this response before the switch.
    held = true;
    await gate;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.waitForTimeout(5100);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => held).toBe(true);
  const other = await context.newPage();
  await other.goto("/login");
  await other.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.other.email);
  await other.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.other.password);
  await other.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(other.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(`img[src*="${product}"]`)).toHaveCount(0);
  release();
  await page.waitForTimeout(1500);
  await expect(page.locator(`img[src*="${product}"]`)).toHaveCount(0);
  await other.close();
});

test("overlapping photo remains visible while sorted and filtered batches are delayed", async ({
  page,
  request,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const version = randomUUID();
  expect(
    (
      await page.request.put(`/api/products/${product}/photo`, {
        data: image,
        headers: {
          Origin: APP_ORIGIN,
          "Content-Type": "image/png",
          "X-Photo-Request-Id": version,
          "X-Photo-Expected-Version": "none",
        },
      })
    ).status(),
  ).toBe(200);
  await page.goto("/inventory");
  const photo = page.locator(`img[src*="${product}"]:visible`);
  await expect(photo).toHaveAttribute("src", new RegExp(version));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  await page.route("**/api/products/photo-versions?**", async (route) => {
    held++;
    await gate;
    await route.continue().catch(() => {});
  });
  await page.getByLabel("Sort products").selectOption("stock");
  await expect(page).toHaveURL(/sort=stock/);
  await expect.poll(() => held).toBeGreaterThan(0);
  await expect(photo).toHaveAttribute("src", new RegExp(version));
  await page.getByLabel("Search products").fill("Fixture Rice");
  await page.getByRole("button", { name: "Search inventory" }).click();
  await expect(page).toHaveURL(/q=Fixture/);
  await expect(photo).toHaveAttribute("src", new RegExp(version));
  release();
  await expect(photo).toHaveAttribute("src", new RegExp(version));
});

test("a version mismatch refreshes metadata and converges without a retry loop", async ({
  page,
  request,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const a = randomUUID(),
    b = randomUUID();
  const put = (id: string, expected: string) =>
    page.request.put(`/api/products/${product}/photo`, {
      data: image,
      headers: {
        Origin: APP_ORIGIN,
        "Content-Type": "image/png",
        "X-Photo-Request-Id": id,
        "X-Photo-Expected-Version": expected,
      },
    });
  expect((await put(a, "none")).status()).toBe(200);
  expect((await put(b, a)).status()).toBe(200);
  let batches = 0;
  await page.route("**/api/products/photo-versions?**", async (route) => {
    batches++;
    if (batches !== 1) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    body.photos = body.photos.map((p: { product_id: string; version: string }) =>
      p.product_id === product ? { ...p, version: a } : p,
    );
    await route.fulfill({ response, json: body });
  });
  await page.goto("/inventory");
  const photo = page.locator(`img[src*="${product}"]:visible`);
  await expect(photo).toHaveAttribute("src", new RegExp(b));
  await expect.poll(() => batches).toBe(2);
  await page.waitForTimeout(1000);
  expect(batches).toBe(2);
});

test("pagination excludes old-page photo IDs and reloads the returning page", async ({
  page,
  request,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const fixture = (await reset.json()).fixture;
  const product = fixture.products.rice as string;
  const owner = createClient(FIXTURE_ORIGIN, FIXTURE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  expect((await owner.auth.signInWithPassword(FIXTURE_CREDENTIALS.owner)).error).toBeNull();
  for (let n = 0; n < 25; n++) {
    const result = await owner.rpc("save_product", {
      p_shop_id: fixture.shopId,
      p_product_id: null,
      p_product: productInput({ name: `ZZ Page fixture ${String(n).padStart(2, "0")}` }),
      p_request_id: randomUUID(),
    });
    expect(result.error).toBeNull();
  }
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const version = randomUUID();
  expect(
    (
      await page.request.put(`/api/products/${product}/photo`, {
        data: image,
        headers: {
          Origin: APP_ORIGIN,
          "Content-Type": "image/png",
          "X-Photo-Request-Id": version,
          "X-Photo-Expected-Version": "none",
        },
      })
    ).status(),
  ).toBe(200);
  await page.goto("/inventory");
  await expect(page.locator(`img[src*="${product}"]:visible`)).toHaveAttribute(
    "src",
    new RegExp(version),
  );
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page).toHaveURL(/page=2/);
  await expect(page.locator(`img[src*="${product}"]`)).toHaveCount(0);
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(page.locator(`img[src*="${product}"]:visible`)).toHaveAttribute(
    "src",
    new RegExp(version),
  );
});

test("a newly observed shop mismatch clears the old scope", async ({ page, request }) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const fixture = (await reset.json()).fixture;
  const product = fixture.products.rice as string;
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const version = randomUUID();
  expect(
    (
      await page.request.put(`/api/products/${product}/photo`, {
        data: image,
        headers: {
          Origin: APP_ORIGIN,
          "Content-Type": "image/png",
          "X-Photo-Request-Id": version,
          "X-Photo-Expected-Version": "none",
        },
      })
    ).status(),
  ).toBe(200);
  await page.goto("/inventory");
  const photo = page.locator(`img[src*="${product}"]:visible`);
  await expect(photo).toHaveAttribute("src", new RegExp(version));
  await page.route("**/api/products/photo-session", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, shopId: fixture.otherShopId } });
  });
  await page.waitForTimeout(5100);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(photo).toHaveCount(0);
});

test("invalidating only the cached machine session recovers before the next upload without replay", async ({
  page,
  request,
}) => {
  const control = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers: control });
  const product = (await reset.json()).fixture.products.rice as string;
  await page.goto(`${APP_ORIGIN}/login`);
  await page.getByLabel("Email address", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.email);
  await page.getByLabel("Password", { exact: true }).fill(FIXTURE_CREDENTIALS.owner.password);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const first = randomUUID();
  const second = randomUUID();
  const upload = (id: string, expected: string) =>
    page.request.put(`/api/products/${product}/photo`, {
      data: bytes,
      headers: {
        Origin: APP_ORIGIN,
        "Content-Type": "image/png",
        "X-Photo-Request-Id": id,
        "X-Photo-Expected-Version": expected,
      },
    });
  expect((await upload(first, "none")).status()).toBe(200);
  const prior = await (
    await request.get(`${FIXTURE_ORIGIN}/__fixture/r2-state`, { headers: control })
  ).json();
  expect(prior.putCount).toBe(1);
  const authBefore = await (
    await request.get(`${FIXTURE_ORIGIN}/__fixture/state`, { headers: control })
  ).json();
  const invalidated = await (
    await request.post(`${FIXTURE_ORIGIN}/__fixture/r2-invalidate-machine`, { headers: control })
  ).json();
  expect(invalidated.invalidated).toBe(1);
  const response = await upload(second, first);
  expect(response.status()).toBe(200);
  expect((await response.json()).version).toBe(second);
  const after = await (
    await request.get(`${FIXTURE_ORIGIN}/__fixture/r2-state`, { headers: control })
  ).json();
  expect(after.putCount).toBe(2);
  expect(after.count).toBe(1);
  const authAfter = await (
    await request.get(`${FIXTURE_ORIGIN}/__fixture/state`, { headers: control })
  ).json();
  expect(authAfter.calls.signIn - authBefore.calls.signIn).toBe(1);
});
