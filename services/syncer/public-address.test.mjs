import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ADDRESS_FIXTURES, isPublicAddress } from "./public-address.mjs";

describe("public address policy", () => {
  for (const [address, expected] of ADDRESS_FIXTURES) {
    it(`${address} is ${expected ? "public" : "not public"}`, () => {
      assert.equal(isPublicAddress(address), expected);
    });
  }
});
