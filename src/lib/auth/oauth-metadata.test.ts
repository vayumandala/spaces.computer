import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXPLORER_SCOPES, STOCK_PDS_SCOPES, scopeString } from "@/lib/spaces/scopes";
import { OAUTH_CALLBACK_URL, OAUTH_CLIENT_ID } from "./constants";

function metadata(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`../../../public/${name}`, import.meta.url), "utf8"));
}

describe("public OAuth client metadata", () => {
  it("full-access metadata matches the scopes and URLs in code", () => {
    const m = metadata("oauth-client-metadata.json");
    expect(m.scope).toBe(scopeString(EXPLORER_SCOPES));
    expect(m.client_id).toBe(OAUTH_CLIENT_ID);
    expect(m.redirect_uris).toEqual([OAUTH_CALLBACK_URL]);
  });

  it("basic metadata asks only for the stock scope", () => {
    const m = metadata("oauth-client-metadata-basic.json");
    expect(m.scope).toBe(scopeString(STOCK_PDS_SCOPES));
    expect(m.redirect_uris).toEqual([OAUTH_CALLBACK_URL]);
  });
});
