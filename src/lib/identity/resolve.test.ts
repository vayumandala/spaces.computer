import { afterEach, describe, expect, it, vi } from "vitest";
import { asDid, isPublicAddress, resolveDidDocument, resolveIdentity, resolvesToPublicAddresses } from "./resolve";

describe("asDid", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns a DID untouched without any lookup", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(asDid("did:plc:abc")).resolves.toBe("did:plc:abc");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves a handle-form author to its DID", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ did: "did:plc:handleowner" }), { status: 200 })),
    );
    await expect(asDid("alice.example.test")).resolves.toBe("did:plc:handleowner");
  });

  it("is null for a handle nobody answers for", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 400 })));
    await expect(asDid("nobody.example.test")).resolves.toBeNull();
  });
});

describe("resolveDidDocument", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps a good cached document when a forced lookup fails", async () => {
    const did = "did:plc:cachekeptcachekeptcachek";
    const doc = { id: did, verificationMethod: [] };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(doc), { status: 200 })));
    expect(await resolveDidDocument(did)).toEqual(doc);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    expect(await resolveDidDocument(did, true)).toBeNull();
    expect(await resolveDidDocument(did)).toEqual(doc);
  });

  it("asks only public hostnames for a did:web document", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      new Response(JSON.stringify({ id: `did:web:${new URL(url).hostname}` }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    for (const did of [
      "did:web:printer.local",
      "did:web:nas.home.arpa",
      "did:web:home.arpa",
      "did:web:db.internal",
      "did:web:example.com%3A8443",
      "did:web:localhost",
    ]) {
      expect(await resolveDidDocument(did, true)).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await resolveDidDocument("did:web:app.example.org", true)).toEqual({ id: "did:web:app.example.org" });
    expect(fetchMock).toHaveBeenCalledWith("https://app.example.org/.well-known/did.json", expect.anything());
  });
});

describe("resolveIdentity handle", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is shown in lower case whatever case the DID document writes it in", async () => {
    const did = "did:plc:ffffffffffffffffffffffff";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("resolveHandle")
          ? new Response(JSON.stringify({ did }), { status: 200 })
          : new Response(JSON.stringify({ id: did, alsoKnownAs: ["at://aIice.Example.test"], service: [] }), { status: 200 }),
      ),
    );
    expect((await resolveIdentity(did))?.handle).toBe("aiice.example.test");
  });
});

describe("resolveIdentity service endpoint", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function pdsFor(did: string, endpoint: string): Promise<string | null> {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: did,
            service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: endpoint }],
          }),
          { status: 200 },
        ),
      ),
    );
    return (await resolveIdentity(did))?.pds ?? null;
  }

  it("accepts a public https host", async () => {
    expect(await pdsFor("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", "https://pds.example.test")).toBe("https://pds.example.test");
  });

  it("turns away http, IP literals, single-label hosts and userinfo", async () => {
    expect(await pdsFor("did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", "http://pds.example.test")).toBeNull();
    expect(await pdsFor("did:plc:cccccccccccccccccccccccc", "https://10.0.0.5")).toBeNull();
    expect(await pdsFor("did:plc:dddddddddddddddddddddddd", "https://localhost")).toBeNull();
    expect(await pdsFor("did:plc:eeeeeeeeeeeeeeeeeeeeeeee", "https://user:pw@pds.example.test")).toBeNull();
  });
});

describe("isPublicAddress", () => {
  it.each([
    "1.1.1.1",
    "93.184.216.34",
    "172.32.0.1",
    "100.128.0.1",
    "2606:4700:4700::1111",
    "2a00:1450:4001:82a::200e",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
  ])("takes %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1",
    "::127.0.0.1",
    "fe80::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "ff02::1",
    "fec0::1",
    "100::1",
    "2001:db8::1",
    "2001::1",
    "2002:7f00:1::1",
    "3fff::1",
  ])("refuses %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(["", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "1::2::3", "12345::1", "1:2:3:4:5:6:7:8:9", "example.com"])(
    "refuses %j, which is not an address",
    (ip) => {
      expect(isPublicAddress(ip)).toBe(false);
    },
  );
});

describe("resolvesToPublicAddresses", () => {
  /** Fake DNS-over-HTTPS with a set answer per record type. */
  const doh = (answers: Record<string, { type: number; data: string }[] | number>) =>
    vi.fn(async (url: string) => {
      const type = new URL(url).searchParams.get("type")!;
      const a = answers[type] ?? [];
      return typeof a === "number"
        ? new Response("{}", { status: a })
        : new Response(JSON.stringify({ Status: 0, Answer: a }), { status: 200 });
    }) as unknown as typeof fetch;

  it("is true when every address is public, CNAMEs aside", async () => {
    const f = doh({
      A: [
        { type: 5, data: "cdn.example.net." },
        { type: 1, data: "93.184.216.34" },
      ],
      AAAA: [{ type: 28, data: "2606:2800:220:1:248:1893:25c8:1946" }],
    });
    expect(await resolvesToPublicAddresses("example.com", f)).toBe(true);
  });

  it("asks without redirect: \"error\", which Workers rejects, and refuses a redirect", async () => {
    const f = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }),
    );
    expect(await resolvesToPublicAddresses("example.com", f as unknown as typeof fetch)).toBe(false);
    expect(f).toHaveBeenCalledTimes(2);
    for (const [, init] of f.mock.calls) expect(init?.redirect).toBe("manual");
  });

  it("is false when any address is not public", async () => {
    expect(
      await resolvesToPublicAddresses(
        "example.com",
        doh({ A: [{ type: 1, data: "93.184.216.34" }], AAAA: [{ type: 28, data: "::1" }] }),
      ),
    ).toBe(false);
    expect(await resolvesToPublicAddresses("example.com", doh({ A: [{ type: 1, data: "192.168.0.10" }] }))).toBe(false);
  });

  it("is false when the name has no address, or the lookup fails", async () => {
    expect(await resolvesToPublicAddresses("example.com", doh({}))).toBe(false);
    expect(await resolvesToPublicAddresses("example.com", doh({ A: [{ type: 1, data: "1.1.1.1" }], AAAA: 503 }))).toBe(false);
    const nx = vi.fn(async () => new Response(JSON.stringify({ Status: 3 }), { status: 200 })) as unknown as typeof fetch;
    expect(await resolvesToPublicAddresses("example.com", nx)).toBe(false);
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await resolvesToPublicAddresses("example.com", down)).toBe(false);
  });

  it("asks nothing for a name that is not public", async () => {
    const f = vi.fn() as unknown as typeof fetch;
    expect(await resolvesToPublicAddresses("localhost", f)).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
});
