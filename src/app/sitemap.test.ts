import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SITE_ORIGIN } from "@/lib/site";
import robots from "./robots";
import sitemap, { SITEMAP_PATHS } from "./sitemap";

describe("what crawlers are told", () => {
  it("lists pages that exist, at their full addresses", () => {
    expect(sitemap().map((entry) => entry.url)).toEqual(SITEMAP_PATHS.map((path) => `${SITE_ORIGIN}${path}`));
    for (const path of SITEMAP_PATHS) {
      const page = fileURLToPath(new URL(`.${path === "/" ? "" : path}/page.tsx`, import.meta.url));
      expect(existsSync(page), path).toBe(true);
    }
  });

  it("points at the sitemap and keeps crawlers out of the explorer, sign-in and data addresses", () => {
    const file = robots();
    expect(file.sitemap).toBe(`${SITE_ORIGIN}/sitemap.xml`);
    expect(file.rules).toEqual({ userAgent: "*", allow: "/", disallow: ["/api/", "/auth/", "/uri/"] });
  });
});
