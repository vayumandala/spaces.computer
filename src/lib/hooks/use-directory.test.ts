import { describe, expect, it } from "vitest";
import { tabCompletion } from "./use-directory";

const alice = { handle: "alice.example.com" };
const bob = { handle: "bob.example.com" };

describe("tabCompletion", () => {
  it("completes the text in the field to the first suggestion's handle", () => {
    expect(tabCompletion("ali", true, [alice, bob])).toBe(alice);
    expect(tabCompletion("@Alice.ex", true, [alice])).toBe(alice);
  });

  it("completes nothing while the suggestions are for text typed before", () => {
    // The field changed from "bo" to a full handle, but the results are still for "bo".
    expect(tabCompletion("bo", false, [bob])).toBeNull();
  });

  it("never swaps in a handle the text is not the start of", () => {
    expect(tabCompletion("carol.example.com", true, [alice])).toBeNull();
    expect(tabCompletion("example", true, [alice])).toBeNull();
  });

  it("leaves a handle already typed in full, so Tab moves on", () => {
    expect(tabCompletion("alice.example.com", true, [alice])).toBeNull();
    expect(tabCompletion("", true, [alice])).toBeNull();
    expect(tabCompletion("ali", true, [])).toBeNull();
  });
});
