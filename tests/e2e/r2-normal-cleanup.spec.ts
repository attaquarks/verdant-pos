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

test("normal A to B to C retires exactly each predecessor and keeps the current object", async ({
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
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const keys: string[] = [];
  for (const [i, id] of ids.entries()) {
    const response = await page.request.put(`/api/products/${product}/photo`, {
      data: bytes,
      headers: {
        Origin: APP_ORIGIN,
        "Content-Type": "image/png",
        "X-Photo-Request-Id": id,
        "X-Photo-Expected-Version": i === 0 ? "none" : ids[i - 1],
      },
    });
    expect(response.status()).toBe(200);
    expect((await response.json()).cleanup).toBe(i === 0 ? "none" : "accepted");
    const state = await (
      await request.get(`${FIXTURE_ORIGIN}/__fixture/r2-state`, { headers: control })
    ).json();
    expect(state.count).toBe(1);
    expect(state.keys).toHaveLength(1);
    expect(state.putCount).toBe(i + 1);
    expect(keys).not.toContain(state.keys[0]);
    keys.push(state.keys[0]);
  }
  const last = await (
    await request.get(`${FIXTURE_ORIGIN}/__fixture/r2-state`, { headers: control })
  ).json();
  expect(last.keys).toEqual([keys[2]]);
  expect(last.keys).not.toContain(keys[0]);
  expect(last.keys).not.toContain(keys[1]);
});
