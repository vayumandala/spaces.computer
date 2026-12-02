/**
 * Space calls in the shape the alpha PDS accepts: one policy object per
 * space, and read and write flags per member.
 */
import { describe, expect, it, vi } from "vitest";
import { addMember, applySpaceWrites, capBody, createSpaceRecord, editSpaceRecord, MAX_RECORD_BYTES, putSpaceRecord, collectRepoPages, READ_TIMEOUT_MS, recordBytes, createSpace, listMembers, listPublishedMembers, listWriters, listSpaces, parseMemberRecord, publishMemberList, putMember, updateSpace, type RepoRef } from "./client";
import { normalizeSpaceConfig } from "./config";
import type { SessionFetch } from "./credential";

type Call = { path: string; body: unknown };

/** A fake host that responds to each method by a rule and records every call. */
function host(rule: (path: string, body: unknown) => { status: number; body?: unknown }) {
  const calls: Call[] = [];
  const fetch: SessionFetch = async (input, init) => {
    const path = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    const out = rule(path, body);
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}

const SPACE = "at:space/did:plc:me/computer.spaces.chat/3mv2abc";

describe("editSpaceRecord", () => {
  const original = {
    author: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    collection: "computer.spaces.note",
    rkey: "one",
    value: { title: "Old", text: "First draft" },
    cid: "initial",
  };
  const edited = { ...original.value, title: "Edited" };

  it("reads the opened file on its writer's PDS before saving", async () => {
    const h = host(() => ({ status: 200, body: original }));
    await editSpaceRecord(h.fetch, SPACE, original, edited);
    const [read, write] = h.calls;
    const url = new URL(read.path, "https://pds.test");
    const where = { space: SPACE, repo: original.author, collection: original.collection, rkey: original.rkey };
    expect(url.pathname).toBe("/xrpc/com.atproto.space.getRecord");
    expect(Object.fromEntries(url.searchParams)).toEqual(where);
    expect(write).toEqual({ path: "/xrpc/com.atproto.space.putRecord", body: { ...where, record: edited, validate: false } });
  });

  it("requires the editor to have loaded the original content, including when it knows the CID", async () => {
    const h = host(() => ({ status: 200, body: original }));
    await expect(editSpaceRecord(h.fetch, SPACE, { ...original, value: undefined }, edited)).rejects.toThrow("Load the file contents");
    expect(h.calls).toHaveLength(0);
  });

  it("compares the record contents when a host omits the CID", async () => {
    const h = host(() => ({ status: 200, body: { value: { text: "First draft", title: "Old" } } }));
    await editSpaceRecord(h.fetch, SPACE, { ...original, cid: null }, edited);
    expect(h.calls).toHaveLength(2);
  });

  it.each([
    { status: 200, body: { cid: "new", value: { text: "Elsewhere" } } },
    { status: 200, body: { value: { text: "Elsewhere" } } },
    { status: 200, body: { cid: "initial" } },
    { status: 200, body: {} },
    { status: 400, body: { error: "RecordNotFound" } },
    { status: 503, body: { error: "UpstreamFailure" } },
  ])("preserves a changed, deleted or unreadable file", async (response) => {
    const h = host(() => response);
    await expect(editSpaceRecord(h.fetch, SPACE, original, edited)).rejects.toThrow();
    expect(h.calls).toHaveLength(1);
  });

  it("names the record and the way out when it changed or was deleted", async () => {
    const changed = host(() => ({ status: 200, body: { cid: "new", value: { text: "Elsewhere" } } }));
    await expect(editSpaceRecord(changed.fetch, SPACE, original, edited, { noun: "task" })).rejects.toMatchObject({
      name: "Refusal",
      error: "RecordChanged",
      message: "This task changed elsewhere. Copy your edits, then discard them.",
    });
    const gone = host(() => ({ status: 400, body: { error: "RecordNotFound" } }));
    await expect(editSpaceRecord(gone.fetch, SPACE, original, edited)).rejects.toMatchObject({
      name: "Refusal",
      error: "RecordDeleted",
      message: "This file was deleted elsewhere. Copy your edits, then discard them.",
    });
  });

  it("returns the acknowledged timestamp and CID when retrying an autosave", async () => {
    const saved = { ...edited, updatedAt: "2026-11-28T12:01:00Z" };
    const h = host(() => ({ status: 200, body: { cid: "saved", value: saved } }));
    expect(await editSpaceRecord(h.fetch, SPACE, original, { ...edited, updatedAt: "2026-11-28T12:03:00Z" }, {
      generatedUpdatedAt: true,
    })).toEqual({ cid: "saved", value: saved });
    expect(h.calls).toHaveLength(1);
  });

  it("recognizes a successful save whose response was lost", async () => {
    const h = host(() => ({ status: 200, body: { cid: "saved", value: edited } }));
    await editSpaceRecord(h.fetch, SPACE, original, edited);
    expect(h.calls).toHaveLength(1);
  });

  /** A host that keeps what it is sent, and can drop one write's response after applying it. */
  function storing(first: unknown) {
    const host = { stored: { value: first, cid: "initial" }, loseNext: false, calls: [] as string[] };
    let puts = 0;
    const fetch: SessionFetch = async (path, init) => {
      const read = path.includes("getRecord?");
      host.calls.push(read ? "get" : "put");
      await new Promise((r) => setTimeout(r, 2));
      if (read) return Response.json(host.stored);
      host.stored = { value: JSON.parse(String(init?.body)).record, cid: `saved-${++puts}` };
      if (host.loseNext) {
        host.loseNext = false;
        throw new TypeError("Failed to fetch");
      }
      return Response.json({ cid: host.stored.cid });
    };
    return { host, fetch };
  }

  it("takes a save that landed without its response as its own once more is typed", async () => {
    const opened = { ...original, rkey: "lost-reply" };
    const { host, fetch } = storing(opened.value);
    host.loseNext = true;
    await expect(editSpaceRecord(fetch, SPACE, opened, { title: "One" })).rejects.toThrow("Failed to fetch");
    // The editor still holds the version it opened, and the text has moved on.
    expect(await editSpaceRecord(fetch, SPACE, opened, { title: "One two" })).toEqual({
      cid: "saved-2",
      value: { title: "One two" },
      // It replaced the save whose response was lost, not the version the editor opened.
      over: { cid: "saved-1", value: { title: "One" } },
    });
    expect(host.stored.value).toEqual({ title: "One two" });
  });

  it("still refuses when someone else wrote after the unanswered save", async () => {
    const opened = { ...original, rkey: "lost-then-changed" };
    const { host, fetch } = storing(opened.value);
    host.loseNext = true;
    await expect(editSpaceRecord(fetch, SPACE, opened, { title: "One" })).rejects.toThrow("Failed to fetch");
    host.stored = { value: { title: "Theirs" }, cid: "elsewhere" };
    await expect(editSpaceRecord(fetch, SPACE, opened, { title: "One two" })).rejects.toMatchObject({
      error: "RecordChanged",
    });
    expect(host.stored.value).toEqual({ title: "Theirs" });
  });

  it("runs two saves of one record one after the other", async () => {
    const opened = { ...original, rkey: "two-windows" };
    const { host, fetch } = storing(opened.value);
    const first = editSpaceRecord(fetch, SPACE, opened, { title: "A" });
    const second = editSpaceRecord(fetch, SPACE, opened, { title: "B" });
    await expect(first).resolves.toMatchObject({ cid: "saved-1" });
    // The second read comes after the first write, so it sees the change.
    await expect(second).rejects.toMatchObject({ error: "RecordChanged" });
    expect(host.calls).toEqual(["get", "put", "get"]);
    expect(host.stored.value).toEqual({ title: "A" });
  });
});

describe("applySpaceWrites", () => {
  it("sends creates together in one transaction using value, and surfaces conflicts without splitting the batch", async () => {
    const writes = [
      { $type: "com.atproto.space.applyWrites#create" as const, collection: "computer.spaces.notereceipt", rkey: "receipt", value: { source: "original" } },
      { $type: "com.atproto.space.applyWrites#create" as const, collection: "computer.spaces.task", rkey: "task", value: { text: "Call Alex" } },
    ];
    const h = host(() => ({ status: 200, body: { results: [{ uri: "saved" }] } }));
    expect(await applySpaceWrites(h.fetch, { space: SPACE, repo: "did:plc:me", writes })).toEqual({ results: [{ uri: "saved" }] });
    expect(h.calls).toEqual([{ path: "/xrpc/com.atproto.space.applyWrites", body: { space: SPACE, repo: "did:plc:me", writes, validate: false } }]);
    const conflict = host(() => ({ status: 400, body: { error: "RecordAlreadyExists" } }));
    await expect(applySpaceWrites(conflict.fetch, { space: SPACE, repo: "did:plc:me", writes }))
      .rejects.toMatchObject({ error: "RecordAlreadyExists" });
    expect(conflict.calls).toHaveLength(1);
  });
});

describe("addMember", () => {
  const ME = "did:plc:me";
  const THEM = "did:plc:them";
  it("counts a write taken with its answer lost once the list shows them", async () => {
    const h = host((path) =>
      path.includes("putMembers") ? { status: 502, body: { error: "UpstreamFailure" } } : { status: 200, body: { members: [{ did: THEM, read: true, write: true }] } },
    );
    await addMember(h.fetch, { space: SPACE, did: THEM, read: true, write: true });
    expect(h.calls.map((c) => c.path.split("?")[0])).toEqual(["/xrpc/com.atproto.memberspace.putMembers", "/xrpc/com.atproto.memberspace.listMembers"]);
  });

  it("throws the write's own error when the list does not show them, or cannot be read", async () => {
    const absent = host((path) =>
      path.includes("putMembers") ? { status: 502, body: { error: "UpstreamFailure" } } : { status: 200, body: { members: [{ did: ME, read: true, write: true }] } },
    );
    await expect(addMember(absent.fetch, { space: SPACE, did: THEM, read: true, write: true })).rejects.toMatchObject({ error: "UpstreamFailure" });
    const unreadable = host((path) => (path.includes("putMembers") ? { status: 502, body: { error: "UpstreamFailure" } } : { status: 500 }));
    await expect(addMember(unreadable.fetch, { space: SPACE, did: THEM, read: true, write: true })).rejects.toMatchObject({ error: "UpstreamFailure" });
  });
});

describe("createSpace", () => {
  it("sends a memberspace policy with both sides closed", async () => {
    const h = host(() => ({ status: 200, body: { space: SPACE } }));
    await createSpace(h.fetch, { type: "computer.spaces.chat", policy: { kind: "members" } });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].path).toContain("com.atproto.space.createSpace");
    expect(h.calls[0].body).toEqual({
      spaceType: "computer.spaces.chat",
      policy: { $type: "com.atproto.memberspace.policy", publicRead: false, publicWrite: false },
    });
  });

  it("sends public reading and writing, a managing app, or a personal space", async () => {
    const h = host(() => ({ status: 200, body: { space: SPACE } }));
    await createSpace(h.fetch, { type: "x.y.z", policy: { kind: "members", publicRead: true } });
    expect(h.calls[0].body).toMatchObject({
      policy: { $type: "com.atproto.memberspace.policy", publicRead: true, publicWrite: false },
    });
    await createSpace(h.fetch, { type: "x.y.z", skey: "k", policy: { kind: "managed", managingApp: "did:web:app#svc" } });
    expect(h.calls[1].body).toEqual({
      spaceType: "x.y.z",
      skey: "k",
      policy: { $type: "com.atproto.managedspace.policy", managingApp: "did:web:app#svc" },
    });
    await createSpace(h.fetch, { type: "x.y.z", policy: { kind: "personal" } });
    expect(h.calls[2].body).toMatchObject({ policy: { $type: "com.atproto.personalspace.policy" } });
  });

  it("does not retry on a refusal", async () => {
    const h = host(() => ({ status: 403, body: { error: "Forbidden" } }));
    await expect(createSpace(h.fetch, { type: "x.y.z", policy: { kind: "members" } })).rejects.toThrow();
    expect(h.calls).toHaveLength(1);
  });
});

describe("listSpaces", () => {
  it("filters by spaceType and spaceDid, and reads each entry's space", async () => {
    const h = host(() => ({ status: 200, body: { spaces: [{ space: SPACE, repoRev: "3mabc" }, {}], cursor: "c" } }));
    const out = await listSpaces(h.fetch, { spaceType: "computer.spaces.chat", did: "did:plc:me" });
    const url = new URL(h.calls[0].path, "https://pds.test");
    expect(url.searchParams.get("spaceType")).toBe("computer.spaces.chat");
    expect(url.searchParams.has("type")).toBe(false);
    expect(url.searchParams.get("spaceDid")).toBe("did:plc:me");
    expect(url.searchParams.has("did")).toBe(false);
    expect(out).toEqual({ spaces: [{ uri: SPACE }], cursor: "c" });
  });
});

describe("writer pagination", () => {
  const repo = (did: string, repoRev: string, spaceRev: string): RepoRef => ({
    did, repoRev, spaceRev, data: { $bytes: "aGFzaA==" },
  });

  /** A writer entry in listWriters format. */
  const wire = (r: RepoRef) => ({
    $type: "com.atproto.space.defs#repoWrite", repo: r.did, repoRev: r.repoRev, data: r.data, spaceRev: r.spaceRev,
  });

  it("follows short pages through an empty page and coalesces repeated writers", async () => {
    const first = repo("did:plc:a", "repo-1", "1");
    const second = repo("did:plc:b", "repo-2", "2");
    const updated = repo("did:plc:a", "repo-3", "3");
    const pages = [
      { repos: [wire(first)], cursor: "opaque / first" },
      { repos: [wire(second), wire(updated), wire(first)], cursor: "opaque / second" },
      { repos: [] },
    ];
    const h = host(() => ({ status: 200, body: pages.shift() }));
    const out = await collectRepoPages((cursor) =>
      listWriters(h.fetch, null, { space: SPACE, limit: 100, cursor }),
    );
    expect(out).toEqual({ repos: [second, updated], cursor: "opaque / second" });
    expect(h.calls.map((call) => new URL(call.path, "https://pds.test").searchParams.get("cursor")))
      .toEqual([null, "opaque / first", "opaque / second"]);
  });

  it("leaves out a writer removed after its last write, and keeps one that wrote again", async () => {
    const removed = (did: string, spaceRev: string) => ({ $type: "com.atproto.space.defs#repoRemoved", repo: did, spaceRev });
    const a = repo("did:plc:a", "repo-1", "1");
    const back = repo("did:plc:b", "repo-4", "4");
    const pages = [
      { repos: [wire(a), removed("did:plc:b", "2"), removed("did:plc:a", "3")], cursor: "p1" },
      { repos: [{ $type: "com.example.other", repo: "did:plc:c", spaceRev: "5" }], cursor: "p2" },
      { repos: [wire(back)], cursor: "p3" },
      { repos: [] },
    ];
    const h = host(() => ({ status: 200, body: pages.shift() }));
    const out = await collectRepoPages((cursor) => listWriters(h.fetch, null, { space: SPACE, cursor }));
    expect(out.repos).toEqual([back]);
  });

  it("preserves an existing checkpoint when the first page is empty", async () => {
    const cursors: (string | undefined)[] = [];
    const out = await collectRepoPages(async (cursor) => {
      cursors.push(cursor);
      return { repos: [] };
    }, { cursor: "existing opaque checkpoint" });
    expect(cursors).toEqual(["existing opaque checkpoint"]);
    expect(out).toEqual({ repos: [], cursor: "existing opaque checkpoint" });
  });

  it("rejects nonempty pages with missing or repeated cursors", async () => {
    await expect(collectRepoPages(async () => ({ repos: [repo("did:plc:a", "1", "1")] })))
      .rejects.toThrow("omitted the next page");
    await expect(collectRepoPages(async () => ({
      repos: [repo("did:plc:a", "1", "1")], cursor: "same",
    }))).rejects.toThrow("repeated a page");
  });

  it("refuses a cut-short listing at the page limit", async () => {
    await expect(collectRepoPages(async () => ({
      repos: [repo("did:plc:a", "1", "1")], cursor: "next",
    }), { maxPages: 1 })).rejects.toThrow("Too many writers");
  });
});

describe("updateSpace", () => {
  it("sends the whole policy, keeping what this app does not edit", async () => {
    const h = host(() => ({ status: 200 }));
    const current = {
      $type: "com.atproto.memberspace.policy",
      publicRead: false,
      publicWrite: false,
      allowedApps: ["https://a.example/c"],
      publishPolicy: true,
      publishMembers: true,
    };
    await updateSpace(h.fetch, { space: SPACE, policy: { kind: "members", publicRead: true }, current });
    expect(h.calls[0].path).toContain("com.atproto.space.updateSpace");
    expect(h.calls[0].body).toEqual({
      space: SPACE,
      policy: { ...current, publicRead: true },
    });
  });

  it("drops the old policy's settings when the space moves to another", async () => {
    const h = host(() => ({ status: 200 }));
    await updateSpace(h.fetch, {
      space: SPACE,
      policy: { kind: "managed", managingApp: "did:web:app#svc" },
      current: { $type: "com.atproto.memberspace.policy", allowedApps: ["x"], publishPolicy: true, publishMembers: true },
    });
    expect(h.calls[0].body).toEqual({
      space: SPACE,
      policy: { $type: "com.atproto.managedspace.policy", managingApp: "did:web:app#svc" },
    });
    await updateSpace(h.fetch, {
      space: SPACE,
      policy: { kind: "managed", managingApp: "did:web:other#svc" },
      current: { $type: "com.atproto.managedspace.policy", managingApp: "did:web:app#svc", publishPolicy: true },
    });
    expect(h.calls[1].body).toEqual({
      space: SPACE,
      policy: { $type: "com.atproto.managedspace.policy", managingApp: "did:web:other#svc", publishPolicy: true },
    });
  });
});

describe("putMember", () => {
  it("sets both flags at once", async () => {
    const h = host(() => ({ status: 200 }));
    await putMember(h.fetch, { space: SPACE, did: "did:plc:them", read: true, write: false });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].path).toContain("com.atproto.memberspace.putMembers");
    expect(h.calls[0].body).toEqual({ space: SPACE, members: [{ did: "did:plc:them", read: true, write: false }] });
  });
});

describe("listMembers", () => {
  it("reads the flags, and takes a flag left out or mistyped as not granted", async () => {
    const h = host(() => ({
      status: 200,
      body: {
        members: [
          { did: "did:plc:a", read: true, write: false },
          { did: "did:plc:b" },
          { did: "did:plc:d", read: "yes", write: 1 },
          "did:plc:c",
        ],
      },
    }));
    const out = await listMembers(h.fetch, { space: SPACE });
    expect(out.members).toEqual([
      { did: "did:plc:a", read: true, write: false, flagsKnown: true },
      { did: "did:plc:b", read: false, write: false, flagsKnown: false },
      { did: "did:plc:d", read: false, write: false, flagsKnown: false },
      { did: "did:plc:c", read: true, write: true, flagsKnown: true },
    ]);
  });
});

describe("capBody", () => {
  it("refuses a body that says it is over the cap", () => {
    const res = new Response("x", { headers: { "content-length": "100" } });
    expect(() => capBody(res, 10)).toThrow(/too large/);
  });
  it("stops a body that runs past the cap", async () => {
    const res = capBody(new Response(new Uint8Array(50)), 10);
    await expect(res.arrayBuffer()).rejects.toThrow(/too large/);
  });
  it("passes a body within the cap", async () => {
    const res = capBody(new Response(new Uint8Array(5)), 10);
    expect((await res.arrayBuffer()).byteLength).toBe(5);
  });
});

describe("recordBytes", () => {
  it("counts the JSON bytes of a value", () => {
    expect(recordBytes({ a: "é" })).toBe(JSON.stringify({ a: "é" }).length + 1);
  });
});

describe("read timeouts", () => {
  it("fails a read the host never answers, after READ_TIMEOUT_MS", async () => {
    const asked: number[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      asked.push(ms);
      return AbortSignal.abort(new Error("timed out"));
    });
    const hung: SessionFetch = (_p, init) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason);
        else init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    await expect(listWriters(hung, null, { space: SPACE, limit: 10 })).rejects.toThrow("timed out");
    expect(asked).toEqual([READ_TIMEOUT_MS]);
    timeout.mockRestore();
  });
});

describe("published member lists", () => {
  const OWNER = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const MEMBER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const READER = "did:plc:cccccccccccccccccccccccc";
  const MEMBER_NSID = "com.atproto.memberspace.member";

  it("turns publishMembers on at creation when asked", async () => {
    const h = host(() => ({ status: 200, body: { space: SPACE } }));
    await createSpace(h.fetch, { type: "computer.spaces.chat", policy: { kind: "members", publishMembers: true } });
    expect(h.calls[0].body).toMatchObject({
      policy: { $type: "com.atproto.memberspace.policy", publicRead: false, publicWrite: false, publishMembers: true },
    });
  });

  it("turns it on for a space I own, keeping the rest of the policy, and only once", async () => {
    const raw = { $type: "com.atproto.memberspace.policy", publicRead: false, publicWrite: false, allowedApps: ["https://a.example/c"] };
    const h = host((path) => ({ status: 200, body: path.includes("getSpace") ? { policy: raw } : {} }));
    expect(await publishMemberList(h.fetch, SPACE, normalizeSpaceConfig({ policy: raw }))).toBe(true);
    expect(h.calls[0].path).toContain("com.atproto.space.getSpace");
    expect(h.calls[1].body).toEqual({ space: SPACE, policy: { ...raw, publishMembers: true } });
    expect(await publishMemberList(h.fetch, SPACE, normalizeSpaceConfig({ policy: { ...raw, publishMembers: true } }))).toBe(false);
    expect(await publishMemberList(h.fetch, SPACE, normalizeSpaceConfig({ policy: { $type: "com.atproto.personalspace.policy" } }))).toBe(false);
    expect(h.calls).toHaveLength(2);
  });

  it("builds the policy from the host's current one, not the cached one", async () => {
    const cached = { $type: "com.atproto.memberspace.policy", publicRead: false, publicWrite: false };
    const now = { ...cached, publicRead: true, publicWrite: true };
    const h = host((path) => ({ status: 200, body: path.includes("getSpace") ? { policy: now } : {} }));
    expect(await publishMemberList(h.fetch, SPACE, normalizeSpaceConfig({ policy: cached }))).toBe(true);
    expect(h.calls[1].body).toEqual({ space: SPACE, policy: { ...now, publishMembers: true } });
  });

  it("writes nothing when the host's current policy already publishes", async () => {
    const cached = { $type: "com.atproto.memberspace.policy", publicRead: false, publicWrite: false };
    const h = host((path) => ({ status: 200, body: path.includes("getSpace") ? { policy: { ...cached, publishMembers: true } } : {} }));
    expect(await publishMemberList(h.fetch, SPACE, normalizeSpaceConfig({ policy: cached }))).toBe(false);
    expect(h.calls).toHaveLength(1);
  });

  it("reads a member record: keyed by DID, flags as given", () => {
    expect(parseMemberRecord(MEMBER, { read: true, write: false })).toEqual({ did: MEMBER, read: true, write: false, flagsKnown: true });
    expect(parseMemberRecord("did:web:localhost:2583", { read: true, write: true })?.did).toBe("did:web:localhost%3A2583");
    expect(parseMemberRecord(MEMBER, { read: "yes" })).toEqual({ did: MEMBER, read: false, write: false, flagsKnown: false });
    expect(parseMemberRecord("self", { read: true, write: true })).toBeNull();
    expect(parseMemberRecord(MEMBER, null)).toBeNull();
  });

  it("lists the member records in the authority's repo, page by page, and nothing else", async () => {
    const h = host((path) => {
      const params = new URL(path, "https://h.example").searchParams;
      expect(params.get("repo")).toBe(OWNER);
      expect(params.get("collection")).toBe(MEMBER_NSID);
      return params.get("cursor")
        ? { status: 200, body: { records: [{ collection: MEMBER_NSID, rkey: READER, cid: "c", value: { read: true, write: false } }] } }
        : {
            status: 200,
            body: {
              records: [
                { collection: MEMBER_NSID, rkey: MEMBER, cid: "c", value: { read: true, write: true } },
                // A host that ignores the filter returns a non-member record.
                { collection: "computer.spaces.message", rkey: READER, cid: "c", value: { read: true, write: true } },
              ],
              cursor: "p2",
            },
          };
    });
    expect(await listPublishedMembers(h.fetch, null, { space: SPACE, authority: OWNER })).toEqual([
      { did: MEMBER, read: true, write: true, flagsKnown: true },
      { did: READER, read: true, write: false, flagsKnown: true },
    ]);
  });

  it("is null when nothing is published, or the authority has no repo", async () => {
    expect(await listPublishedMembers(host(() => ({ status: 200, body: { records: [] } })).fetch, null, { space: SPACE, authority: OWNER })).toBeNull();
    const absent = host(() => ({ status: 400, body: { error: "RepoNotFound" } }));
    expect(await listPublishedMembers(absent.fetch, null, { space: SPACE, authority: OWNER })).toBeNull();
  });

  it("refuses a list it cannot read to the end", async () => {
    const h = host(() => ({ status: 200, body: { records: [{ collection: MEMBER_NSID, rkey: MEMBER, cid: "c", value: { read: true, write: true } }], cursor: "same" } }));
    await expect(listPublishedMembers(h.fetch, null, { space: SPACE, authority: OWNER })).rejects.toMatchObject({ error: "MemberListTooLong" });
  });

  it("refuses a page with more members than any list here has", async () => {
    const records = Array.from({ length: 2001 }, (_, i) => ({
      collection: MEMBER_NSID,
      rkey: `did:plc:${String(i).padStart(24, "a")}`,
      cid: "c",
      value: { read: true, write: true },
    }));
    const h = host(() => ({ status: 200, body: { records } }));
    await expect(listPublishedMembers(h.fetch, null, { space: SPACE, authority: OWNER })).rejects.toMatchObject({ error: "MemberListTooLong" });
  });
});

describe("writes too large to read back", () => {
  it("are refused before anything is sent", async () => {
    const f = vi.fn(async () => new Response("{}")) as unknown as SessionFetch;
    const big = { text: "x".repeat(MAX_RECORD_BYTES) };
    const where = { space: "at:space/did:plc:me/computer.spaces.home/self", repo: "did:plc:me", collection: "computer.spaces.note" };
    await expect(putSpaceRecord(f, { ...where, rkey: "a", record: big })).rejects.toThrow("too large to save");
    await expect(createSpaceRecord(f, { ...where, record: big })).rejects.toThrow("too large to save");
    await expect(
      applySpaceWrites(f, {
        space: where.space,
        repo: where.repo,
        writes: [{ $type: "com.atproto.space.applyWrites#create", collection: where.collection, value: big }],
      }),
    ).rejects.toThrow("too large to save");
    expect(f).not.toHaveBeenCalled();
  });
});
