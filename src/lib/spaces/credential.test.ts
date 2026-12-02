import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { P256Keypair } from "@atproto/crypto";
import {
  COMMIT_MAC_PROFILE, RECORD_MAC_PROFILE, createCommitMacHeaders, createRecordMacHeaders, decapsulate,
  parseMacRequest, serializeRecord, verifyCredentialSig, type CreateMacParams, type MacProfile,
} from "@atproto/space";

vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn(), resolveDidDocument: vi.fn() }));
import { resolveDidDocument, resolveIdentity } from "@/lib/identity/resolve";
import { __testing__, clearCredentialCache, clearNotifyTokens, getSpaceCredential, rememberNotifyTokens } from "./credential";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const WRITER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const SPACE = `at:space/${DID}/computer.spaces.home/self`;
const HOST = "https://pds.example";
const NOW = 1_800_000_000_000;
const seconds = () => Date.now() / 1000;
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});
const jwt = (claims: Record<string, unknown>) =>
  `${btoa(JSON.stringify({ alg: "ES256" }))}.${btoa(JSON.stringify(claims))}.signature`;
const urlFor = (method: string, repo?: string) =>
  `${HOST}/xrpc/${method}?space=${encodeURIComponent(SPACE)}${repo === undefined ? "" : `&repo=${encodeURIComponent(repo)}`}`;
const COLLECTION = "computer.spaces.note";
const RKEY = "3mabcdefghij2";
const recordUrl = () => `${urlFor("com.atproto.space.getRecord", WRITER)}&collection=${COLLECTION}&rkey=${RKEY}`;
const SCHEME = "Atproto-Space-Credential ";
const asDidKey = (did: string) => did as `did:${string}:${string}`;

/** The writer's host. Responds with a MAC keyed by the request's key share. */
let hostKem: P256Keypair;
let publishedKem: P256Keypair;
let staleKem: P256Keypair | null;
let tamper: boolean;
let reply: { uri?: string; value?: unknown; commitRepo?: string; omitMac?: boolean; omitCommit?: boolean };
const kemDoc = (key: P256Keypair) => ({
  id: WRITER,
  verificationMethod: [{ id: `${WRITER}#atproto_kem`, type: "Multikey", publicKeyMultibase: key.did().slice("did:key:".length) }],
});
async function macReply(
  url: URL, headers: Record<string, string>, profile: MacProfile, body: Record<string, unknown>,
  mac: (params: CreateMacParams) => { headers: Record<string, string> },
) {
  const request = parseMacRequest(headers["accept-signature"], profile);
  if (!request) return json(400, { error: "InvalidSpaceMac" });
  const secret = decapsulate(hostKem, request.keyShare);
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
      ...(reply.omitMac ? {} : mac({ ...request, sharedSecret: tamper ? new Uint8Array(32) : secret }).headers),
    },
  });
}
async function hostRead(url: URL, headers: Record<string, string>): Promise<Response> {
  const method = url.pathname.replace(/^\/xrpc\//, "");
  if (method === "com.atproto.space.getRecord") {
    const value = { $type: COLLECTION, text: "hello" };
    const { cid } = await serializeRecord(COLLECTION, RKEY, value);
    const uri = reply.uri ?? `${SPACE}/${WRITER}/${COLLECTION}/${RKEY}`;
    return macReply(url, headers, RECORD_MAC_PROFILE, { uri, cid: cid.toString(), value: reply.value ?? value },
      (params) => createRecordMacHeaders(uri as never, cid, params));
  }
  if (method === "com.atproto.space.listRepoOps" || method === "com.atproto.space.getLatestCommit") {
    const data = new Uint8Array(32).fill(7);
    const commit = { ver: 1, repo: reply.commitRepo ?? WRITER, space: SPACE, rev: RKEY, data };
    const page = url.searchParams.has("cursor") ? {} : { cursor: "next" };
    return macReply(url, headers, COMMIT_MAC_PROFILE,
      { ops: [], ...page, ...(reply.omitCommit ? {} : { commit: { ...commit, data: { $bytes: btoa(String.fromCharCode(...data)) } } }) },
      (params) => createCommitMacHeaders(commit as never, params));
  }
  return json(200, { ok: true });
}

describe("October space credentials", () => {
  const transport = vi.fn<typeof fetch>();
  const session = vi.fn(async () => json(200, { token: "delegation" }));
  let minted: number;
  let keys: string[];
  let sent: { url: string; headers: Record<string, string> }[];
  let revoked: Set<string>;
  let refuseEveryRead: boolean;
  /** Lifetime of each minted credential, in seconds. */
  let lifetime: number;
  let bodies: Record<string, unknown>[];

  beforeAll(async () => {
    hostKem = await P256Keypair.create();
  });

  beforeEach(() => {
    publishedKem = hostKem;
    staleKem = null;
    tamper = false;
    reply = {};
    bodies = [];
    vi.mocked(resolveDidDocument).mockImplementation(async (_did, fresh) =>
      kemDoc(!fresh && staleKem ? staleKem : publishedKem) as never);
    clearCredentialCache();
    minted = 0;
    keys = [];
    sent = [];
    revoked = new Set();
    refuseEveryRead = false;
    lifetime = 600;
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.mocked(resolveIdentity).mockResolvedValue({ did: DID, spaceHost: HOST } as never);
    session.mockImplementation(async () => json(200, { token: "delegation" }));
    transport.mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers));
      sent.push({ url, headers });
      if (url.endsWith(".authorizeSpaceSync")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        keys.push(String(body.credentialKey));
        minted++;
        return json(200, { credential: jwt({ iat: seconds(), exp: seconds() + lifetime, jti: String(minted) }) });
      }
      const token = headers.authorization.slice(SCHEME.length);
      return revoked.has(token) || refuseEveryRead
        ? json(401, { error: "CredentialRevoked" })
        : hostRead(new URL(url), headers);
    });
    vi.stubGlobal("fetch", transport);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

  it("stops one caller's wait on its signal without failing the shared mint", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    session.mockImplementation(async () => { await gate; return json(200, { token: "delegation" }); });
    const controller = new AbortController();
    const waiting = getSpaceCredential(DID, session, SPACE, { signal: controller.signal });
    const other = getSpaceCredential(DID, session, SPACE);
    controller.abort(new DOMException("slow", "TimeoutError"));
    await expect(waiting).rejects.toMatchObject({ name: "TimeoutError" });
    release();
    await expect(other).resolves.toBeDefined();
    expect(minted).toBe(1);
    await expect(getSpaceCredential(DID, session, SPACE, { signal: controller.signal })).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("asks the host again for a credential older than a write will take, and not for a newer one", async () => {
    await getSpaceCredential(DID, session, SPACE);
    await getSpaceCredential(DID, session, SPACE, { maxAgeMs: 30_000 });
    expect(minted).toBe(1);
    vi.mocked(Date.now).mockReturnValue(NOW + 31_000);
    await getSpaceCredential(DID, session, SPACE, { maxAgeMs: 30_000 });
    expect(minted).toBe(2);
    // Without maxAgeMs, the cached credential is reused.
    await getSpaceCredential(DID, session, SPACE);
    expect(minted).toBe(2);
  });

  it("asks again for an age of 0 even when no time has passed, and when the clock has gone back", async () => {
    await getSpaceCredential(DID, session, SPACE);
    await getSpaceCredential(DID, session, SPACE, { maxAgeMs: 0 });
    expect(minted).toBe(2);
    vi.mocked(Date.now).mockReturnValue(NOW - 5_000);
    await getSpaceCredential(DID, session, SPACE, { maxAgeMs: 30_000 });
    expect(minted).toBe(3);
  });

  it("shares a credential still being asked for, whatever the age asked for", async () => {
    const first = getSpaceCredential(DID, session, SPACE);
    const second = getSpaceCredential(DID, session, SPACE, { maxAgeMs: 0 });
    await Promise.all([first, second]);
    expect(minted).toBe(1);
  });

  it("asks for a credential in the body and signs reads for distinct audiences on one PDS", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    const exchange = sent[0].headers;
    expect(exchange.authorization).toBeUndefined();
    expect(exchange["signature-input"]).toBeUndefined();
    expect(exchange.signature).toBeUndefined();
    expect(exchange.dpop).toBeUndefined();
    expect(exchange["atproto-space-audience"]).toBeUndefined();
    expect(bodies[0]).toEqual({ space: SPACE, credentialKey: credential.key.did(), delegationToken: "delegation" });
    expect(credential.key.did()).toMatch(/^did:key:zDn/);
    await credential.fetch(recordUrl());
    await credential.fetch(urlFor("com.atproto.space.listWriters"));
    await credential.fetch(urlFor("com.atproto.space.getSpace"));
    expect(sent.slice(1).map((r) => r.headers["atproto-space-audience"])).toEqual([WRITER, DID, DID]);
    for (const { headers } of sent.slice(1)) {
      expect(headers.authorization).toBe(`${SCHEME}${credential.token}`);
      expect(headers["signature-input"]).toMatch(/^[a-z-]+=\("authorization" "atproto-space-audience"\);.*tag="atproto-space-credential"/);
      await expect(verifyCredentialSig(headers, asDidKey(credential.key.did()))).resolves.toBeUndefined();
      await expect(verifyCredentialSig({ ...headers, "atproto-space-audience": "did:web:wrong.example" }, asDidKey(credential.key.did()))).rejects.toThrow();
    }
  });

  it("rejects handles, fragments, unrelated spaces and unsupported credential operations", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    for (const repo of ["alice.example", `${WRITER}#atproto_pds`, ""]) {
      await expect(credential.fetch(urlFor("com.atproto.space.getBlob", repo))).rejects.toThrow(/bare audience/);
    }
    await expect(credential.fetch(urlFor("com.atproto.space.getBlob", WRITER).replace("self", "other"))).rejects.toThrow(/does not match/);
    await expect(credential.fetch(urlFor("com.atproto.space.unknown"))).rejects.toThrow(/cannot use/);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("returns matching credential/signature proof addressed to the bare syncer DID", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    const proof = await credential.proofFor("did:web:syncer.spaces.computer");
    expect(proof.credential).toBe(credential.token);
    expect(proof.headers.authorization).toBe(`${SCHEME}${proof.credential}`);
    expect(proof.headers["atproto-space-audience"]).toBe("did:web:syncer.spaces.computer");
    await expect(verifyCredentialSig(proof.headers, asDidKey(credential.key.did()))).resolves.toBeUndefined();
    await expect(credential.proofFor("did:web:syncer.spaces.computer#service")).rejects.toThrow(/bare audience/);
  });

  it("refreshes an already-held instance before expiry using a fresh key", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    const original = credential.token;
    vi.mocked(Date.now).mockReturnValue(NOW + 550_000);
    await credential.fetch(recordUrl());
    expect(credential.token).not.toBe(original);
    expect(minted).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(session).toHaveBeenCalledTimes(2);
  });

  it("shares one authorized re-mint across simultaneous revoked reads", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    revoked.add(credential.token);
    const responses = await Promise.all([
      credential.fetch(recordUrl()),
      credential.fetch(urlFor("com.atproto.space.getBlob", WRITER)),
    ]);
    expect(responses.every((r) => r.ok)).toBe(true);
    expect(minted).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("bounds a revoked retry and never reuses the rejected replacement for proofs", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    refuseEveryRead = true;
    expect((await credential.fetch(recordUrl())).status).toBe(401);
    expect(minted).toBe(2);
    const rejected = credential.token;
    await credential.proofFor("did:web:syncer.spaces.computer");
    expect(minted).toBe(3);
    expect(credential.token).not.toBe(rejected);
  });

  it("does not mint without end for a host that says every credential is revoked", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    refuseEveryRead = true;
    for (let i = 0; i < 6; i++) expect((await credential.fetch(recordUrl())).status).toBe(401);
    // One re-mint for the first refusal, and one more so the refused replacement isn't reused.
    expect(minted).toBe(3);
  });

  it("believes an honest host's later revocation once the window has passed", async () => {
    lifetime = 3600;
    const credential = await getSpaceCredential(DID, session, SPACE);
    revoked.add(credential.token);
    expect((await credential.fetch(recordUrl())).ok).toBe(true);
    expect(minted).toBe(2);
    // Revoked again soon after. Trusted once more within the window.
    revoked.add(credential.token);
    vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
    expect((await credential.fetch(recordUrl())).ok).toBe(true);
    expect(minted).toBe(3);
    // A third within the window isn't trusted, so the read fails.
    revoked.add(credential.token);
    vi.mocked(Date.now).mockReturnValue(NOW + 2 * 60_000);
    expect((await credential.fetch(recordUrl())).status).toBe(401);
    // After the window it's a new revocation, fixed by one new credential.
    vi.mocked(Date.now).mockReturnValue(NOW + 11 * 60_000);
    expect((await credential.fetch(recordUrl())).ok).toBe(true);
    expect(minted).toBe(4);
  });

  it("does not sign proofs with a replacement the host refused after a failed retry", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    refuseEveryRead = true;
    // The retry with the replacement never reaches the host.
    const realRead = transport.getMockImplementation()!;
    let reads = 0;
    transport.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.endsWith(".authorizeSpaceSync") && ++reads === 2) throw new TypeError("network down");
      return realRead(input, init);
    });
    await expect(credential.fetch(recordUrl())).rejects.toThrow("network down");
    expect(minted).toBe(2);
    const replacement = credential.token;
    // The next read sees the replacement refused.
    expect((await credential.fetch(recordUrl())).status).toBe(401);
    await credential.proofFor("did:web:syncer.spaces.computer");
    expect(credential.token).not.toBe(replacement);
    expect(minted).toBe(3);
  });

  it("counts reads refused together, before their shared renewal, as one retirement", async () => {
    lifetime = 3600;
    const credential = await getSpaceCredential(DID, session, SPACE);
    revoked.add(credential.token);
    const all = await Promise.all([1, 2, 3].map(() => credential.fetch(recordUrl())));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(minted).toBe(2);
    // The window still allows revoking the replacement once.
    revoked.add(credential.token);
    vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
    expect((await credential.fetch(recordUrl())).ok).toBe(true);
    expect(minted).toBe(3);
  });

  it("does not mint again for a refusal of a credential already replaced", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    const original = credential.token;
    refuseEveryRead = true;
    expect((await credential.fetch(recordUrl())).status).toBe(401);
    await credential.proofFor("did:web:syncer.spaces.computer");
    expect(minted).toBe(3);
    // Late refusals of the original token, from concurrent reads.
    for (let i = 0; i < 4; i++) {
      revoked.add(original);
      expect((await credential.fetch(recordUrl())).status).toBe(401);
    }
    await credential.proofFor("did:web:syncer.spaces.computer");
    expect(minted).toBe(3);
  });

  it("does not serve a revoked token after its session loses authorization", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    revoked.add(credential.token);
    session.mockImplementation(async () => json(403, { error: "NotAuthorized" }));
    await expect(credential.fetch(recordUrl())).rejects.toThrow("NotAuthorized");
    const sends = transport.mock.calls.length;
    await expect(credential.proofFor("did:web:syncer.spaces.computer")).rejects.toThrow("NotAuthorized");
    expect(transport).toHaveBeenCalledTimes(sends);
  });

  it("asks for a MAC with a fresh key share on every read that carries one", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    const first = await credential.fetch(recordUrl());
    const second = await credential.fetch(recordUrl());
    expect(first.ok && second.ok).toBe(true);
    const wants = sent.slice(1).map((r) => r.headers["accept-signature"]);
    expect(wants[0]).toMatch(/^[a-z-]+=\("atproto-space-record";sf\);keyid="did:key:zDn.*";tag="atproto-space-record"$/);
    expect(wants[0]).not.toBe(wants[1]);
    expect(wants[0]).not.toContain(credential.key.did());
    await credential.fetch(urlFor("com.atproto.space.listRecords", WRITER));
    expect(sent.at(-1)!.headers["accept-signature"]).toBeUndefined();
  });

  it("verifies the commit on every oplog page", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    const first = await credential.fetch(urlFor("com.atproto.space.listRepoOps", WRITER));
    expect(first.ok).toBe(true);
    expect(sent.at(-1)!.headers["accept-signature"]).toMatch(/tag="atproto-space-commit"$/);
    const last = await credential.fetch(`${urlFor("com.atproto.space.listRepoOps", WRITER)}&cursor=page`);
    expect(last.ok).toBe(true);
    expect(sent.at(-1)!.headers["accept-signature"]).toMatch(/tag="atproto-space-commit"$/);
  });

  it("refetches the writer key once after a MAC failure, then refuses the reply", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    tamper = true;
    await expect(credential.fetch(recordUrl())).rejects.toMatchObject({ error: "InvalidSpaceMac" });
    expect(sent.length).toBe(3);
    expect(vi.mocked(resolveDidDocument).mock.calls.map((c) => c[1])).toEqual([false, true]);
    await expect(credential.fetch(urlFor("com.atproto.space.listRepoOps", WRITER))).rejects.toMatchObject({ error: "InvalidSpaceMac" });
  });

  it("recovers when the writer rotated its KEM key since the cached document", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    staleKem = await P256Keypair.create();
    const response = await credential.fetch(recordUrl());
    expect(response.ok).toBe(true);
    expect(sent.length).toBe(3);
  });

  it("names a writer that has not published a KEM key yet", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    vi.mocked(resolveDidDocument).mockResolvedValue({ id: WRITER, verificationMethod: [] } as never);
    await expect(credential.fetch(recordUrl())).rejects.toThrow(/hasn't published a key/);
    expect(sent.length).toBe(1);
  });

  it("looks a cached document without a KEM key up again before giving up", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    vi.mocked(resolveDidDocument).mockImplementation(async (_did, fresh) =>
      (fresh ? kemDoc(publishedKem) : { id: WRITER, verificationMethod: [] }) as never);
    expect((await credential.fetch(recordUrl())).ok).toBe(true);
    expect(vi.mocked(resolveDidDocument).mock.calls.map((c) => c[1])).toEqual([false, true]);
  });

  it("reports a writer whose document cannot be fetched as a lookup failure", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    vi.mocked(resolveDidDocument).mockResolvedValue(null);
    await expect(credential.fetch(recordUrl())).rejects.toMatchObject({ error: "ServiceNotResolvable" });
  });

  it.each([
    ["another record's uri", () => { reply.uri = `${SPACE}/${WRITER}/${COLLECTION}/other`; }],
    ["a value that does not encode to its cid", () => { reply.value = { $type: COLLECTION, text: "changed" }; }],
    ["no MAC header", () => { reply.omitMac = true; }],
  ])("refuses a record reply with %s", async (_label, setup) => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    setup();
    await expect(credential.fetch(recordUrl())).rejects.toMatchObject({ error: "InvalidSpaceMac" });
  });

  it("forgets the syncer's tokens in memory and in storage", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    clearNotifyTokens();
    expect(rememberNotifyTokens({ [SPACE]: "tok" })).toEqual([SPACE]);
    expect(store.has("os-notify-tokens")).toBe(true);
    clearNotifyTokens();
    expect(store.has("os-notify-tokens")).toBe(false);
    await getSpaceCredential(DID, session, SPACE);
    expect(bodies[0].notify).toBeUndefined();
    expect(rememberNotifyTokens({ [SPACE]: "tok" })).toEqual([SPACE]);
    clearNotifyTokens();
  });

  it("refuses a commit for another repo, and a reply without a commit", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    reply.commitRepo = DID;
    await expect(credential.fetch(urlFor("com.atproto.space.listRepoOps", WRITER))).rejects.toMatchObject({ error: "InvalidSpaceMac" });
    reply = { omitCommit: true, omitMac: true };
    await expect(credential.fetch(urlFor("com.atproto.space.listRepoOps", WRITER))).rejects.toMatchObject({ error: "InvalidSpaceMac" });
    await expect(credential.fetch(urlFor("com.atproto.space.getLatestCommit", WRITER))).rejects.toMatchObject({ error: "InvalidSpaceMac" });
  });

  it("registers the syncer once its token for the space is known, and reads without it if the syncer does not confirm", async () => {
    expect(rememberNotifyTokens({ [SPACE]: "tok" })).toEqual([SPACE]);
    expect(rememberNotifyTokens({ [SPACE]: "tok" })).toEqual([]);
    await getSpaceCredential(DID, session, SPACE);
    expect(bodies[0].notify).toEqual({ endpoint: "https://syncer.spaces.computer", token: "tok" });

    clearCredentialCache();
    transport.mockImplementationOnce(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json(400, { error: "RegistrationNotConfirmed" });
    });
    const credential = await getSpaceCredential(DID, session, SPACE);
    expect(credential.token).toBeTruthy();
    expect(bodies.slice(1).map((b) => b.notify)).toEqual([{ endpoint: "https://syncer.spaces.computer", token: "tok" }, undefined]);
    expect(session).toHaveBeenCalledTimes(3);
  });

  it("records a revocation that arrives on the MAC retry", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    tamper = true;
    const token = credential.token;
    transport.mockImplementationOnce(async (input, init) => {
      sent.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers)) });
      return hostRead(new URL(String(input)), Object.fromEntries(new Headers(init?.headers)));
    }).mockImplementationOnce(async () => json(401, { error: "CredentialRevoked" }));
    expect((await credential.fetch(recordUrl())).status).toBe(401);
    tamper = false;
    expect((await credential.fetch(recordUrl())).ok).toBe(true);
    expect(credential.token).not.toBe(token);
  });

  it("invalidates held credentials when account caches are cleared", async () => {
    const credential = await getSpaceCredential(DID, session, SPACE);
    clearCredentialCache();
    await expect(credential.fetch(urlFor("com.atproto.space.listWriters"))).rejects.toThrow("Sign in again");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("credential lifetime metadata", () => {
  beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(NOW); });
  afterEach(() => { vi.restoreAllMocks(); });
  const valid = () => ({ iat: seconds(), exp: seconds() + 600, jti: "token-id" });
  it("accepts ten-minute credentials and the one-hour maximum", () => {
    expect(__testing__.credentialExpiry(jwt(valid()))).toBe(NOW + 600_000);
    expect(__testing__.credentialExpiry(jwt({ ...valid(), exp: seconds() + 3600 }))).toBe(NOW + 3_600_000);
  });
  it("accepts the shortest lifetime allowed", () => {
    expect(__testing__.credentialExpiry(jwt({ ...valid(), exp: seconds() + 120 }))).toBe(NOW + 120_000);
  });
  it("counts the lifetime from receipt on the local clock, whatever the host clock says", () => {
    const skew = 10 * 60;
    expect(__testing__.credentialExpiry(jwt({ ...valid(), iat: seconds() - skew, exp: seconds() - skew + 600 }))).toBe(NOW + 600_000);
    expect(__testing__.credentialExpiry(jwt({ ...valid(), iat: seconds() + skew, exp: seconds() + skew + 600 }))).toBe(NOW + 600_000);
  });
  it.each([
    { iat: undefined }, { exp: undefined }, { jti: "" }, { jti: undefined },
    { iat: Infinity }, { exp: "later" }, { exp: NOW / 1000 },
    { exp: NOW / 1000 + 3601 },
    { exp: NOW / 1000 + 1 }, { exp: NOW / 1000 + 119 },
  ])("rejects invalid lifetime claims %j", (patch) => {
    expect(() => __testing__.credentialExpiry(jwt({ ...valid(), ...patch }))).toThrow(/invalid space credential lifetime/);
  });
});
