import assert from "node:assert/strict";
import { mintSpaceCredential, rememberNotifyTokens, type SessionFetch } from "../src/lib/spaces/credential";
import { createSpace, deleteSpace, describeSpace, getRecord, listWriters, listSpaces, putSpaceRecord } from "../src/lib/spaces/client";
import { dateToTid } from "../src/lib/spaces/tid";
import { kemKeyFor, wantMac, WANT_MAC_HEADER } from "../src/lib/spaces/mac";
import { RECORD_MAC_PROFILE } from "@atproto/space";
import { SYNCER_HOST } from "../src/lib/site";

// Deployment check against a throwaway account on a spaces-capable PDS and a
// syncer. It creates and deletes one temporary private space.
//   npm run build:smoke && node dist/smoke-spaces.mjs
// Settings come from the environment, not arguments, so they stay out of logs:
//   PDS_URL, SPACES_IDENTIFIER, SPACES_PASSWORD, SYNCER_URL
const pds = process.env.PDS_URL;
const syncer = process.env.SYNCER_URL;
const identifier = process.env.SPACES_IDENTIFIER;
const password = process.env.SPACES_PASSWORD;
assert(pds, "Set PDS_URL in the environment");
assert(syncer, "Set SYNCER_URL in the environment");
assert(identifier, "Set SPACES_IDENTIFIER in the environment");
assert(password, "Set SPACES_PASSWORD in the environment");
// The app registers the syncer it was built with (NEXT_PUBLIC_SYNCER_HOST).
assert.equal(new URL(syncer).host, SYNCER_HOST, "SYNCER_URL must be the host the app registers (NEXT_PUBLIC_SYNCER_HOST)");
// The syncer's did:web is its host.
const syncerDid = `did:web:${new URL(syncer).host.replace(":", "%3A")}`;
const syncerService = `${syncerDid}#atproto_space_syncer`;
const sessionResponse = await fetch(`${pds}/xrpc/com.atproto.server.createSession`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ identifier, password }), signal: AbortSignal.timeout(15_000),
});
assert.equal(sessionResponse.status, 200, "test account sign-in failed");
const session = await sessionResponse.json() as { did: string; accessJwt: string; refreshJwt: string };
const pdsFetch: SessionFetch = (pathname, init) => {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${session.accessJwt}`);
  return fetch(new URL(pathname, pds), { ...init, headers, signal: init?.signal ?? AbortSignal.timeout(15_000) });
};
async function serviceToken(aud: string, lxm: string) {
  const res = await pdsFetch(`/xrpc/com.atproto.server.getServiceAuth?${new URLSearchParams({ aud, lxm })}`);
  assert.equal(res.status, 200, `service authorization failed for ${lxm}`);
  return (await res.json() as { token: string }).token;
}
let space: string | undefined;
let streamTimeout: ReturnType<typeof setTimeout> | undefined;
const streamController = new AbortController();
try {
  const created = await createSpace(pdsFetch, {
    type: "computer.spaces.chat",
    policy: { kind: "members" },
  });
  space = created.uri;
  console.log("PASS spaceType creation");

  const credential = await mintSpaceCredential(pdsFetch, space);
  const payload = credential.payload!;
  assert.equal(Number(payload.exp) - Number(payload.iat), 600, "default credential lifetime");
  assert((payload.cnf as { kid: string }).kid.startsWith("did:key:"));
  // getSpace works only for the owner, over OAuth. A space credential is refused.
  const described = await describeSpace(pdsFetch, null, space);
  assert.equal(described.config.kind, "member", "memberspace policy");
  console.log("PASS body-based credential request (600-second lifetime) and owner policy read");

  const proof = await credential.proofFor(syncerDid);
  const eventsToken = await serviceToken(syncerService, "computer.spaces.syncer.events");
  streamTimeout = setTimeout(() => streamController.abort(), 30_000);
  const stream = await fetch(`${syncer}/events`, {
    method: "POST", headers: { authorization: `Bearer ${eventsToken}`, "content-type": "application/json" },
    body: JSON.stringify({ spaces: [{ space, credential: proof.credential, headers: proof.headers }] }),
    signal: streamController.signal,
  });
  assert.equal(stream.status, 200, "event stream failed");
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function nextFrame(kind: string): Promise<Record<string, unknown>> {
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (data) {
          const event = JSON.parse(data.slice(6));
          if (event.kind === kind) return event;
        }
        continue;
      }
      const chunk = await reader.read();
      assert(!chunk.done, "event stream ended before expected notification");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  }
  const hello = await nextFrame("hello");
  assert((hello.spaces as string[]).includes(space), "syncer must accept the signed credential");
  const tokens = hello.tokens as Record<string, unknown>;
  assert.equal(typeof tokens?.[space], "string", "syncer must hand over its notify token");
  console.log("PASS syncer admission with HTTP-signature proof");

  // With the token, authorizing again registers the syncer. The space host
  // confirms the registration with the syncer first.
  assert.deepEqual(rememberNotifyTokens(tokens), [space]);
  await mintSpaceCredential(pdsFetch, space);
  console.log("PASS syncer registration through authorizeSpaceSync");

  const recordParams = { space, repo: session.did, collection: "computer.spaces.message", rkey: dateToTid(new Date()) };
  await putSpaceRecord(pdsFetch, { ...recordParams, record: {
    $type: "computer.spaces.message", text: "Smoke test message", createdAt: new Date().toISOString(),
  } });
  let cursor: string | undefined;
  let found = false;
  do {
    const listed = await listSpaces(pdsFetch, { spaceType: "computer.spaces.chat", limit: 100, cursor });
    found ||= listed.spaces.some((item) => item.uri === space);
    cursor = listed.cursor;
  } while (cursor && !found);
  assert(found, "spaceType listing must include the space after its first write");
  console.log("PASS spaceType filtering");
  const write = await nextFrame("write");
  assert.equal(write.space, space);
  assert.equal(write.repo, session.did);
  assert.equal(typeof write.repoRev, "string");
  assert.equal(typeof write.spaceRev, "string");
  assert.equal(typeof (write.data as { $bytes: string }).$bytes, "string");
  clearTimeout(streamTimeout);
  streamController.abort();
  console.log("PASS PDS-to-syncer write notification with repoRev, spaceRev and data");

  const first = await listWriters(credential.fetch, pds, { space, limit: 1 });
  assert.equal(first.repos.length, 1);
  assert.equal(first.cursor, first.repos[0].spaceRev);
  assert.equal(first.repos[0].repoRev, write.repoRev);
  const empty = await listWriters(credential.fetch, pds, { space, cursor: first.cursor, limit: 1 });
  assert.equal(empty.repos.length, 0);
  assert.equal(empty.cursor, undefined);
  const record = await getRecord(credential.fetch, pds, recordParams);
  assert.equal((record.value as { text: string }).text, "Smoke test message");
  console.log("PASS repo-audience MAC-verified read and space-revision pagination");

  const original = await credential.proofFor(session.did);
  const revokeToken = await serviceToken(session.did, "com.atproto.space.notifyCredentialsRevoked");
  const revoked = await fetch(`${pds}/xrpc/com.atproto.space.notifyCredentialsRevoked`, {
    method: "POST", headers: { authorization: `Bearer ${revokeToken}`, "content-type": "application/json" },
    body: JSON.stringify({ space, credentials: [credential.payload!.jti] }), signal: AbortSignal.timeout(15_000),
  });
  assert.equal(revoked.status, 200, "targeted credential revocation failed");
  const recordUrl = `${pds}/xrpc/com.atproto.space.getRecord?${new URLSearchParams(recordParams)}`;
  // Request a MAC so the only possible reason for refusal is the revocation.
  const want = await wantMac(RECORD_MAC_PROFILE, await kemKeyFor(session.did));
  const refused = await fetch(recordUrl, {
    headers: { ...original.headers, [WANT_MAC_HEADER]: want.header }, signal: AbortSignal.timeout(15_000),
  });
  assert(!refused.ok);
  assert.equal((await refused.json() as { error: string }).error, "CredentialRevoked");
  await getRecord(credential.fetch, pds, recordParams);
  assert.notEqual(credential.token, original.credential, "client must replace a revoked credential");
  console.log("PASS targeted revocation and client re-mint recovery");
} finally {
  clearTimeout(streamTimeout);
  streamController.abort();
  try {
    if (space) {
      await deleteSpace(pdsFetch, space);
      console.log("PASS temporary space removed");
    }
  } finally {
    await fetch(`${pds}/xrpc/com.atproto.server.deleteSession`, {
      method: "POST", headers: { authorization: `Bearer ${session.refreshJwt}` },
      signal: AbortSignal.timeout(10_000),
    });
  }
}
