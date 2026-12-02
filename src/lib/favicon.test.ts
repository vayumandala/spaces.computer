import { describe, expect, it, vi } from "vitest";
import { faviconHost, faviconSrc, fetchFavicon, imageTypeOf, MAX_FAVICON_BYTES } from "./favicon";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ICO = new Uint8Array([0x00, 0x00, 0x01, 0x00, 1, 0]);

describe("faviconHost", () => {
  it("takes a public dotted name, lower-cased", () => {
    expect(faviconHost("Example.com")).toBe("example.com");
    expect(faviconHost("www.example.co.uk.")).toBe("www.example.co.uk");
    expect(faviconHost("xn--bcher-kva.example.com")).toBe("xn--bcher-kva.example.com");
  });

  it.each([
    "",
    "localhost",
    "intranet",
    "127.0.0.1",
    "10.0.0.1",
    "[::1]",
    "::1",
    "example.com:8443",
    "printer.local",
    "router.lan",
    "nas.home.arpa",
    "db.internal",
    "app.localhost",
    "example.test",
    "user@example.com",
    "example.com/path",
    "exa mple.com",
    `${"a".repeat(250)}.com`,
  ])("refuses %j", (host) => {
    expect(faviconHost(host)).toBeNull();
  });

  it("refuses anything that is not a string", () => {
    expect(faviconHost(null)).toBeNull();
    expect(faviconHost(undefined)).toBeNull();
  });
});

describe("faviconSrc", () => {
  it("points at the app's own route, host only", () => {
    expect(faviconSrc("https://example.com/a/b?c=d#e")).toBe("/api/favicon?host=example.com");
    expect(faviconSrc("http://Example.com:8080/")).toBe("/api/favicon?host=example.com");
  });

  it("has nothing for other schemes or local hosts", () => {
    expect(faviconSrc("at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa")).toBeNull();
    expect(faviconSrc("ftp://example.com/")).toBeNull();
    expect(faviconSrc("http://192.168.1.1/")).toBeNull();
    expect(faviconSrc("http://localhost:3000/")).toBeNull();
    expect(faviconSrc("not a url")).toBeNull();
  });
});

describe("imageTypeOf", () => {
  it("knows icons and the common pictures by their bytes", () => {
    expect(imageTypeOf(ICO)).toBe("image/x-icon");
    expect(imageTypeOf(PNG)).toBe("image/png");
    expect(imageTypeOf(new TextEncoder().encode("GIF89a..."))).toBe("image/gif");
    expect(imageTypeOf(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(imageTypeOf(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
  });

  it("takes SVG, HTML and anything else for nothing", () => {
    expect(imageTypeOf(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(imageTypeOf(new TextEncoder().encode("<!doctype html>"))).toBeNull();
    expect(imageTypeOf(new Uint8Array())).toBeNull();
  });
});

describe("fetchFavicon", () => {
  const pub = async () => true;
  const ok = (body: BodyInit | null, headers: Record<string, string> = { "content-type": "image/x-icon" }) =>
    new Response(body, { status: 200, headers });
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

  it("asks https://<host>/favicon.ico, with no redirect followed by fetch itself", async () => {
    const f = vi.fn(async () => ok(ICO));
    expect(await fetchFavicon("example.com", f as unknown as typeof fetch, pub)).toEqual({ bytes: ICO, type: "image/x-icon" });
    const [url, init] = f.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://example.com/favicon.ico");
    expect(init.redirect).toBe("manual");
  });

  it("types the answer by its bytes, not by what the site said", async () => {
    const f = vi.fn(async () => ok(PNG, { "content-type": "image/x-icon" }));
    expect((await fetchFavicon("example.com", f as unknown as typeof fetch, pub))?.type).toBe("image/png");
  });

  it("asks nothing for a host it would not take", async () => {
    const f = vi.fn();
    expect(await fetchFavicon("127.0.0.1", f as unknown as typeof fetch, pub)).toBeNull();
    expect(await fetchFavicon("Example.com", f as unknown as typeof fetch, pub)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("follows a redirect only to https on the same host, twice at most", async () => {
    const same = vi.fn().mockResolvedValueOnce(redirect("/static/icon.ico")).mockResolvedValueOnce(ok(ICO));
    expect(await fetchFavicon("example.com", same as unknown as typeof fetch, pub)).not.toBeNull();
    expect(String(same.mock.calls[1][0])).toBe("https://example.com/static/icon.ico");

    for (const elsewhere of [
      "https://other.example.com/favicon.ico",
      "http://example.com/favicon.ico",
      "https://example.com:8443/favicon.ico",
      "https://user@example.com/favicon.ico",
    ]) {
      const f = vi.fn().mockResolvedValueOnce(redirect(elsewhere)).mockResolvedValue(ok(ICO));
      expect(await fetchFavicon("example.com", f as unknown as typeof fetch, pub)).toBeNull();
      expect(f).toHaveBeenCalledTimes(1);
    }

    const loop = vi.fn(async () => redirect("/favicon.ico"));
    expect(await fetchFavicon("example.com", loop as unknown as typeof fetch, pub)).toBeNull();
    expect(loop).toHaveBeenCalledTimes(3);
  });

  it("takes nothing that is not a small picture", async () => {
    const cases: Response[] = [
      new Response(ICO, { status: 404, headers: { "content-type": "image/x-icon" } }),
      ok(ICO, { "content-type": "text/html" }),
      ok(ICO, {}),
      ok(new TextEncoder().encode("<svg/>"), { "content-type": "image/svg+xml" }),
      ok(new TextEncoder().encode("<!doctype html>"), { "content-type": "image/png" }),
      ok(new Uint8Array(MAX_FAVICON_BYTES + 1), { "content-type": "image/png" }),
      ok(new Uint8Array(MAX_FAVICON_BYTES + 1), {
        "content-type": "image/png",
        "content-length": String(MAX_FAVICON_BYTES + 1),
      }),
      ok(null),
    ];
    for (const res of cases) {
      expect(await fetchFavicon("example.com", (async () => res) as unknown as typeof fetch, pub)).toBeNull();
    }
  });

  it("asks nothing of a host whose name does not resolve to public addresses", async () => {
    const f = vi.fn(async () => ok(ICO));
    expect(await fetchFavicon("example.com", f as unknown as typeof fetch, async () => false)).toBeNull();
    expect(
      await fetchFavicon("example.com", f as unknown as typeof fetch, async () => {
        throw new Error("lookup failed");
      }),
    ).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("is nothing when the site cannot be reached", async () => {
    const f = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await fetchFavicon("example.com", f as unknown as typeof fetch, pub)).toBeNull();
  });
});
