/**
 * saveEntry against a fake host: two windows with stale copies of the same
 * day both save, and no text is lost.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { XrpcError } from "./errors";

/** Fake host storing one record per rkey. */
const host = new Map<string, { value: Record<string, unknown> }>();
/** When set, reads fail with a 404 that names no error, as a proxy's would. */
let unreachable = false;

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return {
    ...actual,
    createSpaceRecord: vi.fn(async (_f: unknown, input: { rkey?: string; record: unknown }) => {
      if (input.rkey && host.has(input.rkey)) {
        throw new XrpcError(400, "InvalidRequest", "record already exists");
      }
      host.set(input.rkey!, { value: input.record as Record<string, unknown> });
      return { uri: `at://x/${input.rkey}`, cid: "c" };
    }),
    putSpaceRecord: vi.fn(async (_f: unknown, input: { rkey: string; record: unknown }) => {
      host.set(input.rkey, { value: input.record as Record<string, unknown> });
      return { uri: `at://x/${input.rkey}`, cid: "c" };
    }),
    deleteSpaceRecord: vi.fn(async (_f: unknown, input: { rkey: string }) => {
      host.delete(input.rkey);
    }),
    getRecord: vi.fn(async (_f: unknown, _h: unknown, params: { rkey: string }) => {
      if (unreachable) throw new XrpcError(404, "InvalidRequest", "Not Found");
      const r = host.get(params.rkey);
      // The reference PDS returns 400 here, not 404.
      if (!r) throw new XrpcError(400, "InvalidRequest", "Could not locate record: at://x");
      return { uri: `at://x/${params.rkey}`, cid: "c", value: r.value };
    }),
  };
});
vi.mock("./home", async (orig) => {
  const actual = await orig<typeof import("./home")>();
  return {
    ...actual,
    withHomeSpace: async (_did: string, run: (ctx: { fetch: unknown; space: string }) => Promise<unknown>) =>
      run({ fetch: async () => new Response(), space: "at:space/did:plc:me/computer.spaces.home/self" }),
  };
});
vi.mock("./credential", () => ({
  getSpaceCredential: async () => ({ fetch: async () => new Response(), token: "t", key: {} }),
  forgetSpaceCredential: () => {},
}));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: async () => async () => new Response() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: async () => ({ pds: "https://pds.example" }) }));
vi.mock("@/stores/auth", () => ({ useActiveSession: () => null, useAuthStore: () => null }));

const { clearEntry, saveEntry } = await import("./journal");
const { HeldDrafts } = await import("@/lib/held-drafts");

const DID = "did:plc:me";
const DAY = "2026-09-06";
const textOn = (rkey: string) => host.get(rkey)?.value.text;

describe("saveEntry", () => {
  beforeEach(() => host.clear());

  it("creates a day, then rewrites it", async () => {
    const a = await saveEntry(DID, DAY, "Slept in.", undefined, "");
    expect(textOn(DAY)).toBe("Slept in.");
    await saveEntry(DID, DAY, "Slept in. Ran.", a, "Slept in.");
    expect(textOn(DAY)).toBe("Slept in. Ran.");
  });

  it("keeps both texts when two windows both think the day is empty", async () => {
    await saveEntry(DID, DAY, "From the laptop.", undefined, "");
    const merged = await saveEntry(DID, DAY, "From the phone.", undefined, "");
    expect(merged.text).toBe("From the laptop.\n\nFrom the phone.");
    expect(textOn(DAY)).toBe("From the laptop.\n\nFrom the phone.");
  });

  it("keeps both additions when two stale copies save different text", async () => {
    const base = await saveEntry(DID, DAY, "Morning: coffee.", undefined, "");
    const fromLaptop = await saveEntry(DID, DAY, "Morning: coffee.\nRan 5k.", base, base.text);
    expect(textOn(DAY)).toBe("Morning: coffee.\nRan 5k.");
    const fromPhone = await saveEntry(DID, DAY, "Morning: coffee.\nCalled mum.", base, base.text);
    expect(fromPhone.text).toContain("Ran 5k.");
    expect(fromPhone.text).toContain("Called mum.");
    expect(fromPhone.text.split("Morning: coffee.").length).toBe(2);
    expect(textOn(DAY)).toBe(fromPhone.text);
    expect(fromLaptop.createdAt).toBe(fromPhone.createdAt);
  });

  it("keeps a deleted day absent until the user chooses to restore the draft", async () => {
    const entry = await saveEntry(DID, DAY, "Gone soon.", undefined, "");
    host.clear();
    await expect(saveEntry(DID, DAY, "From the laptop.", entry, entry.text)).rejects.toMatchObject({ error: "EntryDeleted" });
    // A refresh can remove the entry from the list before an existing draft is saved.
    await expect(saveEntry(DID, DAY, "From the laptop.", undefined, entry.text)).rejects.toMatchObject({ error: "EntryDeleted" });
    expect(host.has(DAY)).toBe(false);
    await saveEntry(DID, DAY, "From the laptop.", undefined, "");
    expect(textOn(DAY)).toBe("From the laptop.");
  });

  it("reports a 404 that names no record as a failure, not as a deleted entry", async () => {
    const entry = await saveEntry(DID, DAY, "Still here.", undefined, "");
    unreachable = true;
    try {
      await expect(saveEntry(DID, DAY, "Still here. More.", entry, entry.text)).rejects.toMatchObject({ status: 404 });
      await expect(clearEntry(DID, DAY, entry.text)).rejects.toMatchObject({ status: 404 });
    } finally {
      unreachable = false;
    }
    expect(textOn(DAY)).toBe("Still here.");
  });

  it("writes a deletion when the base is what was last sent", async () => {
    const first = await saveEntry(DID, DAY, "Morning: coffee.\nRan 5k.", undefined, "");
    const second = await saveEntry(DID, DAY, "Morning: coffee.", first, "Morning: coffee.\nRan 5k.");
    expect(second.text).toBe("Morning: coffee.");
    expect(textOn(DAY)).toBe("Morning: coffee.");
  });

  it("brings back the removed line when the base is older than what this device wrote", async () => {
    const first = await saveEntry(DID, DAY, "Morning: coffee.", undefined, "");
    await saveEntry(DID, DAY, "Morning: coffee.\nRan 5k.", first, "Morning: coffee.");
    const stale = await saveEntry(DID, DAY, "Morning: coffee.", first, "Morning: coffee.");
    expect(stale.text).toBe("Morning: coffee.\nRan 5k.");
  });

  it("keeps fields another client wrote on the entry", async () => {
    host.set(DAY, { value: { $type: "computer.spaces.journal", text: "Hi.", createdAt: "2026-09-06T08:00:00.000Z", mood: "calm" } });
    const { entryFromRecord } = await import("./journal");
    const entry = entryFromRecord({
      collection: "computer.spaces.journal", rkey: DAY, cid: "c", rev: "", author: DID, value: host.get(DAY)!.value,
    })!;
    host.get(DAY)!.value.mood = "happy";
    await saveEntry(DID, DAY, "Hi. More.", entry, "Hi.");
    expect(host.get(DAY)!.value).toMatchObject({ text: "Hi. More.", mood: "happy" });
  });
});

/** Window state: the editor text and the text the last save sent. */
describe("clearEntry", () => {
  beforeEach(() => host.clear());

  it("deletes a day still holding what was erased", async () => {
    await saveEntry(DID, DAY, "Morning.", undefined, "");
    expect(await clearEntry(DID, DAY, "Morning.")).toBeNull();
    expect(host.has(DAY)).toBe(false);
  });

  it("keeps what another device added since, and deletes nothing", async () => {
    await saveEntry(DID, DAY, "Morning. Walked to the lake.", undefined, "");
    // Erased in a stale copy that only had "Morning."
    const left = await clearEntry(DID, DAY, "Morning.");
    expect(left?.text).toBe(" Walked to the lake.");
    expect(textOn(DAY)).toBe(" Walked to the lake.");
  });

  it("leaves nothing to do for a day that has no entry", async () => {
    expect(await clearEntry(DID, DAY, "")).toBeNull();
  });
});

describe("saving from an editor against another device", () => {
  beforeEach(() => host.clear());
  const phone = (text: string) => host.set(DAY, { value: { ...host.get(DAY)!.value, text } });

  it("keeps remote text when an edit that is not an append follows a merge", async () => {
    let entry = await saveEntry(DID, DAY, "Morning.", undefined, "");
    let sent = "Morning.";
    phone("Morning.\n\nPhone.");
    // Typed before the save ran. Diffs against what was last sent.
    entry = await saveEntry(DID, DAY, "Evening.", entry, sent);
    sent = "Evening.";
    expect(entry.text).toBe("Evening.\n\nPhone.");
    expect(sent).toBe("Evening.");
  });

  it("does not duplicate anything over two remote merges in one queue", async () => {
    let entry = await saveEntry(DID, DAY, "Morning.", undefined, "");
    let sent = "Morning.";
    phone("Morning.\n\nP1.");
    entry = await saveEntry(DID, DAY, "Morning. A", entry, sent);
    sent = "Morning. A";
    phone(`${entry.text}\n\nP2.`);
    entry = await saveEntry(DID, DAY, "Morning. AB", entry, sent);
    const text = textOn(DAY) as string;
    for (const part of ["P1.", "P2.", "B"]) expect(text.split(part).length).toBe(2);
    expect(text.startsWith("Morning.")).toBe(true);
  });

  it("does not bring back text deleted after a merge", async () => {
    let entry = await saveEntry(DID, DAY, "Morning. Coffee.", undefined, "");
    let sent = "Morning. Coffee.";
    phone("Morning. Coffee.\n\nPhone.");
    // The merge is saved, shown in the editor, and becomes the base.
    entry = await saveEntry(DID, DAY, "Morning. Coffee.", entry, sent);
    sent = entry.text;
    expect(sent).toBe("Morning. Coffee.\n\nPhone.");
    entry = await saveEntry(DID, DAY, "Morning.\n\nPhone.", entry, sent);
    expect(textOn(DAY)).toBe("Morning.\n\nPhone.");
  });
});

describe("a stashed draft brought back on reopen", () => {
  beforeEach(() => {
    host.clear();
    const m = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return m.size;
      },
      key: (i: number) => [...m.keys()][i] ?? null,
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    });
  });

  it("merges with an edit made elsewhere after it was stashed", async () => {
    const entry = await saveEntry(DID, DAY, "Morning.", undefined, "");
    // Typed over "Morning." and stashed. The window closes without saving.
    new HeldDrafts<string>("journal", DID, true).typed(DAY, "Morning. Ran.", false, false, "Morning.");
    const phone = await saveEntry(DID, DAY, "Morning.\n\nPhone.", entry, "Morning.");
    // Reopened. The fetched text is from the phone, the base from the stash.
    const reopened = new HeldDrafts<string>("journal", DID, true);
    const draft = reopened.kept(DAY, phone.text)!;
    const base = reopened.base(DAY) ?? phone.text;
    const written = await saveEntry(DID, DAY, draft, phone, base);
    expect(written.text).toContain("Ran.");
    expect(written.text).toContain("Phone.");
    expect(textOn(DAY)).toBe(written.text);
  });
});
