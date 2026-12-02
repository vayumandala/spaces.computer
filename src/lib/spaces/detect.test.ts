import { afterEach, describe, expect, it, vi } from "vitest";
import { detectSpacesSupport } from "./detect";

const PDS = "https://pds.example";

/** Fake fetch returning a status and JSON body per XRPC method. Other URLs fail. */
function stubHost(answers: Record<string, { status: number; body: unknown }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const nsid = new URL(input).pathname.replace("/xrpc/", "");
      const answer = answers[nsid];
      if (!answer) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    }),
  );
}

const DESCRIBE = "com.atproto.server.describeServer";
const GET_SPACE = "com.atproto.space.getSpace";
const AUTH_WALL = { status: 401, body: { error: "AuthMissing", message: "Authentication Required" } };
const VALIDATED = { status: 400, body: { error: "InvalidRequest", message: "Missing required key" } };

afterEach(() => vi.unstubAllGlobals());

describe("detectSpacesSupport", () => {
  it("takes the server's word when describeServer carries the flag", async () => {
    stubHost({
      [DESCRIBE]: { status: 200, body: { did: "did:web:pds.example", spacesAlpha: true } },
      [GET_SPACE]: AUTH_WALL,
    });
    expect(await detectSpacesSupport(PDS)).toEqual({
      supported: true,
      evidence: "describeServer carries spacesAlpha: true",
    });
  });

  it("still finds spaces on a server that does not set the flag", async () => {
    stubHost({
      [DESCRIBE]: { status: 200, body: { did: "did:web:pds.example" } },
      [GET_SPACE]: VALIDATED,
    });
    expect((await detectSpacesSupport(PDS)).supported).toBe(true);
  });

  it("reports a stock PDS as unsupported", async () => {
    stubHost({
      [DESCRIBE]: { status: 200, body: { did: "did:web:pds.example" } },
      [GET_SPACE]: AUTH_WALL,
    });
    expect((await detectSpacesSupport(PDS)).supported).toBe(false);
  });

  it("does not read a flag that is anything but true", async () => {
    stubHost({
      [DESCRIBE]: { status: 200, body: { spacesAlpha: "true" } },
      [GET_SPACE]: AUTH_WALL,
    });
    expect((await detectSpacesSupport(PDS)).supported).toBe(false);
  });

  it("falls back to the probe when describeServer cannot be read", async () => {
    stubHost({ [GET_SPACE]: VALIDATED });
    expect((await detectSpacesSupport(PDS)).supported).toBe(true);
  });

  it("is undecided when the PDS cannot be reached", async () => {
    stubHost({});
    expect(await detectSpacesSupport(PDS)).toEqual({ supported: null, evidence: "PDS unreachable" });
  });
});
