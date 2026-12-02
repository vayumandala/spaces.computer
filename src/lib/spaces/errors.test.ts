import { describe, expect, it } from "vitest";
import { describeHostFailure, isAccessDenied, isSpaceAbsent, throwXrpcError, XrpcError } from "./errors";
import { interpretMintFailure } from "./client";

describe("describeHostFailure", () => {
  it("names the host, the method and the space", () => {
    const url =
      "https://spaces-alpha.host.bsky.network/xrpc/com.atproto.space.listWriters?space=at%3Aspace%2Fdid%3Aplc%3Aabc%2Fcomputer.spaces.chat%2F3k&limit=100";
    expect(describeHostFailure(url, 500, "Internal Server Error")).toBe(
      "spaces-alpha.host.bsky.network failed on com.atproto.space.listWriters for at:space/did:plc:abc/computer.spaces.chat/3k: Internal Server Error (HTTP 500)",
    );
  });

  it("leaves out what the URL does not carry", () => {
    expect(describeHostFailure("https://pds.example/xrpc/com.atproto.repo.uploadBlob", 503)).toBe(
      "pds.example failed on com.atproto.repo.uploadBlob: HTTP 503",
    );
    expect(describeHostFailure("", 502, "Bad Gateway")).toBe("The host failed: Bad Gateway (HTTP 502)");
  });
});

describe("throwXrpcError", () => {
  it("keeps a 4xx message as the host wrote it", async () => {
    const res = new Response(JSON.stringify({ error: "NotAuthorized", message: "no" }), { status: 403 });
    await expect(throwXrpcError(res)).rejects.toMatchObject({ status: 403, error: "NotAuthorized", message: "no" });
  });

  it("describes a 5xx with the host", async () => {
    const res = new Response(JSON.stringify({ error: "InternalServerError", message: "Internal Server Error" }), {
      status: 500,
    });
    // A hand-built Response has no URL, so only the status and message appear.
    const e = await throwXrpcError(res).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(XrpcError);
    expect((e as XrpcError).error).toBe("InternalServerError");
    expect((e as XrpcError).message).toBe("The host failed: Internal Server Error (HTTP 500)");
  });
});

describe("a suspended space", () => {
  it.each(["RepoTakendown", "RepoDeactivated"])("reads %s as unknown, not gone or denied", (error) => {
    const e = new XrpcError(400, error, "suspended");
    expect(isSpaceAbsent(e)).toBe(false);
    expect(isAccessDenied(e)).toBe(false);
    expect(interpretMintFailure(e)).toBe("unknown");
  });
});
