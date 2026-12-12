const { chromium, expect } = require("@playwright/test");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const dist = path.join(__dirname, "dist");
const types = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
};
const srv = http.createServer(async (req, res) => {
  try {
    const requestPath = new URL(req.url, "http://127.0.0.1").pathname;
    const file =
      requestPath === "/"
        ? "index.html"
        : /^\/assets\/[A-Za-z0-9_.-]+$/.test(requestPath)
          ? requestPath.slice(1)
          : null;
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    const bytes = await fs.readFile(path.join(dist, file));
    res
      .writeHead(200, {
        "Content-Type": types[path.extname(file)] ?? "application/octet-stream",
      })
      .end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});
async function run() {
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  let browser;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${srv.address().port}`);
    await expect(
      page.getByRole("heading", { name: "Verdant POS Cloud Pilot" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Enter demo shop" }).click();
    await expect(page.getByText("Demo rice • Stock: 10")).toBeVisible();
    await page.getByRole("button", { name: "View sample photo" }).click();
    const image = page.getByRole("img", {
      name: "Illustrated sample rice bag",
    });
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((node) => node.naturalWidth))
      .toBeGreaterThan(0);
    await page.getByRole("button", { name: "Record demo sale" }).click();
    await page.getByRole("button", { name: "Retry same demo sale" }).click();
    await expect(page.getByRole("status")).toHaveText(
      "Demo receipt 001 • Stock: 8",
    );
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(image).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Demo shop inventory" }),
    ).toHaveCount(0);
    console.log(
      "PASS: fixture renderer opens, displays sample image, repeats the demo receipt, and hides inventory on sign-out.",
    );
  } finally {
    if (browser) await browser.close();
    srv.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
