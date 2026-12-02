import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hostOf, httpsUrl, LINK_PREVIEW_IMAGE, SITE_ORIGIN, SOURCE_URL } from "./site";

describe("the link preview picture", () => {
  it("is a PNG in public/ of the size the page declares", () => {
    const file = readFileSync(fileURLToPath(new URL(`../../public${LINK_PREVIEW_IMAGE.url}`, import.meta.url)));
    expect(file.subarray(0, 8).toString("latin1")).toBe("\x89PNG\r\n\x1a\n");
    // The header chunk comes first: width and height follow its name.
    expect(file.subarray(12, 16).toString("latin1")).toBe("IHDR");
    expect({ width: file.readUInt32BE(16), height: file.readUInt32BE(20) }).toEqual({
      width: LINK_PREVIEW_IMAGE.width,
      height: LINK_PREVIEW_IMAGE.height,
    });
  });
});

describe("httpsUrl", () => {
  it("keeps an https address with a host", () => {
    expect(httpsUrl("https://example.org/repo")).toBe("https://example.org/repo");
    expect(httpsUrl("  https://example.org/repo ")).toBe("https://example.org/repo");
  });

  it("returns nothing for anything else", () => {
    for (const value of ["", "   ", "http://example.org", "javascript:alert(1)", "https://?", "https://", "example.org/repo", "ftp://example.org"]) {
      expect(httpsUrl(value)).toBe("");
    }
  });
});

describe("hostOf", () => {
  it("reads the host of a full address", () => {
    expect(hostOf("https://directory.example.org/typeahead")).toBe("directory.example.org");
  });

  it("reads a relative address as this site's own host", () => {
    expect(hostOf("/directory")).toBe(new URL(SITE_ORIGIN).host);
  });

  it("returns nothing for an address it can't read", () => {
    expect(hostOf("https://")).toBe("");
  });
});

describe("the source link in About this computer", () => {
  it("is an https address, or empty when the build turns it off", () => {
    expect(SOURCE_URL === "" || new URL(SOURCE_URL).protocol === "https:").toBe(true);
  });
});
