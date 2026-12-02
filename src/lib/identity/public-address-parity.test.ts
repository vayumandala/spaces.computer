import { describe, expect, it } from "vitest";
import { ADDRESS_FIXTURES, isPublicAddress as syncerIsPublic } from "../../../services/syncer/public-address.mjs";
import { isPublicAddress } from "./resolve";

// The browser and the syncer reject the same addresses.
describe("public address policy, browser and syncer", () => {
  it.each(ADDRESS_FIXTURES)("%s is public: %s", (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected);
    expect(syncerIsPublic(address)).toBe(expected);
  });
});
