import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { createSpaceCredential, createSpaceSigHeaders } from "@atproto/space";
import {
  credentialSigningKey,
  normalizeProofHeaders,
  isNotifyToken,
  notifyToken,
  parseSpaceUpdate,
  fromLegacySpaceUri,
  verifyEventSpaceAccess,
  holderOf,
  streamRoom,
} from "./protocol.mjs";

const AUTHORITY = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_AUTHORITY = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const SPACE = `at:space/${AUTHORITY}/computer.spaces.chat/3mabcdefghij2`;
const AUDIENCE = "did:web:syncer.spaces.computer";
const REV = "3mabcdefghij2";
const NEXT_REV = "3mabcdefghij3";
let authorityKey, readerKey, otherKey, dedicatedKey;
const LABEL = "sig";

before(async () => {
  [authorityKey, readerKey, otherKey, dedicatedKey] = await Promise.all(
    Array.from({ length: 4 }, () => P256Keypair.create()),
  );
});

function authorityDoc() {
  return {
    id: AUTHORITY,
    verificationMethod: [
      { id: "#atproto", publicKeyMultibase: authorityKey.did().slice("did:key:".length) },
      { id: `${AUTHORITY}#atproto_space`, publicKeyMultibase: dedicatedKey.did().slice("did:key:".length) },
    ],
  };
}

async function signedHeaders(credential, key = readerKey, audience = AUDIENCE) {
  const { headers } = await createSpaceSigHeaders({
    authorization: `Atproto-Space-Credential ${credential}`,
    audience,
    keypair: key,
  });
  return headers;
}

async function verify(credential, headers, overrides = {}) {
  const access = await verifyAccess(credential, headers, overrides);
  return access && access.exp;
}

async function verifyAccess(credential, headers, overrides = {}) {
  return verifyEventSpaceAccess({
    space: SPACE,
    credential,
    headers: headers ?? await signedHeaders(credential),
    audience: AUDIENCE,
    getSigningKey: (iss) => credentialSigningKey(authorityDoc(), iss),
    ...overrides,
  });
}

// Sign malformed claims too, so rejection exercises validation rather than
// failing only because a hand-edited JWT has an invalid signature.
async function rawCredential(payloadChanges = {}, headerChanges = {}, key = authorityKey) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: key.jwtAlg, typ: "atproto-space-credential+jwt", kid: "#atproto", ...headerChanges };
  const payload = {
    iss: AUTHORITY,
    sub: SPACE,
    iat: now,
    exp: now + 600,
    jti: "test-credential",
    cnf: { kid: readerKey.did() },
    ...payloadChanges,
  };
  const input = [header, payload].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${input}.${Buffer.from(await key.sign(new TextEncoder().encode(input))).toString("base64url")}`;
}

describe("syncer space admission", () => {
  it("accepts an authority credential and its audience-bound HTTP signature", async () => {
    const credential = await createSpaceCredential({
      iss: AUTHORITY,
      sub: SPACE,
      keyId: readerKey.did(),
      keypair: authorityKey,
    });
    const payload = JSON.parse(Buffer.from(credential.split(".")[1], "base64url").toString());
    assert.equal(payload.exp - payload.iat, 600);
    const headers = await signedHeaders(credential);
    assert.equal(await verify(credential, headers), payload.exp);
    assert.deepEqual(await verifyAccess(credential, headers), { exp: payload.exp, iat: payload.iat });
    // Credentials and audience-bound signatures are reusable until expiry.
    assert.equal(await verify(credential, headers), payload.exp);
  });

  it("accepts only the authority's #atproto key, named exactly", async () => {
    for (const kid of ["#atproto_space", `${AUTHORITY}#atproto_space`, "atproto", `${AUTHORITY}#atproto`, undefined]) {
      assert.equal(await verify(await rawCredential({}, { kid }, authorityKey)), false, String(kid));
    }
    assert.equal(await verify(await rawCredential({}, { kid: "#atproto" }, dedicatedKey)), false);
  });

  it("retries authority signature verification with a fresh signing key", async () => {
    const credential = await rawCredential();
    const calls = [];
    assert.equal(typeof await verify(credential, undefined, {
      getSigningKey: (iss, refresh) => {
        calls.push({ iss, refresh });
        return (refresh ? authorityKey : otherKey).did();
      },
    }), "number");
    assert.deepEqual(calls.map((call) => call.refresh), [false, true]);
    assert.ok(calls.every((call) => call.iss === AUTHORITY));
  });

  it("rejects a credential signed by another authority key", async () => {
    assert.equal(await verify(await rawCredential({}, {}, otherKey)), false);
  });

  it("rejects wrong authority or space before resolving any signing key", async () => {
    let lookups = 0;
    const getSigningKey = () => { lookups += 1; return authorityKey.did(); };
    for (const changes of [{ iss: OTHER_AUTHORITY }, { sub: `${SPACE}different` }]) {
      assert.equal(await verify(await rawCredential(changes), undefined, { getSigningKey }), false);
    }
    assert.equal(lookups, 0);
  });

  it("rejects obsolete credentials, missing claims, invalid lifetime and JWT audience", async (t) => {
    // Fix the clock for the whole test. The credentials below are created at this second.
    const now = 1_800_000_000;
    t.mock.method(Date, "now", () => now * 1000);
    for (const changes of [
      { cnf: { jkt: "old-dpop-thumbprint" } },
      { cnf: { kid: "not-a-did" } },
      { iat: undefined }, { iat: "123" }, { iat: null },
      { exp: undefined }, { exp: "123" }, { exp: null },
      { exp: now }, { exp: now + 3601 },
      { jti: undefined }, { jti: "" }, { jti: 123 },
      { aud: AUDIENCE }, { aud: null },
    ]) {
      assert.equal(await verify(await rawCredential(changes)), false, JSON.stringify(changes));
    }
    assert.equal(await verify(await rawCredential({}, { typ: "JWT" })), false);
    assert.equal(await verify(await rawCredential({}, { alg: "ES256K" })), false);
  });

  it("enforces the five-second time window and one-hour maximum", async (t) => {
    const now = 1_800_000_000;
    t.mock.method(Date, "now", () => now * 1000);
    assert.equal(await verify(await rawCredential({ exp: now + 3600 })), now + 3600);
    assert.equal(await verify(await rawCredential({ iat: now + 5, exp: now + 605 })), now + 605);
    assert.equal(await verify(await rawCredential({ iat: now + 6, exp: now + 606 })), false);
    assert.equal(await verify(await rawCredential({ iat: now - 600, exp: now - 4 })), now - 4);
    assert.equal(await verify(await rawCredential({ iat: now - 600, exp: now - 5 })), false);
  });

  it("requires the bound P-256 key rather than another reader or key type", async () => {
    const credential = await rawCredential();
    assert.equal(await verify(credential, await signedHeaders(credential, otherKey)), false);
    const secp = await Secp256k1Keypair.create();
    assert.equal(await verify(await rawCredential({ cnf: { kid: secp.did() } })), false);
  });

  it("binds the exact credential and bare syncer audience", async () => {
    const credential = await rawCredential();
    assert.equal(await verify(credential, await signedHeaders(credential, readerKey, `${AUDIENCE}#atproto_space_syncer`)), false);
    const headers = await signedHeaders(credential);
    assert.equal(await verify(credential, { ...headers, authorization: `Bearer ${credential}` }), false);
    assert.equal(await verify(credential, { ...headers, authorization: `Atproto-Space-Credential ${credential}changed` }), false);
    // The Atproto-Space authorization scheme is rejected.
    assert.equal(await verify(credential, { ...headers, authorization: `Atproto-Space ${credential}` }), false);
    assert.equal(await verify(credential, { ...headers, "atproto-space-audience": OTHER_AUTHORITY }), false);
    const otherAudience = await signedHeaders(credential, readerKey, OTHER_AUTHORITY);
    otherAudience["atproto-space-audience"] = AUDIENCE;
    assert.equal(await verify(credential, otherAudience), false);
  });

  it("rejects ambiguous, missing, or old proof headers", async () => {
    const credential = await rawCredential();
    const headers = await signedHeaders(credential);
    for (const name of ["authorization", "atproto-space-audience", "signature-input", "signature"]) {
      assert.equal(await verify(credential, { ...headers, [name]: [headers[name], headers[name]] }), false);
      assert.equal(await verify(credential, { ...headers, [name.toUpperCase()]: headers[name] }), false);
      const missing = { ...headers };
      delete missing[name];
      assert.equal(await verify(credential, missing), false);
    }
    assert.equal(await verify(credential, "old-DPoP-proof"), false);
    assert.equal(await verify(credential, { ...headers, signature: `${LABEL}=:!!!:` }), false);
    assert.equal(await verify(credential, { ...headers, "signature-input": `${LABEL}=("authorization")` }), false);
    // The tag is required and must name this use.
    const untagged = headers["signature-input"].replace(/;tag="[^"]*"/, "");
    assert.equal(await verify(credential, { ...headers, "signature-input": untagged }), false);
    const wrongTag = headers["signature-input"].replace(/tag="[^"]*"/, 'tag="other"');
    assert.equal(await verify(credential, { ...headers, "signature-input": wrongTag }), false);
    // The tag names the signature; any label is accepted.
    assert.equal(typeof await verify(credential, {
      ...headers,
      "signature-input": headers["signature-input"].replace(`${LABEL}=`, "other-label="),
      signature: headers.signature.replace(`${LABEL}=`, "other-label="),
    }), "number");
  });

  it("accepts high-S compact signatures through the shared verifier", async () => {
    const credential = await rawCredential();
    const headers = await signedHeaders(credential);
    const signature = Buffer.from(headers.signature.slice(`${LABEL}=:`.length, -1), "base64");
    const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const s = BigInt(`0x${signature.subarray(32).toString("hex")}`);
    const highS = s > order / 2n ? s : order - s;
    Buffer.from(highS.toString(16).padStart(64, "0"), "hex").copy(signature, 32);
    headers.signature = `${LABEL}=:${signature.toString("base64")}:`;
    assert.equal(typeof await verify(credential, headers), "number");
  });

  it("rejects DER signatures through the shared verifier", async () => {
    const credential = await rawCredential();
    const headers = await signedHeaders(credential);
    const compact = Buffer.from(headers.signature.slice(`${LABEL}=:`.length, -1), "base64");
    const integers = [compact.subarray(0, 32), compact.subarray(32)]
      .flatMap((part) => {
        const value = part[0] & 0x80 ? [0, ...part] : [...part];
        return [2, value.length, ...value];
      });
    const der = Buffer.from([0x30, integers.length, ...integers]);
    headers.signature = `${LABEL}=:${der.toString("base64")}:`;
    assert.equal(await verify(credential, headers), false);
  });
});

describe("authority key selection", () => {
  it("uses #atproto and never a former dedicated space key", () => {
    assert.equal(credentialSigningKey(authorityDoc(), AUTHORITY), authorityKey.did());
    const onlyDedicated = { ...authorityDoc(), verificationMethod: authorityDoc().verificationMethod.slice(1) };
    assert.throws(() => credentialSigningKey(onlyDedicated, AUTHORITY));
    const foreign = { ...authorityDoc(), verificationMethod: [{ id: `${OTHER_AUTHORITY}#atproto`, publicKeyMultibase: "z" }] };
    assert.throws(() => credentialSigningKey(foreign, AUTHORITY));
    assert.throws(() => credentialSigningKey(authorityDoc(), OTHER_AUTHORITY));
  });

  it("refuses a key multibase of any other length before building a did:key", () => {
    const good = authorityKey.did().slice("did:key:".length);
    assert.equal(good.length, 49);
    for (const publicKeyMultibase of [`${good}1`, good.slice(0, -1), `z${"1".repeat(200_000)}`, `y${good.slice(1)}`, `z0${good.slice(2)}`]) {
      const doc = { id: AUTHORITY, verificationMethod: [{ id: "#atproto", publicKeyMultibase }] };
      assert.throws(() => credentialSigningKey(doc, AUTHORITY), /No credential signing key/);
    }
  });
});

describe("space update forwarding", () => {
  const write = () => ({
    $type: "com.atproto.space.defs#repoWrite",
    repo: OTHER_AUTHORITY,
    repoRev: REV,
    data: { $bytes: Buffer.alloc(32, 251).toString("base64") },
    spaceRev: NEXT_REV,
    prevSpaceRev: REV,
  });
  const frame = ({ $type: _type, ...rest }) => ({ kind: "write", space: SPACE, ...rest });

  it("takes a space only in the at:space/ form", () => {
    const old = SPACE.replace(/^at:space\/([^/]+)\//, "at://$1/space/");
    assert.notEqual(parseSpaceUpdate({ space: SPACE, update: write() }), null);
    assert.equal(parseSpaceUpdate({ space: old, update: write() }), null);
    assert.equal(parseSpaceUpdate({ space: `at:space/alice.example/computer.spaces.chat/k`, update: write() }), null);
  });

  it("moves a stored old-form space to the new form, and leaves anything else", () => {
    const old = SPACE.replace(/^at:space\/([^/]+)\//, "at://$1/space/");
    assert.equal(fromLegacySpaceUri(old), SPACE);
    assert.equal(fromLegacySpaceUri(SPACE), SPACE);
    assert.equal(fromLegacySpaceUri(`at://${AUTHORITY}/app.bsky.feed.post/3k`), `at://${AUTHORITY}/app.bsky.feed.post/3k`);
    assert.equal(fromLegacySpaceUri(7), 7);
  });

  it("preserves the complete revision chain and accepts first updates without a predecessor", () => {
    const update = write();
    assert.deepEqual(parseSpaceUpdate({ space: SPACE, update }), frame(update));
    delete update.prevSpaceRev;
    update.data.$bytes = update.data.$bytes.replace(/=+$/, "");
    assert.deepEqual(parseSpaceUpdate({ space: SPACE, update }), frame(update));
  });

  it("rejects malformed identity, revision, or data fields", () => {
    for (const patch of [
      { repo: "not-a-did" },
      { repoRev: undefined }, { repoRev: "123" }, { spaceRev: "0mabcdefghij2" }, { spaceRev: "7zzzzzzzzzzzz" },
      { prevSpaceRev: null }, { prevSpaceRev: 123 },
      { data: "data" }, { data: { $bytes: "!" } },
      { data: { $bytes: Buffer.alloc(31).toString("base64") } },
    ]) {
      assert.equal(parseSpaceUpdate({ space: SPACE, update: { ...write(), ...patch } }), null, JSON.stringify(patch));
    }
    assert.equal(parseSpaceUpdate({ space: "not-a-space", update: write() }), null);
    assert.equal(parseSpaceUpdate({ space: SPACE }), null);
    assert.equal(parseSpaceUpdate(null), null);
    assert.equal(parseSpaceUpdate([]), null);
  });

  it("reads removals, deletions and lapsed registrations, and passes over types it does not know", () => {
    const removed = { $type: "com.atproto.space.defs#repoRemoved", repo: OTHER_AUTHORITY, spaceRev: NEXT_REV };
    assert.deepEqual(parseSpaceUpdate({ space: SPACE, update: removed }),
      { kind: "removed", space: SPACE, repo: OTHER_AUTHORITY, spaceRev: NEXT_REV });
    assert.equal(parseSpaceUpdate({ space: SPACE, update: { ...removed, repo: "x" } }), null);
    assert.deepEqual(parseSpaceUpdate({ space: SPACE, update: { $type: "com.atproto.space.notifySpaceUpdate#spaceDeleted" } }),
      { kind: "deleted", space: SPACE });
    assert.deepEqual(parseSpaceUpdate({ space: SPACE, update: { $type: "com.atproto.space.notifySpaceUpdate#registrationExpired", spaceRev: REV } }),
      { kind: "expired", space: SPACE });
    assert.deepEqual(parseSpaceUpdate({ space: SPACE, update: { $type: "com.example.later" } }), { kind: "ignored", space: SPACE });
  });
});

describe("notify tokens", () => {
  const secret = Buffer.alloc(32, 1);
  it("are the same for a space every time, differ between spaces and secrets, and check only exactly", () => {
    const token = notifyToken(secret, SPACE);
    assert.equal(notifyToken(secret, SPACE), token);
    assert.notEqual(notifyToken(secret, `${SPACE}x`), token);
    assert.notEqual(notifyToken(Buffer.alloc(32, 2), SPACE), token);
    assert.equal(isNotifyToken(secret, SPACE, token), true);
    assert.equal(isNotifyToken(secret, `${SPACE}x`, token), false);
    assert.equal(isNotifyToken(secret, SPACE, `${token}x`), false);
    assert.equal(isNotifyToken(secret, SPACE, undefined), false);
    assert.equal(isNotifyToken(secret, SPACE, "x".repeat(600)), false);
  });

  const DAY = 24 * 3600_000;
  const noon = 20_000 * DAY + 12 * 3600_000;
  it("are the same within a day and change at the day's end", () => {
    assert.equal(notifyToken(secret, SPACE, noon), notifyToken(secret, SPACE, noon + 11 * 3600_000));
    assert.notEqual(notifyToken(secret, SPACE, noon), notifyToken(secret, SPACE, noon + 12 * 3600_000));
  });

  it("are accepted for the current and the previous day only", () => {
    const yesterday = notifyToken(secret, SPACE, noon - DAY);
    const today = notifyToken(secret, SPACE, noon);
    const tomorrow = notifyToken(secret, SPACE, noon + DAY);
    assert.equal(isNotifyToken(secret, SPACE, today, noon), true);
    assert.equal(isNotifyToken(secret, SPACE, yesterday, noon), true);
    assert.equal(isNotifyToken(secret, SPACE, tomorrow, noon), false);
    assert.equal(isNotifyToken(secret, SPACE, notifyToken(secret, SPACE, noon - 2 * DAY), noon), false);
  });

  it("carry a registration across the day boundary, then let a stale one go", () => {
    const registered = notifyToken(secret, SPACE, noon);
    const justAfter = noon + 12 * 3600_000 + 1;
    // A token issued before midnight still works right after it.
    assert.equal(isNotifyToken(secret, SPACE, registered, justAfter), true);
    // The new day's token is issued now and works.
    assert.equal(isNotifyToken(secret, SPACE, notifyToken(secret, SPACE, justAfter), justAfter), true);
    // A day later the old registration is gone.
    assert.equal(isNotifyToken(secret, SPACE, registered, justAfter + DAY), false);
  });
});

it("normalizes header names without merging fields or accepting line breaks", () => {
  assert.equal(normalizeProofHeaders({ Authorization: "one" }).authorization, "one");
  assert.equal(normalizeProofHeaders({ Authorization: "one", authorization: "two" }), null);
  assert.equal(normalizeProofHeaders({ authorization: "one\r\ntwo" }), null);
  assert.equal(normalizeProofHeaders({ "bad name": "one" }), null);
});

describe("holderOf", () => {
  it("is a did:plc itself, and one name for every did:web under a domain", () => {
    assert.equal(holderOf("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa"), "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
    for (const did of ["did:web:example.com", "did:web:u1.Example.com", "did:web:example.com:u:2", "did:web:a.b.example.com%3A8443"]) {
      assert.equal(holderOf(did), "did:web:example.com");
    }
    assert.notEqual(holderOf("did:web:example.org"), holderOf("did:web:example.com"));
    // Uses registrable domains, not the last two labels.
    assert.notEqual(holderOf("did:web:alice.co.uk"), holderOf("did:web:bob.co.uk"));
    assert.notEqual(holderOf("did:web:alice.github.io"), holderOf("did:web:bob.github.io"));
    assert.equal(holderOf("did:web:u1.alice.co.uk"), "did:web:alice.co.uk");
  });
});

describe("streamRoom", () => {
  const a = "did:web:a.example.com", b = "did:web:b.example.com", c = "did:plc:cccccccccccccccccccccccc";
  const H = "example.com";
  const s = (did, holder = H) => ({ did, holder });

  it("closes nothing while the holder has room", () => {
    assert.deepEqual(streamRoom([s(a), s(c, c)], b, H, 3), []);
  });

  it("counts a domain's identities together, and closes the account's own oldest", () => {
    const streams = [s(a), s(b), s(a)];
    assert.deepEqual(streamRoom(streams, a, H, 3), [streams[0]]);
  });

  it("refuses an identity with none open when its siblings fill the share", () => {
    assert.equal(streamRoom([s(a), s(a), s(a)], b, H, 3), null);
  });

  it("leaves other holders alone", () => {
    assert.deepEqual(streamRoom([s(a), s(a), s(a)], c, c, 3), []);
  });
});
