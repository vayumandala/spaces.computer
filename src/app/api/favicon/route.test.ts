import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const ICO = new Uint8Array([0x00, 0x00, 0x01, 0x00, 1, 0]);

/** Fake DNS-over-HTTPS that resolves every name to one public address. Other requests go to `site`. */
const withDns = (site: (url: string) => Promise<Response>) =>
  vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.startsWith("https://cloudflare-dns.com/")) return site(url);
    const type = new URL(url).searchParams.get("type");
    const Answer = type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [];
    return new Response(JSON.stringify({ Status: 0, Answer }), { status: 200 });
  });

describe("GET /api/favicon", () => {
  beforeEach(() => vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" }));
  afterEach(() => vi.unstubAllGlobals());

  it("fetches nothing outside Workers", async () => {
    vi.stubGlobal("navigator", { userAgent: "Node.js/22" });
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const res = await GET(new Request("https://app.example.com/api/favicon?host=example.com"));
    expect(res.status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });

  it("is a 404 for a host it would not take, asking nobody", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    for (const host of ["", "localhost", "10.0.0.1", "nas.local", "example.com:8080"]) {
      const res = await GET(new Request(`https://app.example.com/api/favicon?host=${encodeURIComponent(host)}`));
      expect(res.status).toBe(404);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("hands back the icon with its own headers only", async () => {
    vi.stubGlobal(
      "fetch",
      withDns(async () =>
        new Response(ICO, {
          status: 200,
          headers: { "content-type": "image/vnd.microsoft.icon", "set-cookie": "a=b", "x-site": "1" },
        }),
      ),
    );
    const res = await GET(new Request("https://app.example.com/api/favicon?host=example.com"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/x-icon");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-site")).toBeNull();
    expect(res.headers.get("cache-control")).toContain("max-age=86400");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ICO);
  });

  it("is a 404 when the site has no icon", async () => {
    vi.stubGlobal("fetch", withDns(async () => new Response("no", { status: 404 })));
    const res = await GET(new Request("https://app.example.com/api/favicon?host=example.com"));
    expect(res.status).toBe(404);
  });

  it("is a 404 for a name that resolves to a private address, without asking the site", async () => {
    const site = vi.fn(async () => new Response(ICO, { status: 200, headers: { "content-type": "image/x-icon" } }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (!url.startsWith("https://cloudflare-dns.com/")) return site();
        const type = new URL(url).searchParams.get("type");
        const Answer = type === "A" ? [{ type: 1, data: "10.0.0.5" }] : [];
        return new Response(JSON.stringify({ Status: 0, Answer }), { status: 200 });
      }),
    );
    const res = await GET(new Request("https://app.example.com/api/favicon?host=intranet.example.com"));
    expect(res.status).toBe(404);
    expect(site).not.toHaveBeenCalled();
  });
});
