/**
 * Screenshots every signed-out screen of the app. Run after a UI change
 * and review the images.
 *   node tools/sweep.mjs [outDir]      (default .data/sweep)
 */
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";

const OUT = process.argv[2] ?? ".data/sweep";
mkdirSync(OUT, { recursive: true });
// SWEEP_BASE overrides the dev server address.
const BASE = process.env.SWEEP_BASE ?? "http://127.0.0.1:3000";

// Uses installed Google Chrome. SWEEP_BROWSER sets another executable.
const browser = await chromium
  .launch(
    process.env.SWEEP_BROWSER
      ? { executablePath: process.env.SWEEP_BROWSER }
      : { channel: "chrome" },
  )
  .catch(async (e) => {
    console.error(
      `Could not start a browser: ${e.message}\n` +
        "Install Google Chrome, or set SWEEP_BROWSER to a browser executable.",
    );
    process.exit(1);
  });

async function fresh(viewport = { width: 1440, height: 900 }, colorScheme = "dark", url = "/") {
  const page = await browser.newPage({ viewport, colorScheme });
  await page.goto(BASE + url, { waitUntil: "networkidle" });
  await page.waitForTimeout(2200);
  return page;
}
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` });

let page;

// 01 boot splash (early capture) + signed-out desktop with login window
page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(BASE + "/");
await page.waitForTimeout(350);
await shot(page, "01-boot-splash");
await page.waitForTimeout(2200);
await shot(page, "02-signedout-desktop");

// 03 menus
await page.getByRole("button", { name: "Spaces", exact: true }).click();
await page.getByRole("button", { name: /New space/ }).waitFor();
await page.waitForTimeout(250);
await shot(page, "03-spaces-menu");
await page.keyboard.press("Escape");
await page.getByRole("button", { name: "at://", exact: true }).click();
await page.waitForTimeout(250);
await shot(page, "04-at-menu");
// Escape with focus on a menu item puts it back on the menu button.
const atMenu = page.getByRole("button", { name: "at://", exact: true });
const atItem = page.locator(".os-menu a").first();
await atItem.focus();
await page.keyboard.press("Escape");
await atItem.waitFor({ state: "hidden" });
assert(await atMenu.evaluate((button) => button === document.activeElement), "Escape must return focus to the menu button");
// Closing About puts keyboard focus back on the menu it was opened from.
// A dev server passes this either way, because React runs effects twice
// there. A production build (next start) is the real check.
const productMenu = page.getByRole("button", { name: await page.title(), exact: true });
await productMenu.click();
await page.getByRole("button", { name: "About this computer", exact: true }).click();
const about = page.getByRole("dialog", { name: "About this computer" });
await about.waitFor();
await page.keyboard.press("Escape");
await about.waitFor({ state: "hidden" });
assert(await productMenu.evaluate((button) => button === document.activeElement), "About must return focus to the menu");
await page.close();

// 05 light mode
page = await fresh(undefined, "light");
// Same key as THEME_KEY in src/lib/appearance-keys.ts; change both together.
await page.addInitScript(() => localStorage.setItem("atproto-space-os-theme", "light"));
await page.goto(BASE + "/");
await page.waitForTimeout(2400);
await shot(page, "05-light-desktop");
await page.close();

// 06 mobile
page = await fresh({ width: 390, height: 844 });
await shot(page, "06-mobile-desktop");
await page.close();

await browser.close();
console.log("sweep complete:", OUT);
