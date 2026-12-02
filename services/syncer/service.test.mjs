import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createECDH } from "node:crypto";
import { P256Keypair } from "@atproto/crypto";
import { notifyToken } from "./protocol.mjs";

const HOST = "syncer.example.test";
const AUD = `did:web:${HOST}`;
const LXM_EVENTS = "computer.spaces.syncer.events";
const LXM_INVITE = "computer.spaces.syncer.invite";
const LXM_INVITE_HANDLED = "computer.spaces.syncer.inviteHandled";
const LXM_MEMBERS = "computer.spaces.syncer.members";
const LXM_MEMBER_REMOVED = "computer.spaces.syncer.memberRemoved";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const didFor = (n) => `did:plc:${"a".repeat(23)}${ALPHABET[n]}`;
const spaceFor = (did, key = "one") => `at:space/${did}/at.atproto.test.board/${key}`;

const KEYLESS_PREFIX = `did:plc:${"k".repeat(23)}`;
const keylessFor = (n) => `${KEYLESS_PREFIX}${ALPHABET[n]}`;
const BADKEY_PREFIX = `did:plc:${"j".repeat(23)}`;
/** Accounts whose PLC lookup fails with a 502. */
const DOWN_PREFIX = `did:plc:${"d".repeat(23)}`;
let keylessLookups = 0;
let key, plc, base, dataDir;
let counter = 0;

const b64 = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

/** A service-auth token signed by the shared test key. Every DID resolves to that key. */
async function mint(iss, lxm, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss, aud: AUD, lxm, iat: now, exp: now + 60, jti: `jti-${++counter}-${Math.random()}`, ...claims };
  for (const [k, v] of Object.entries(payload)) if (v === undefined) delete payload[k];
  const signingInput = `${b64({ typ: "JWT", alg: "ES256" })}.${b64(payload)}`;
  const sig = await key.sign(Buffer.from(signingInput));
  return `${signingInput}.${Buffer.from(sig).toString("base64url")}`;
}

const post = (path, token, body) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** A syncer process on its own port and data directory. */
async function startService(extraEnv = {}, prepare = () => {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const dir = mkdtempSync(join(tmpdir(), "syncer-test-"));
  prepare(dir);
  const preload = new URL("./push-test-preload.mjs", import.meta.url).href;
  const servicePath = fileURLToPath(new URL("./syncer-service.mjs", import.meta.url));
  const proc = spawn(process.execPath, ["--import", preload, servicePath], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_HOST: HOST,
      DATA_DIR: dir,
      PLC_URL: `http://127.0.0.1:${plc.address().port}`,
      TRUSTED_PROXY_HOPS: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    proc.once("exit", (code) => reject(new Error(`syncer exited with ${code}`)));
    proc.stdout.on("data", (chunk) => {
      if (String(chunk).includes("listening")) resolve();
    });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    dataDir: dir,
    stop() {
      proc.kill();
      // The process may still be writing its state as it exits.
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

const HEALTH_TOKEN = "test-health-token";
let main;

before(async () => {
  key = await P256Keypair.create();
  const multibase = key.did().slice("did:key:".length);
  plc = createServer((req, res) => {
    const did = decodeURIComponent(req.url.slice(1));
    res.setHeader("content-type", "application/json");
    if (did.startsWith(DOWN_PREFIX)) {
      res.statusCode = 502;
      return res.end("{}");
    }
    // An account whose document has no signing key.
    if (did.startsWith(KEYLESS_PREFIX)) {
      keylessLookups += 1;
      return res.end(JSON.stringify({ id: did, verificationMethod: [] }));
    }
    // An account whose key does not parse as a supported key type.
    if (did.startsWith(BADKEY_PREFIX)) {
      keylessLookups += 1;
      return res.end(JSON.stringify({ id: did, verificationMethod: [{ id: `${did}#atproto`, publicKeyMultibase: `z${"1".repeat(48)}` }] }));
    }
    res.end(JSON.stringify({ id: did, verificationMethod: [
        { id: `${did}#atproto`, publicKeyMultibase: multibase },
        // Another key of the same account, with the same material here. A
        // token naming it is still refused.
        { id: `${did}#atproto_space`, publicKeyMultibase: multibase },
      ],
    }));
  });
  await new Promise((resolve) => plc.listen(0, "127.0.0.1", resolve));
  main = await startService({
    MAX_STREAMS_PER_IP: "2",
    MAX_STREAM_AGE_MS: "100",
    MAX_PENDING_PER_RECIPIENT: "1",
    MAX_PENDING_TOTAL: "2",
    HEALTH_TOKEN,
  });
  base = main.base;
  dataDir = main.dataDir;
});

after(() => {
  main?.stop();
  plc?.close();
});

describe("service tokens", () => {
  const did = didFor(1);
  const ack = (token) =>
    fetch(`${base}/invite/some-id`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });

  it("accepts a well-formed token once and refuses its replay", async () => {
    const token = await mint(did, LXM_INVITE_HANDLED);
    assert.equal((await ack(token)).status, 200);
    assert.equal((await ack(token)).status, 401);
  });

  it("refuses a token with no jti", async () => {
    assert.equal((await ack(await mint(did, LXM_INVITE_HANDLED, { jti: undefined }))).status, 401);
  });

  it("refuses a token that claims to live longer than an hour", async () => {
    const exp = Math.floor(Date.now() / 1000) + 7200;
    assert.equal((await ack(await mint(did, LXM_INVITE_HANDLED, { exp }))).status, 401);
  });

  it("accepts the #atproto key and no other fragment of the issuer", async () => {
    assert.equal((await ack(await mint(`${did}#atproto`, LXM_INVITE_HANDLED))).status, 200);
    for (const iss of [`${did}#atproto_space`, `${did}#other`, `${did}#atproto#atproto`, `${did}#`]) {
      assert.equal((await ack(await mint(iss, LXM_INVITE_HANDLED))).status, 401, iss);
    }
  });

  it("stops checking signatures for an address that keeps sending bad ones", async () => {
    const svc = await startService({ MAX_BAD_SIGNATURES_PER_IP: "3" });
    try {
      const at = (token) =>
        fetch(`${svc.base}/invite/some-id`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
      const forged = async () => {
        const token = await mint(did, LXM_INVITE_HANDLED);
        const sig = Buffer.from(token.split(".")[2], "base64url");
        sig[0] ^= 1;
        return `${token.split(".").slice(0, 2).join(".")}.${sig.toString("base64url")}`;
      };
      assert.equal((await at(await mint(did, LXM_INVITE_HANDLED))).status, 200);
      for (let i = 0; i < 3; i++) assert.equal((await at(await forged())).status, 401);
      // Tokens for the forged issuer from that address are no longer
      // checked, valid or not. The response is 429, not 401.
      const waited = await at(await mint(did, LXM_INVITE_HANDLED));
      assert.equal(waited.status, 429);
      assert.ok(waited.headers.get("retry-after"));
    } finally {
      svc.stop();
    }
  });

  it("keeps a narrow lane for issuers that signed correctly lately, on a penalised address", async () => {
    const svc = await startService({ MAX_BAD_SIGNATURES_PER_IP: "2" });
    try {
      const at = (token) =>
        fetch(`${svc.base}/invite/some-id`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
      const forge = async (iss) => {
        const token = await mint(iss, LXM_INVITE_HANDLED);
        const sig = Buffer.from(token.split(".")[2], "base64url");
        sig[0] ^= 1;
        return `${token.split(".").slice(0, 2).join(".")}.${sig.toString("base64url")}`;
      };
      const [neighbour, other, stranger, third] = [didFor(20), didFor(21), didFor(22), didFor(26)];
      // Three people on one address who have signed in before.
      assert.equal((await at(await mint(neighbour, LXM_INVITE_HANDLED))).status, 200);
      assert.equal((await at(await mint(other, LXM_INVITE_HANDLED))).status, 200);
      assert.equal((await at(await mint(third, LXM_INVITE_HANDLED))).status, 200);
      for (let i = 0; i < 2; i++) assert.equal((await at(await forge(didFor(23)))).status, 401);
      // The address is penalised, but the established issuer still gets through.
      assert.equal((await at(await mint(neighbour, LXM_INVITE_HANDLED))).status, 200);
      // A new issuer does not.
      assert.equal((await at(await mint(stranger, LXM_INVITE_HANDLED))).status, 429);
      // One lane failure closes the lane for that issuer.
      assert.equal((await at(await forge(neighbour))).status, 401);
      assert.equal((await at(await mint(neighbour, LXM_INVITE_HANDLED))).status, 429);
      // Another established issuer still gets through after one lane failure.
      assert.equal((await at(await mint(third, LXM_INVITE_HANDLED))).status, 200);
      // The lane as a whole is bounded, so a second failure closes it for everyone.
      assert.equal((await at(await forge(other))).status, 401);
      assert.equal((await at(await mint(third, LXM_INVITE_HANDLED))).status, 429);
      for (const n of [24, 25]) {
        assert.equal((await at(await mint(didFor(n), LXM_INVITE_HANDLED))).status, 429);
      }
      assert.equal((await at(await mint(other, LXM_INVITE_HANDLED))).status, 429);
    } finally {
      svc.stop();
    }
  });

  it("takes only the handled-invite label for a delete", async () => {
    for (const lxm of [LXM_INVITE, LXM_EVENTS, LXM_MEMBERS]) {
      assert.equal((await ack(await mint(did, lxm))).status, 401, lxm);
    }
  });

  it("keeps one issuer's ids from affecting another's", async () => {
    const jti = "shared-id";
    for (const n of [2, 3]) {
      assert.equal((await ack(await mint(didFor(n), LXM_INVITE_HANDLED, { jti }))).status, 200);
    }
  });
});

describe("space host notices", () => {
  const space = spaceFor(didFor(13));
  const token = () => notifyToken(Buffer.from(readFileSync(join(dataDir, "notify-secret"), "utf8"), "hex"), space);
  const xrpc = (method, body) =>
    fetch(`${base}/xrpc/com.atproto.space.${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const write = {
    $type: "com.atproto.space.defs#repoWrite",
    repo: didFor(14),
    repoRev: "3mabcdefghij2",
    data: { $bytes: Buffer.alloc(32, 7).toString("base64") },
    spaceRev: "3mabcdefghij3",
  };

  it("confirms a registration only with the token it hands out for that space", async () => {
    const ok = await xrpc("confirmRegistration", { space, token: token(), challenge: "c-1" });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { challenge: "c-1" });
    assert.equal((await xrpc("confirmRegistration", { space, token: "guess", challenge: "c-1" })).status, 400);
    assert.equal((await xrpc("confirmRegistration", { space: spaceFor(didFor(15)), token: token(), challenge: "c-1" })).status, 400);
  });

  it("takes an update with the space's token, and refuses one without it", async () => {
    assert.equal((await xrpc("notifySpaceUpdate", { space, token: token(), update: write })).status, 200);
    assert.equal((await xrpc("notifySpaceUpdate", { space, token: "guess", update: write })).status, 400);
    assert.equal((await xrpc("notifySpaceUpdate", { space, token: token(), update: { ...write, repo: "nope" } })).status, 400);
    assert.equal((await xrpc("notifySpaceUpdate", { space, token: token(), update: { $type: "com.example.later" } })).status, 200);
  });

  it("lets an expired registration go when nobody is watching the space", async () => {
    const update = { $type: "com.atproto.space.notifySpaceUpdate#registrationExpired", spaceRev: "3mabcdefghij4" };
    const res = await xrpc("notifySpaceUpdate", { space, token: token(), update });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "RegistrationEnded", message: "Register again for further updates." });
  });

  it("takes the previous epoch's token and refuses older ones", async () => {
    const secret = Buffer.from(readFileSync(join(dataDir, "notify-secret"), "utf8"), "hex");
    const day = 24 * 3600_000;
    const previous = notifyToken(secret, space, Date.now() - day);
    const older = notifyToken(secret, space, Date.now() - 2 * day);
    const next = notifyToken(secret, space, Date.now() + 2 * day);
    assert.equal((await xrpc("confirmRegistration", { space, token: previous, challenge: "c-2" })).status, 200);
    assert.equal((await xrpc("notifySpaceUpdate", { space, token: previous, update: write })).status, 200);
    for (const token of [older, next]) {
      assert.equal((await xrpc("confirmRegistration", { space, token, challenge: "c-2" })).status, 400);
      assert.equal((await xrpc("notifySpaceUpdate", { space, token, update: write })).status, 400);
    }
  });

  it("takes a deletion notice", async () => {
    const update = { $type: "com.atproto.space.notifySpaceUpdate#spaceDeleted" };
    assert.equal((await xrpc("notifySpaceUpdate", { space, token: token(), update })).status, 200);
  });
});

describe("streams", () => {
  const open = async (n) => {
    const controller = new AbortController();
    const res = await fetch(`${base}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(didFor(n), LXM_EVENTS)}`, "content-type": "application/json" },
      body: JSON.stringify({ spaces: [] }),
      signal: controller.signal,
    });
    return { res, controller };
  };

  it("ends a stream that holds no accepted spaces", async () => {
    const { res, controller } = await open(4);
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const ended = await Promise.race([
      (async () => {
        for (;;) if ((await reader.read()).done) return true;
      })(),
      new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    controller.abort();
    assert.equal(ended, true);
  });

  it("caps concurrent streams per address", async () => {
    // Fresh streams end after about a second, so open all three at once.
    const opened = await Promise.all([open(5), open(6), open(7)]);
    const statuses = opened.map((o) => o.res.status).sort();
    for (const o of opened) o.controller.abort();
    assert.deepEqual(statuses, [200, 200, 429]);
  });
});

describe("stream proof budget", () => {
  let svc;
  before(async () => {
    svc = await startService({ MAX_STREAM_PROOFS: "3" });
  });
  after(() => svc.stop());

  const open = async (n, count) => {
    const controller = new AbortController();
    const spaces = Array.from({ length: count }, (_, i) => ({ space: spaceFor(didFor(n), `p${i}`), credential: "x", headers: {} }));
    const res = await fetch(`${svc.base}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(didFor(n), LXM_EVENTS)}`, "content-type": "application/json" },
      body: JSON.stringify({ spaces }),
      signal: controller.signal,
    });
    controller.abort();
    return res.status;
  };

  it("counts the proofs a stream presents, not only the calls", async () => {
    assert.equal(await open(21, 2), 200);
    assert.equal(await open(21, 2), 429);
    // Another account has its own budget.
    assert.equal(await open(22, 3), 200);
  });
});

describe("issuers with no key", () => {
  let svc;
  before(async () => {
    svc = await startService({ MAX_ISSUER_MISSES_PER_IP: "2" });
  });
  after(() => svc?.stop());

  it("charges a document with no usable key to the asking address, like a missing one", async () => {
    const before_ = keylessLookups;
    const ack = async (did) =>
      fetch(`${svc.base}/invite/some-id`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${await mint(did, LXM_INVITE_HANDLED)}` },
      });
    // No key, a key that does not parse, then two more of either. The last
    // gets a 429.
    const statuses = [];
    for (const did of [keylessFor(1), `${BADKEY_PREFIX}a`, keylessFor(3), `${BADKEY_PREFIX}b`]) {
      statuses.push((await ack(did)).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429]);
    // Two lookups use up the budget. After that one more goes through the
    // slow lane, and the next gets a 429.
    assert.equal(keylessLookups - before_, 3);
  });
});

describe("issuer lookup failures", () => {
  it("answers 503 when the issuer's document can't be fetched just now, and 401 when it has no key", async () => {
    const ack = async (did) =>
      fetch(`${base}/invite/some-id`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${await mint(did, LXM_INVITE_HANDLED)}` },
      });
    const down = await ack(`${DOWN_PREFIX}a`);
    assert.equal(down.status, 503);
    assert.equal(down.headers.get("retry-after"), "30");
    // The brief cached miss answers the same.
    assert.equal((await ack(`${DOWN_PREFIX}a`)).status, 503);
    assert.equal((await ack(keylessFor(12))).status, 401);
  });
});

describe("token algorithm", () => {
  it("refuses an algorithm no key can verify before looking the issuer up", async () => {
    const before_ = keylessLookups;
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: keylessFor(9), aud: AUD, lxm: LXM_INVITE_HANDLED, iat: now, exp: now + 60, jti: `alg-${Math.random()}` };
    const token = `${b64({ typ: "JWT", alg: "HS256" })}.${b64(payload)}.${b64("sig")}`;
    const res = await fetch(`${base}/invite/some-id`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 401);
    assert.equal(keylessLookups, before_);
  });
});

describe("state files at start", () => {
  it("does not start with a notify-secret that is not one, and leaves it as it was", async () => {
    let dir;
    await assert.rejects(
      startService({}, (d) => {
        dir = d;
        writeFileSync(join(d, "notify-secret"), "abc", { mode: 0o600 });
      }),
      /syncer exited with 1/,
    );
    assert.equal(readFileSync(join(dir, "notify-secret"), "utf8"), "abc");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not start with a notify-secret it cannot read", async () => {
    await assert.rejects(
      startService({}, (d) => mkdirSync(join(d, "notify-secret"))),
      /syncer exited with 1/,
    );
  });

  it("does not start with a push.json that does not parse, and leaves it as it was", async () => {
    let dir;
    await assert.rejects(
      startService({}, (d) => {
        dir = d;
        writeFileSync(join(d, "push.json"), '{"devices":', { mode: 0o600 });
      }),
      /syncer exited with 1/,
    );
    assert.equal(readFileSync(join(dir, "push.json"), "utf8"), '{"devices":');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("invites at start", () => {
  it("does not start with an invites.json that does not parse, and leaves it as it was", async () => {
    let dir;
    await assert.rejects(
      startService({}, (d) => {
        dir = d;
        writeFileSync(join(d, "invites.json"), "[{ truncated", { mode: 0o600 });
      }),
      /syncer exited with 1/,
    );
    assert.equal(readFileSync(join(dir, "invites.json"), "utf8"), "[{ truncated");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not start with an invites.json that is not a list", async () => {
    await assert.rejects(
      startService({}, (d) => writeFileSync(join(d, "invites.json"), "{}", { mode: 0o600 })),
      /syncer exited with 1/,
    );
  });

  it("does not start with an invites.json it cannot read", async () => {
    await assert.rejects(
      startService({}, (d) => mkdirSync(join(d, "invites.json"))),
      /syncer exited with 1/,
    );
  });
});

describe("deny list at start", () => {
  it("does not start with a deny.json that does not parse", async () => {
    await assert.rejects(
      startService({}, (dir) => writeFileSync(join(dir, "deny.json"), "{ not json")),
      /syncer exited with 1/,
    );
  });
});

describe("invites", () => {
  const invite = async (from, to, space) =>
    post("/invite", await mint(from, LXM_INVITE), { to, space });

  const detail = async () =>
    (await fetch(`${base}/health`, { headers: { authorization: `Bearer ${HEALTH_TOKEN}` } })).json();

  it("takes a newcomer to a full mailbox by shedding the heaviest sender's oldest", async () => {
    const [x, y, b] = [didFor(8), didFor(9), didFor(10)];
    assert.equal((await invite(x, b, spaceFor(x, "s1"))).status, 200);
    assert.equal((await invite(y, b, spaceFor(y, "s1"))).status, 200);
    // The sender who holds the slot replaces their own oldest.
    assert.equal((await invite(y, b, spaceFor(y, "s2"))).status, 200);
    assert.equal((await detail()).pendingInvites, 1);
  });

  it("stops holding invites past the global cap", async () => {
    const [x, c, d] = [didFor(8), didFor(11), didFor(12)];
    assert.equal((await invite(x, c, spaceFor(x, "s3"))).status, 200);
    assert.equal((await invite(x, d, spaceFor(x, "s4"))).status, 429);
  });

  it("writes invites.json off the request path", async () => {
    const file = join(dataDir, "invites.json");
    const held = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).length : 0);
    for (let i = 0; i < 50 && held() !== 2; i += 1) await new Promise((r) => setTimeout(r, 50));
    assert.equal(held(), 2);
  });
});

describe("health", () => {
  it("shows only that the service is up without the operator's token", async () => {
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: HEALTH_TOKEN }]) {
      const res = await fetch(`${base}/health`, { headers });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    }
  });

  it("shows counts with the token", async () => {
    const res = await fetch(`${base}/health`, { headers: { authorization: `Bearer ${HEALTH_TOKEN}` } });
    const health = await res.json();
    assert.equal(health.ok, true);
    for (const field of ["subscribers", "pendingInvites", "denied", "noticesIn"]) {
      assert.equal(typeof health[field], "number", field);
    }
  });

  it("never shows counts when no token is set", async () => {
    const svc = await startService();
    try {
      const res = await fetch(`${svc.base}/health`, { headers: { authorization: "Bearer " } });
      assert.deepEqual(await res.json(), { ok: true });
    } finally {
      svc.stop();
    }
  });
});

describe("invite limits", () => {
  let svc;
  before(async () => {
    svc = await startService({
      MAX_PENDING_PER_RECIPIENT: "6",
      MAX_PENDING_PER_PAIR: "2",
      MAX_HELD_PER_SENDER: "4",
    });
  });
  after(() => svc?.stop());

  const invite = async (from, to, space) =>
    fetch(`${svc.base}/invite`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(from, LXM_INVITE)}`, "content-type": "application/json" },
      body: JSON.stringify({ to, space }),
    });
  /** The held invites, once the file has `count` of them and has stopped changing. */
  const held = async (count) => {
    const file = join(svc.dataDir, "invites.json");
    let last = "";
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      const text = existsSync(file) ? readFileSync(file, "utf8") : "[]";
      if (text === last && JSON.parse(text).length === count) return JSON.parse(text);
      last = text;
    }
    throw new Error(`never settled at ${count} held invites`);
  };

  it("keeps one sender to a few invites per mailbox, replacing their oldest", async () => {
    const [x, to] = [didFor(1), didFor(2)];
    for (const key of ["a", "b", "c"]) assert.equal((await invite(x, to, spaceFor(x, key))).status, 200);
    const list = await held(2);
    assert.deepEqual(list.map((v) => v.space).sort(), [spaceFor(x, "b"), spaceFor(x, "c")]);
  });

  it("keeps a sender to a few invites across all mailboxes", async () => {
    const x = didFor(3);
    for (let n = 0; n < 5; n += 1) assert.equal((await invite(x, didFor(10 + n), spaceFor(x, `k${n}`))).status, 200);
    const mine = (await held(2 + 4)).filter((v) => v.from === x);
    assert.equal(mine.length, 4);
    assert.equal(mine.some((v) => v.space === spaceFor(x, "k0")), false);
  });

  it("lets a new sender in when senders fill a mailbox, shedding the heaviest's oldest", async () => {
    const [x, y, z, w, to] = [didFor(4), didFor(5), didFor(6), didFor(7), didFor(20)];
    for (const from of [x, y, z]) for (const key of ["a", "b"]) {
      assert.equal((await invite(from, to, spaceFor(from, key))).status, 200);
    }
    assert.equal((await held(6 + 6)).filter((v) => v.to === to).length, 6);
    assert.equal((await invite(w, to, spaceFor(w, "a"))).status, 200);
    const there = (await held(6 + 6)).filter((v) => v.to === to);
    assert.equal(there.length, 6);
    assert.equal(there.some((v) => v.from === w), true);
    assert.equal(there.filter((v) => v.from === x).length, 1);
  });
});

describe("invites file", () => {
  it("is written owner-only, and an existing open file is closed at start", async () => {
    const svc = await startService({}, (dir) => {
      writeFileSync(join(dir, "invites.json"), "[]", { mode: 0o644 });
    });
    try {
      const file = join(svc.dataDir, "invites.json");
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const [x, to] = [didFor(1), didFor(2)];
      const res = await fetch(`${svc.base}/invite`, {
        method: "POST",
        headers: { authorization: `Bearer ${await mint(x, LXM_INVITE)}`, "content-type": "application/json" },
        body: JSON.stringify({ to, space: spaceFor(x) }),
      });
      assert.equal(res.status, 200);
      for (let i = 0; i < 100 && JSON.parse(readFileSync(file, "utf8")).length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(JSON.parse(readFileSync(file, "utf8")).length, 1);
      assert.equal(statSync(file).mode & 0o777, 0o600);
    } finally {
      svc.stop();
    }
  });
});

describe("invites file from before the at:space/ form", () => {
  it("is carried over in the new form", async () => {
    const [x, to, y] = [didFor(1), didFor(2), didFor(3)];
    const oldSpace = spaceFor(y).replace(/^at:space\/([^/]+)\//, "at://$1/space/");
    const svc = await startService({}, (dir) => {
      const held = [{ id: "old-1", from: y, to, space: oldSpace, at: Date.now() }];
      writeFileSync(join(dir, "invites.json"), JSON.stringify(held), { mode: 0o600 });
    });
    try {
      const file = join(svc.dataDir, "invites.json");
      const res = await fetch(`${svc.base}/invite`, {
        method: "POST",
        headers: { authorization: `Bearer ${await mint(x, LXM_INVITE)}`, "content-type": "application/json" },
        body: JSON.stringify({ to, space: spaceFor(x) }),
      });
      assert.equal(res.status, 200);
      for (let i = 0; i < 100 && JSON.parse(readFileSync(file, "utf8")).length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const kept = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual(kept.map((v) => v.space).sort(), [spaceFor(x), spaceFor(y)].sort());
    } finally {
      svc.stop();
    }
  });

  it("turns away an invite naming its space in the old form", async () => {
    const svc = await startService({});
    try {
      const [x, to] = [didFor(4), didFor(5)];
      const res = await fetch(`${svc.base}/invite`, {
        method: "POST",
        headers: { authorization: `Bearer ${await mint(x, LXM_INVITE)}`, "content-type": "application/json" },
        body: JSON.stringify({ to, space: spaceFor(x).replace(/^at:space\/([^/]+)\//, "at://$1/space/") }),
      });
      assert.equal(res.status, 400);
    } finally {
      svc.stop();
    }
  });
});

describe("stream places while checking", () => {
  let svc;
  before(async () => {
    svc = await startService({
      MAX_OPENING_PER_DID: "2",
      MAX_OPENING_PER_IP: "3",
      STREAM_CHECK_TIMEOUT_MS: "1500",
    });
  });
  after(() => svc?.stop());

  /** A connection whose body never finishes, so it stays in the check phase. */
  const stall = async (n) => {
    const token = await mint(didFor(n), LXM_EVENTS);
    return new Promise((resolve) => {
      const req = httpRequest(`${svc.base}/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": "1000" },
      });
      const closed = new Promise((done) => req.once("close", done));
      const settle = (status) => resolve({ status, closed, req });
      req.on("response", (res) => {
        res.resume();
        settle(res.statusCode);
      });
      req.on("error", () => {});
      req.write('{"spaces":');
      setTimeout(() => settle("held"), 150);
    });
  };

  it("caps places held while checking per account and per address, and cuts a slow check", async () => {
    const a1 = await stall(20);
    const a2 = await stall(20);
    assert.deepEqual([a1.status, a2.status], ["held", "held"]);
    assert.equal((await stall(20)).status, 429);
    const b1 = await stall(21);
    assert.equal(b1.status, "held");
    assert.equal((await stall(22)).status, 429);
    // Checks that never finish are closed and their slots freed.
    const cut = await Promise.race([
      Promise.all([a1.closed, a2.closed, b1.closed]).then(() => true),
      new Promise((r) => setTimeout(() => r(false), 3000)),
    ]);
    assert.equal(cut, true);
    const after = await stall(20);
    assert.equal(after.status, "held");
    after.req.destroy();
  });
});

describe("web push", () => {
  let svc, sink, hits;
  before(async () => {
    hits = [];
    sink = createServer((req, res) => {
      hits.push({ url: req.headers["x-original-url"], authorization: req.headers.authorization });
      req.resume();
      res.writeHead(hits.length === 2 ? 410 : 201).end();
    });
    await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
    svc = await startService({ PUSH_TEST_SINK: `http://127.0.0.1:${sink.address().port}/`, HEALTH_TOKEN });
  });
  after(() => {
    svc?.stop();
    sink?.close();
  });

  const device = (n) => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    return {
      endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
      keys: {
        p256dh: ecdh.getPublicKey().toString("base64url"),
        auth: Buffer.alloc(16, n).toString("base64url"),
      },
    };
  };
  const stored = () => {
    const file = join(svc.dataDir, "push.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { devices: {} };
  };
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (check()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  /** Open a stream for `did` with this body; resolves with its hello and a way to close it. */
  const connect = async (did, body) => {
    const controller = new AbortController();
    const res = await fetch(`${svc.base}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(did, LXM_EVENTS)}`, "content-type": "application/json" },
      body: JSON.stringify({ spaces: [], ...body }),
      signal: controller.signal,
    });
    const { value } = await res.body.getReader().read();
    const hello = JSON.parse(new TextDecoder().decode(value).replace(/^data: /, ""));
    return { hello, close: () => controller.abort() };
  };
  const invite = async (from, to) =>
    fetch(`${svc.base}/invite`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(from, LXM_INVITE)}`, "content-type": "application/json" },
      body: JSON.stringify({ to, space: spaceFor(from) }),
    });
  const filter = { reach: "anyone", blocked: [], muted: [] };
  const health = async () =>
    (await fetch(`${svc.base}/health`, { headers: { authorization: `Bearer ${HEALTH_TOKEN}` } })).json();

  it("hands out its public key, kept in an owner-only file", async () => {
    const { hello, close } = await connect(didFor(1), {});
    close();
    assert.equal(Buffer.from(hello.vapidKey, "base64url").length, 65);
    assert.equal(statSync(join(svc.dataDir, "vapid.json")).mode & 0o777, 0o600);
  });

  it("refuses a subscription at an unknown host and stores a good one owner only", async () => {
    const bad = { endpoint: "https://evil.example/push", keys: device(1).keys };
    (await connect(didFor(2), { push: bad })).close();
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(stored().devices[didFor(2)], undefined);
    (await connect(didFor(2), { push: device(2) })).close();
    assert.ok(await until(() => stored().devices[didFor(2)]?.length === 1));
    assert.equal(statSync(join(svc.dataDir, "push.json")).mode & 0o777, 0o600);
  });

  it("pushes an invite to a recipient with no stream open, and not to one with a stream", async () => {
    const [from, to, watching] = [didFor(3), didFor(4), didFor(5)];
    (await connect(to, { push: device(4), pushFilter: filter })).close();
    const open = await connect(watching, { push: device(5), pushFilter: filter });
    assert.ok(await until(() => stored().devices[watching]));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await invite(from, to)).status, 200);
    assert.ok(await until(() => hits.length === 1));
    assert.equal(hits[0].url, device(4).endpoint);
    assert.match(hits[0].authorization, /^vapid t=\S+, k=\S+$/);
    assert.equal((await invite(from, watching)).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(hits.length, 1);
    open.close();
  });

  it("deletes a subscription the push service refuses with 410, and counts it", async () => {
    const [from, to] = [didFor(6), didFor(7)];
    (await connect(to, { push: device(7), pushFilter: filter })).close();
    assert.ok(await until(() => stored().devices[to]));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await invite(from, to)).status, 200);
    assert.ok(await until(() => hits.length === 2));
    assert.ok(await until(() => stored().devices[to] === undefined));
    const counts = await health();
    assert.equal(counts.pushesFailed, 1);
    assert.equal(counts.pushesSent, 1);
  });

  it("removes this device's subscription on push: null", async () => {
    const mine = didFor(8);
    (await connect(mine, { push: device(8) })).close();
    assert.ok(await until(() => stored().devices[mine]));
    (await connect(mine, { push: null, pushEndpoint: device(8).endpoint })).close();
    assert.ok(await until(() => stored().devices[mine] === undefined));
  });
});

describe("invite durability", () => {
  let svc;
  before(async () => {
    svc = await startService({ HEALTH_TOKEN, INVITE_RETRY_MS: "50" });
    // A directory in place of the file, so every write fails until it is
    // removed. Created after startup, since startup refuses an unreadable file.
    mkdirSync(join(svc.dataDir, "invites.json"));
  });
  after(() => svc?.stop());

  const file = () => join(svc.dataDir, "invites.json");
  const onDisk = () => JSON.parse(readFileSync(file(), "utf8"));
  const invite = async (from, to, space) =>
    fetch(`${svc.base}/invite`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(from, LXM_INVITE)}`, "content-type": "application/json" },
      body: JSON.stringify({ to, space }),
    });
  const health = async () =>
    (await fetch(`${svc.base}/health`, { headers: { authorization: `Bearer ${HEALTH_TOKEN}` } })).json();
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("condition never held");
  };
  const broken = () => {
    rmSync(file(), { recursive: true, force: true });
    mkdirSync(file());
  };

  it("answers 503 and reports a dirty store when the write fails", async () => {
    const [x, to] = [didFor(1), didFor(2)];
    const res = await invite(x, to, spaceFor(x, "a"));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, "StorageUnavailable");
    const h = await health();
    assert.equal(h.invitesDirty, true);
    assert.equal(typeof h.invitesLastPersistErrorAt, "number");
  });

  it("heals without a new invite, and a resend is then acknowledged from disk", async () => {
    rmSync(file(), { recursive: true, force: true });
    await until(async () => (await health()).invitesDirty === false);
    assert.equal(onDisk().length, 1);
    assert.equal((await health()).invitesLastPersistErrorAt, null);
    const [x, to] = [didFor(1), didFor(2)];
    assert.equal((await invite(x, to, spaceFor(x, "a"))).status, 200);
    assert.equal(onDisk().length, 1);
  });

  it("answers a resend of a held invite 503 while its store is failing", async () => {
    const [x, to] = [didFor(3), didFor(4)];
    broken();
    assert.equal((await invite(x, to, spaceFor(x, "b"))).status, 503);
    assert.equal((await invite(x, to, spaceFor(x, "b"))).status, 503);
    rmSync(file(), { recursive: true, force: true });
    await until(async () => (await health()).invitesDirty === false);
    assert.equal(onDisk().filter((v) => v.from === x).length, 1);
  });

  it("answers 200 only once the invite is in the file", async () => {
    const [x, to] = [didFor(5), didFor(6)];
    const res = await invite(x, to, spaceFor(x, "c"));
    assert.equal(res.status, 200);
    assert.equal(onDisk().some((v) => v.from === x && v.space === spaceFor(x, "c")), true);
  });

  it("persists each of many concurrent invites before answering it", async () => {
    const senders = Array.from({ length: 12 }, (_, i) => didFor(10 + i));
    const results = await Promise.all(
      senders.map(async (x, i) => {
        const res = await invite(x, didFor(25), spaceFor(x, `k${i}`));
        // When the response arrives, this invite is already on disk.
        const there = res.status === 200 && onDisk().some((v) => v.from === x);
        return [res.status, there];
      }),
    );
    assert.deepEqual(results, senders.map(() => [200, true]));
  });

  it("keeps writing after a retry timer finds nothing left to save", async () => {
    const [x, to] = [didFor(8), didFor(9)];
    broken();
    assert.equal((await invite(x, to, spaceFor(x, "e"))).status, 503);
    rmSync(file(), { recursive: true, force: true });
    // Recovers through the request, possibly with a retry timer still pending.
    assert.equal((await invite(x, to, spaceFor(x, "e"))).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    const [y] = [didFor(13)];
    assert.equal((await invite(y, to, spaceFor(y, "f"))).status, 200);
    assert.equal(onDisk().some((v) => v.from === y), true);
  });

  it("withdraws an invite from disk before answering a delete, and 503s when it cannot", async () => {
    const [x, to] = [didFor(6), didFor(7)];
    assert.equal((await invite(x, to, spaceFor(x, "d"))).status, 200);
    const id = onDisk().find((v) => v.from === x && v.to === to).id;
    const del = async () =>
      fetch(`${svc.base}/invite/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${await mint(to, LXM_INVITE_HANDLED)}` },
      });
    broken();
    assert.equal((await del()).status, 503);
    rmSync(file(), { recursive: true, force: true });
    await until(async () => (await health()).invitesDirty === false);
    assert.equal(onDisk().some((v) => v.id === id), false);
    assert.equal((await del()).status, 200);
  });
});

describe("invites that were not saved at first", () => {
  let svc, sink, hits;
  before(async () => {
    hits = [];
    sink = createServer((req, res) => {
      hits.push(req.headers["x-original-url"]);
      req.resume();
      res.writeHead(201).end();
    });
    await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
    svc = await startService({ PUSH_TEST_SINK: `http://127.0.0.1:${sink.address().port}/`, HEALTH_TOKEN, INVITE_RETRY_MS: "50" });
    mkdirSync(join(svc.dataDir, "invites.json"));
  });
  after(() => {
    svc?.stop();
    sink?.close();
  });

  const file = () => join(svc.dataDir, "invites.json");
  const broken = () => {
    rmSync(file(), { recursive: true, force: true });
    mkdirSync(file());
  };
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("condition never held");
  };
  const device = (n) => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    return {
      endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, n).toString("base64url") },
    };
  };
  /** A stream for `did`: collects frames until closed. */
  const stream = async (did, body = {}) => {
    const controller = new AbortController();
    const res = await fetch(`${svc.base}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(did, LXM_EVENTS)}`, "content-type": "application/json" },
      body: JSON.stringify({ spaces: [], ...body }),
      signal: controller.signal,
    });
    let text = "";
    (async () => {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          text += new TextDecoder().decode(value);
        }
      } catch {
        // closed
      }
    })();
    return { frames: () => text, close: () => controller.abort() };
  };
  const invite = async (from, to, key) =>
    fetch(`${svc.base}/invite`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint(from, LXM_INVITE)}`, "content-type": "application/json" },
      body: JSON.stringify({ to, space: spaceFor(from, key) }),
    });
  const clean = async () =>
    (await (await fetch(`${svc.base}/health`, { headers: { authorization: `Bearer ${HEALTH_TOKEN}` } })).json())
      .invitesDirty === false;
  const quiet = () => new Promise((r) => setTimeout(r, 300));
  const pushFilter = { reach: "anyone", blocked: [], muted: [] };

  it("is neither replayed nor pushed while unsaved, then pushed once when the sender's retry saves it", async () => {
    const [from, to] = [didFor(1), didFor(2)];
    (await stream(to, { push: device(2), pushFilter })).close();
    await quiet();
    assert.equal((await invite(from, to, "a")).status, 503);
    const open = await stream(to);
    await quiet();
    assert.equal(open.frames().includes('"kind":"invite"'), false);
    assert.equal(hits.length, 0);
    open.close();
    await quiet();
    // Storage recovers and the sender repeats the invite.
    rmSync(file(), { recursive: true, force: true });
    assert.equal((await invite(from, to, "a")).status, 200);
    await until(() => hits.length === 1);
    assert.equal((await invite(from, to, "a")).status, 200);
    await quiet();
    assert.equal(hits.length, 1);
  });

  it("is delivered live and pushed once when the background retry saves it", async () => {
    const [from, to] = [didFor(3), didFor(4)];
    (await stream(to, { push: device(4), pushFilter })).close();
    await quiet();
    broken();
    assert.equal((await invite(from, to, "b")).status, 503);
    rmSync(file(), { recursive: true, force: true });
    await until(clean);
    await until(() => hits.length === 2);
    await quiet();
    assert.equal(hits.length, 2);
  });

  it("is delivered to an open stream when it is saved", async () => {
    const [from, to] = [didFor(5), didFor(6)];
    broken();
    const open = await stream(to);
    assert.equal((await invite(from, to, "c")).status, 503);
    await quiet();
    assert.equal(open.frames().includes('"kind":"invite"'), false);
    rmSync(file(), { recursive: true, force: true });
    await until(clean);
    await until(() => open.frames().includes('"kind":"invite"'));
    open.close();
  });
});

describe("push eligibility after a removal", () => {
  const owner = didFor(20);
  const member = didFor(21);
  const bystander = didFor(22);
  const chat = (key) => `at:space/${owner}/computer.spaces.chat/${key}`;
  let svc;

  const device = (n) => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    return {
      endpoint: `https://fcm.googleapis.com/fcm/send/removal-${n}`,
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: Buffer.alloc(16, n).toString("base64url"),
    };
  };
  /** Proofs held in push.json, as { space: [dids] }. */
  const held = () => {
    const spaces = JSON.parse(readFileSync(join(svc.dataDir, "push.json"), "utf8")).spaces ?? {};
    return Object.fromEntries(Object.entries(spaces).map(([s, who]) => [s, Object.keys(who).sort()]));
  };
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (check()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  const post_ = (path, token, body) =>
    fetch(`${svc.base}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  /** The owner's revisions, strictly increasing; a body that names its own `rev` (even undefined) keeps it. */
  let lastRev = 0;
  const withRev = (body) => ("rev" in body ? body : { ...body, rev: (lastRev += 1) });
  const removed = async (iss, body, lxm = LXM_MEMBER_REMOVED) => post_("/space/member-removed", await mint(iss, lxm), withRev(body));

  before(async () => {
    svc = await startService({}, (dir) => {
      const at = Date.now();
      writeFileSync(
        join(dir, "push.json"),
        JSON.stringify({
          devices: { [member]: [device(1)], [bystander]: [device(2)] },
          filters: {},
          spaces: {
            [chat("a")]: { [member]: at, [bystander]: at },
            [chat("b")]: { [member]: at },
          },
        }),
        { mode: 0o600 },
      );
    });
  });
  after(() => svc?.stop());

  it("refuses anyone but the space's owner, and a token for another purpose", async () => {
    assert.equal((await removed(bystander, { space: chat("a"), member })).status, 403);
    assert.equal((await removed(owner, { space: chat("a"), member }, LXM_EVENTS)).status, 401);
    // Each route accepts only its own lxm.
    assert.equal((await removed(owner, { space: chat("a"), member }, LXM_INVITE)).status, 401);
    assert.equal((await removed(owner, { space: chat("a"), member }, LXM_MEMBERS)).status, 401);
    assert.equal((await post_("/space/member-removed", "not-a-token", { space: chat("a"), member })).status, 401);
    assert.equal((await removed(owner, { space: chat("a"), member: "nope" })).status, 400);
    assert.equal((await removed(owner, { space: "nope", member })).status, 400);
    assert.equal((await removed(owner, { space: chat("a"), member, rev: undefined })).status, 400);
    assert.equal((await removed(owner, { space: chat("a"), member, rev: "1" })).status, 400);
    assert.deepEqual(held()[chat("a")], [bystander, member].sort());
  });

  it("drops the member's proof for that space only, on the owner's say", async () => {
    assert.equal((await removed(owner, { space: chat("a"), member })).status, 200);
    assert.ok(await until(() => !held()[chat("a")]?.includes(member)));
    assert.deepEqual(held()[chat("a")], [bystander]);
    assert.deepEqual(held()[chat("b")], [member]);
  });

  it("keeps the proof when the space host reports a repo removed", async () => {
    const secret = Buffer.from(readFileSync(join(svc.dataDir, "notify-secret"), "utf8"), "hex");
    const res = await fetch(`${svc.base}/xrpc/com.atproto.space.notifySpaceUpdate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: chat("b"),
        token: notifyToken(secret, chat("b")),
        update: { $type: "com.atproto.space.defs#repoRemoved", repo: member, spaceRev: "3mabcdefghij3" },
      }),
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 800));
    assert.deepEqual(held()[chat("b")], [member]);
  });

  it("takes no removal for a space that is not a chat, and keeps none", async () => {
    const folder = `at:space/${owner}/computer.spaces.folder/f`;
    const res = await removed(owner, { space: folder, member });
    assert.equal(res.status, 400);
    const stored = JSON.parse(readFileSync(join(svc.dataDir, "push.json"), "utf8"));
    assert.equal(Object.keys(stored.removals ?? {}).some((k) => k.endsWith(`\n${folder}`)), false);
  });

  it("answers 200 for a member it never held", async () => {
    const res = await removed(owner, { space: chat("a"), member: didFor(23) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {});
  });

  const roster = async (iss, body, lxm = LXM_MEMBERS) => post_("/space/members", await mint(iss, lxm), withRev(body));
  /** Rosters held in push.json, as { space: [dids] }. */
  const rosters = () => JSON.parse(readFileSync(join(svc.dataDir, "push.json"), "utf8")).rosters ?? {};

  it("takes a roster only from the chat's owner, with an invite token and a valid list", async () => {
    assert.equal((await roster(bystander, { space: chat("b"), members: [bystander] })).status, 403);
    assert.equal((await roster(owner, { space: chat("b"), members: [bystander] }, LXM_EVENTS)).status, 401);
    assert.equal((await post_("/space/members", "not-a-token", { space: chat("b"), members: [] })).status, 401);
    assert.equal((await roster(owner, { space: chat("b"), members: ["nope"] })).status, 400);
    assert.equal((await roster(owner, { space: chat("b"), members: member })).status, 400);
    assert.equal((await roster(owner, { space: "nope", members: [] })).status, 400);
    const board = `at:space/${owner}/computer.spaces.list/x`;
    assert.equal((await roster(owner, { space: board, members: [] })).status, 400);
    const many = Array.from({ length: 1001 }, (_, i) => `did:plc:${String(i).padStart(24, "a")}`);
    assert.equal((await roster(owner, { space: chat("b"), members: many })).status, 400);
    assert.equal((await roster(owner, { space: chat("b"), members: [], rev: undefined })).status, 400);
    assert.equal((await roster(owner, { space: chat("b"), members: [], rev: 1.5 })).status, 400);
    assert.deepEqual(held()[chat("b")], [member]);
    assert.equal(rosters()[chat("b")], undefined);
  });

  it("drops the proofs of anyone the owner's roster leaves off, at once", async () => {
    assert.equal((await roster(owner, { space: chat("b"), members: [bystander, bystander] })).status, 200);
    assert.ok(await until(() => rosters()[chat("b")]?.length === 1));
    assert.deepEqual(rosters()[chat("b")], [bystander]);
    assert.equal(held()[chat("b")], undefined);
  });

  it("takes a removed member off the roster", async () => {
    assert.equal((await roster(owner, { space: chat("c"), members: [member, bystander] })).status, 200);
    assert.ok(await until(() => rosters()[chat("c")]?.length === 2));
    assert.equal((await removed(owner, { space: chat("c"), member })).status, 200);
    assert.ok(await until(() => rosters()[chat("c")]?.length === 1));
    assert.deepEqual(rosters()[chat("c")], [bystander]);
  });

  it("answers an older roster without taking it", async () => {
    const stale = lastRev;
    const res = await roster(owner, { space: chat("d"), members: [member, bystander] });
    assert.deepEqual(await res.json(), { applied: true });
    assert.ok(await until(() => rosters()[chat("d")]?.length === 2));
    const older = await roster(owner, { space: chat("d"), members: [bystander], rev: stale });
    assert.equal(older.status, 200);
    assert.deepEqual(await older.json(), { applied: false });
    await new Promise((r) => setTimeout(r, 800));
    assert.deepEqual(rosters()[chat("d")], [bystander, member].sort());
  });

  it("does not let a roster older than a removal put the member back", async () => {
    const before = lastRev + 1;
    lastRev += 1;
    assert.equal((await removed(owner, { space: chat("d"), member })).status, 200);
    assert.ok(await until(() => rosters()[chat("d")]?.length === 1));
    // Sent before the removal, but arriving after it.
    const late = await roster(owner, { space: chat("d"), members: [member, bystander], rev: before });
    assert.deepEqual(await late.json(), { applied: true });
    await new Promise((r) => setTimeout(r, 800));
    assert.deepEqual(rosters()[chat("d")], [bystander]);
    // Listed again after the removal, they are back.
    assert.equal((await roster(owner, { space: chat("d"), members: [member, bystander] })).status, 200);
    assert.ok(await until(() => rosters()[chat("d")]?.length === 2));
  });
});
