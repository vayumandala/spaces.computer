import assert from "node:assert/strict";
import {
  createDecipheriv, createECDH, createPublicKey, createVerify, hkdfSync,
} from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createPush, encryptPayload, isPushEndpoint, legacyPushState, loadVapid, parseSubscription, vapidAuthorization,
} from "./push.mjs";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const from = (s) => Buffer.from(s, "base64url");

/** The browser side of a subscription. */
function subscriber(endpoint = "https://fcm.googleapis.com/fcm/send/abc") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = Buffer.from(Array.from({ length: 16 }, (_, i) => i + 1));
  return { ecdh, auth, sub: { endpoint, keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } } };
}

/** Decrypts a push as the receiver (RFC 8291 section 3.4). */
function decrypt(ecdh, auth, body) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  const uaPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(asPublic);
  const ikm = Buffer.from(hkdfSync("sha256", secret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  assert.equal(plain[plain.length - 1], 2);
  return plain.subarray(0, plain.length - 1);
}

describe("payload encryption", () => {
  it("round-trips through a generated subscriber key", () => {
    const { ecdh, auth, sub } = subscriber();
    const body = encryptPayload({ p256dh: sub.keys.p256dh, auth: sub.keys.auth }, '{"kind":"invite"}');
    assert.equal(body.readUInt32BE(16), 4096);
    assert.equal(body[20], 65);
    assert.equal(decrypt(ecdh, auth, body).toString(), '{"kind":"invite"}');
  });

  it("matches the RFC 8291 example", () => {
    const ephemeral = createECDH("prime256v1");
    ephemeral.setPrivateKey(from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
    const body = encryptPayload(
      {
        p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      "When I grow up, I want to be a watermelon",
      { ephemeral, salt: from("DGv6ra1nlYgDCS1FRnbzlw") },
    );
    assert.equal(
      b64u(body),
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("refuses an oversized payload", () => {
    const { sub } = subscriber();
    assert.throws(() => encryptPayload({ p256dh: sub.keys.p256dh, auth: sub.keys.auth }, "x".repeat(5000)));
  });
});

describe("VAPID", () => {
  it("makes a key pair once, owner only, and keeps it", () => {
    const dir = mkdtempSync(join(tmpdir(), "vapid-"));
    try {
      const first = loadVapid(dir);
      assert.equal(statSync(join(dir, "vapid.json")).mode & 0o777, 0o600);
      assert.equal(from(first.publicKey).length, 65);
      assert.equal(loadVapid(dir).publicKey, first.publicKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("signs a verifiable ES256 token for the push service's origin", () => {
    const dir = mkdtempSync(join(tmpdir(), "vapid-"));
    try {
      const vapid = loadVapid(dir);
      const header = vapidAuthorization(vapid, "https://fcm.googleapis.com/fcm/send/abc", "https://syncer.example.test", 1_000_000_000_000);
      const [, t, k] = header.match(/^vapid t=(\S+), k=(\S+)$/);
      assert.equal(k, vapid.publicKey);
      const [h, c, sig] = t.split(".");
      assert.deepEqual(JSON.parse(from(h)), { typ: "JWT", alg: "ES256" });
      assert.deepEqual(JSON.parse(from(c)), {
        aud: "https://fcm.googleapis.com",
        exp: 1_000_000_000 + 12 * 3600,
        sub: "https://syncer.example.test",
      });
      const pub = from(k);
      const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: "jwk" });
      assert.equal(from(sig).length, 64);
      assert.ok(createVerify("sha256").update(`${h}.${c}`).verify({ key, dsaEncoding: "ieee-p1363" }, from(sig)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("VAPID file errors", () => {
  it("does not replace a key file it cannot use", () => {
    const dir = mkdtempSync(join(tmpdir(), "vapid-"));
    try {
      writeFileSync(join(dir, "vapid.json"), "garbage", { mode: 0o600 });
      assert.throws(() => loadVapid(dir));
      assert.equal(readFileSync(join(dir, "vapid.json"), "utf8"), "garbage");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("subscription validation", () => {
  it("accepts the known push services", () => {
    for (const host of [
      "fcm.googleapis.com",
      "updates.push.services.mozilla.com",
      "web.push.apple.com",
      "api.push.apple.com",
      "wns2-par02p.notify.windows.com",
    ]) {
      assert.ok(isPushEndpoint(`https://${host}/x?y=1`), host);
    }
  });

  it("rejects other hosts, schemes, ports and credentials", () => {
    for (const endpoint of [
      "http://fcm.googleapis.com/x",
      "https://evil.example/x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://evilpush.apple.com.example/x",
      "https://push.apple.com.evil.test/x",
      "https://notify.windows.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "https://fcm.googleapis.com/" + "a".repeat(2100),
      "not a url",
      42,
    ]) {
      assert.equal(isPushEndpoint(endpoint), false, String(endpoint));
    }
  });

  it("checks key encodings and lengths", () => {
    const { sub } = subscriber();
    assert.ok(parseSubscription(sub));
    assert.equal(parseSubscription({ ...sub, keys: { ...sub.keys, auth: b64u(Buffer.alloc(15)) } }), null);
    assert.equal(parseSubscription({ ...sub, keys: { ...sub.keys, p256dh: b64u(Buffer.alloc(64)) } }), null);
    assert.equal(parseSubscription({ ...sub, keys: { ...sub.keys, p256dh: b64u(Buffer.alloc(65, 4)) } }), null);
    assert.equal(parseSubscription({ ...sub, keys: { ...sub.keys, auth: `${sub.keys.auth}=` } }), null);
    assert.equal(parseSubscription({ ...sub, keys: { ...sub.keys, auth: "+/+/+/+/+/+/+/+/+/+/+/" } }), null);
    assert.equal(parseSubscription({ endpoint: sub.endpoint }), null);
    assert.equal(parseSubscription(null), null);
  });
});

const ME = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const WRITER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const CHAT = `at:space/${WRITER}/computer.spaces.chat/room`;
const OTHER = `at:space/${WRITER}/at.atproto.test.board/one`;
const THIRD = "did:plc:cccccccccccccccccccccccc";
/** Owner revisions. Increasing across the whole run, so a new instance accepts them too. */
let lastRev = 0;
const nextRev = () => (lastRev += 1);

/** `roster` is the member list from CHAT's owner (WRITER), or null if none has been sent. */
function harness({ online = () => false, denied = () => false, status = 201, roster = [ME, THIRD] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  const clock = { t: 1_800_000_000_000 };
  const calls = [];
  const state = { status };
  const push = createPush({
    dir,
    subject: "https://syncer.example.test",
    online,
    denied,
    now: () => clock.t,
    send: async (url, init) => {
      calls.push({ url, init });
      return { status: state.status, body: null };
    },
  });
  if (roster) push.setRoster(CHAT, roster, nextRev());
  const settle = async () => {
    for (let i = 0; i < 20 && !push.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 5));
  };
  return { push, dir, clock, calls, state, settle, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("push state and triggers", () => {
  it("stores subscriptions and proofs owner only", () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.recordProofs(ME, [CHAT]);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.flush();
      const file = join(h.dir, "push.json");
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const kept = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(kept.devices[ME].length, 1);
      assert.ok(kept.spaces[CHAT][ME]);
      // Reload in a new instance.
      const again = createPush({ dir: h.dir, subject: "https://x.test", online: () => false, denied: () => false });
      assert.equal(again.counts().pushDevices, 1);
    } finally {
      h.done();
    }
  });

  it("says a removal is saved only once it is on disk", async () => {
    const h = harness();
    try {
      await h.push.saved();
      h.push.forgetMember(ME, CHAT, nextRev());
      // Make the write fail by putting a directory where the temp file goes.
      const tmp = join(h.dir, "push.json.tmp");
      mkdirSync(tmp);
      writeFileSync(join(tmp, "x"), "");
      const errors = [];
      const log = console.error;
      console.error = (...a) => errors.push(a);
      try {
        await assert.rejects(h.push.saved());
      } finally {
        console.error = log;
      }
      assert.equal(errors.length, 1);
      rmSync(tmp, { recursive: true });
      await h.push.saved();
      const kept = JSON.parse(readFileSync(join(h.dir, "push.json"), "utf8"));
      assert.deepEqual(kept.rosters[CHAT], [THIRD]);
      assert.ok(kept.removals[`${ME}\n${CHAT}`]);
    } finally {
      h.done();
    }
  });

  it("carries a push file from before the at:space/ form over, and writes it back in that form", async () => {
    const h = harness({ roster: null });
    try {
      const old = (s) => s.replace(/^at:space\/([^/]+)\//, "at://$1/space/");
      const file = join(h.dir, "push.json");
      const at = h.clock.t;
      writeFileSync(file, JSON.stringify({
        devices: {},
        filters: {},
        spaces: { [old(CHAT)]: { [ME]: at } },
        removals: { [`${ME}\n${old(CHAT)}`]: { at, rev: 7 } },
        rosters: { [old(CHAT)]: [ME, THIRD] },
        rosterRevs: { [old(CHAT)]: 7 },
      }), { mode: 0o600 });
      const again = createPush({ dir: h.dir, subject: "https://x.test", online: () => false, denied: () => false, now: () => h.clock.t });
      // The roster and the removal are found under the new URI form.
      assert.equal(again.setRoster(CHAT, [ME, THIRD], 6), false);
      again.forgetMember(THIRD, CHAT, 9);
      await again.saved();
      const kept = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual(Object.keys(kept.rosters), [CHAT]);
      assert.deepEqual(Object.keys(kept.rosterRevs), [CHAT]);
      assert.deepEqual(Object.keys(kept.spaces), [CHAT]);
      assert.deepEqual(Object.keys(kept.removals).sort(), [`${ME}\n${CHAT}`, `${THIRD}\n${CHAT}`].sort());
      assert.ok(!readFileSync(file, "utf8").includes("/space/"));
    } finally {
      h.done();
    }
  });

  it("moves muted chats in a stored filter to the new form, and runs again safely", () => {
    const state = { filters: { [ME]: { reach: "anyone", blocked: [], muted: [CHAT.replace(/^at:space\/([^/]+)\//, "at://$1/space/"), CHAT] } } };
    const once = legacyPushState(state);
    assert.deepEqual(once.filters[ME].muted, [CHAT, CHAT]);
    assert.deepEqual(legacyPushState(once), once);
  });

  it("keeps removals for chats only, and drops another kind left by an older version", async () => {
    const h = harness();
    try {
      const folder = CHAT.replace("computer.spaces.chat", "computer.spaces.folder");
      assert.equal(h.push.forgetMember(ME, folder, nextRev()), false);
      h.push.forgetMember(ME, CHAT, nextRev());
      await h.push.saved();
      const file = join(h.dir, "push.json");
      const kept = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual(Object.keys(kept.removals), [`${ME}\n${CHAT}`]);
      kept.removals[`${ME}\n${folder}`] = { ...kept.removals[`${ME}\n${CHAT}`] };
      writeFileSync(file, JSON.stringify(kept), { mode: 0o600 });
      const again = createPush({ dir: h.dir, subject: "https://x.test", online: () => false, denied: () => false, now: () => h.clock.t });
      again.forgetMember(THIRD, CHAT, nextRev());
      await again.saved();
      assert.deepEqual(
        Object.keys(JSON.parse(readFileSync(file, "utf8")).removals).sort(),
        [`${ME}\n${CHAT}`, `${THIRD}\n${CHAT}`].sort(),
      );
    } finally {
      h.done();
    }
  });

  it("tightens a push file left open", () => {
    const h = harness();
    try {
      writeFileSync(join(h.dir, "push.json"), "{}", { mode: 0o644 });
      createPush({ dir: h.dir, subject: "https://x.test", online: () => false, denied: () => false });
      assert.equal(statSync(join(h.dir, "push.json")).mode & 0o777, 0o600);
    } finally {
      h.done();
    }
  });

  it("sends an invite push only as the recipient's own preferences allow", async () => {
    for (const [filter, pushed] of [
      [undefined, false],
      [{ reach: "nobody", blocked: [], muted: [] }, false],
      [{ reach: "contacts", blocked: [], muted: [] }, false],
      [{ reach: "anyone", blocked: [WRITER], muted: [] }, false],
      [{ reach: "open", blocked: [], muted: [] }, true],
      [{ reach: "anyone", blocked: [], muted: [] }, true],
    ]) {
      const h = harness();
      try {
        h.push.addDevice(ME, subscriber().sub);
        if (filter) h.push.setFilter(ME, filter);
        h.push.notifyInvite(ME, WRITER);
        await h.settle();
        assert.equal(h.calls.length, pushed ? 1 : 0, JSON.stringify(filter));
      } finally {
        h.done();
      }
    }
  });

  it("skips chat pushes for muted chats, and fails closed past the list cap", async () => {
    const run = async (filter) => {
      const h = harness();
      try {
        h.push.addDevice(ME, subscriber().sub);
        h.push.recordProofs(ME, [CHAT]);
        h.push.setFilter(ME, filter);
        h.push.notifyChat(CHAT, WRITER);
        await h.settle();
        return h.calls.length;
      } finally {
        h.done();
      }
    };
    assert.equal(await run({ reach: "anyone", blocked: [], muted: [CHAT] }), 0);
    assert.equal(await run({ reach: "anyone", blocked: [], muted: [OTHER] }), 1);
    const many = (n) => Array.from({ length: n }, (_, i) => `at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/x.y.z/${i}`);
    assert.equal(await run({ reach: "anyone", blocked: [], muted: many(1000) }), 1);
    assert.equal(await run({ reach: "anyone", blocked: [], muted: many(1001) }), 0);
    assert.equal(await run({ reach: "anyone", blocked: [], muted: [], overflow: true }), 0);
    assert.equal(await run(undefined), 0);
  });

  it("keeps the newest filter, from whichever desktop sends it", () => {
    const h = harness();
    try {
      assert.equal(h.push.filterRev(ME), null);
      h.push.addDevice(ME, subscriber().sub);
      assert.equal(h.push.filterRev(ME), "");
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [], rev: "2026-11-18T12:00:00.000Z" });
      // A desktop with stale preferences or a slow clock: merged strictly.
      h.push.setFilter(ME, { reach: "contacts", blocked: [WRITER], muted: [], rev: "2026-11-18T11:00:00.000Z" });
      assert.equal(h.push.filterRev(ME), "2026-11-18T12:00:00.000Z");
      h.push.flush();
      assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "push.json"), "utf8")).filters[ME], {
        reach: "contacts",
        blocked: [WRITER],
        muted: [],
        rev: "2026-11-18T12:00:00.000Z",
      });
      h.push.setFilter(ME, { reach: "nobody", blocked: [], muted: [], rev: "2026-11-18T13:00:00Z" });
      assert.equal(h.push.filterRev(ME), "2026-11-18T13:00:00.000Z");
      // Ordered by time, regardless of how the revision was formatted.
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [], rev: "2026-11-18T12:59:59.999Z" });
      assert.equal(h.push.filterRev(ME), "2026-11-18T13:00:00.000Z");
      h.push.flush();
      const again = createPush({ dir: h.dir, subject: "https://x.test", online: () => false, denied: () => false });
      assert.equal(again.filterRev(ME), "2026-11-18T13:00:00.000Z");
    } finally {
      h.done();
    }
  });

  it("keeps an overflowed filter closed across a restart", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.recordProofs(ME, [CHAT]);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [], overflow: true });
      h.push.flush();
      const sent = [];
      const again = createPush({
        dir: h.dir,
        subject: "https://x.test",
        online: () => false,
        denied: () => false,
        now: () => h.clock.t,
        send: async (url) => {
          sent.push(url);
          return { status: 201, body: null };
        },
      });
      again.notifyChat(CHAT, WRITER);
      again.notifyInvite(ME, WRITER);
      for (let i = 0; i < 20 && !again.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(sent.length, 0);
      // The same reload with an open filter does push, so the check above comes from the filter.
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.flush();
      const open = createPush({
        dir: h.dir,
        subject: "https://x.test",
        online: () => false,
        denied: () => false,
        now: () => h.clock.t,
        send: async (url) => {
          sent.push(url);
          return { status: 201, body: null };
        },
      });
      open.notifyChat(CHAT, WRITER);
      for (let i = 0; i < 20 && !open.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(sent.length, 1);
    } finally {
      h.done();
    }
  });

  it("fails closed for invites when the block list is past the cap, and keeps a full one", async () => {
    const dids = (n) => Array.from({ length: n }, (_, i) => `did:plc:${String(i).padStart(24, "a")}`);
    for (const [blocked, pushed] of [[dids(1000), 1], [dids(1001), 0]]) {
      const h = harness();
      try {
        h.push.addDevice(ME, subscriber().sub);
        h.push.setFilter(ME, { reach: "anyone", blocked, muted: [] });
        h.push.notifyInvite(ME, WRITER);
        await h.settle();
        assert.equal(h.calls.length, pushed);
      } finally {
        h.done();
      }
    }
  });

  it("re-applies the recipient's preferences to an invite still queued", async () => {
    const h = harness();
    try {
      let release;
      const gate = new Promise((r) => (release = r));
      // With eight sends in flight, the next job waits.
      const slow = createPush({
        dir: h.dir,
        subject: "https://x.test",
        online: () => false,
        denied: () => false,
        now: () => h.clock.t,
        send: async (url) => {
          h.calls.push({ url });
          await gate;
          return { status: 201, body: null };
        },
      });
      for (let i = 0; i < 8; i += 1) {
        const did = `did:plc:${String(i).padStart(24, "c")}`;
        slow.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/f${i}`).sub);
        slow.setFilter(did, { reach: "anyone", blocked: [], muted: [] });
        slow.notifyInvite(did, WRITER);
      }
      const late = subscriber("https://fcm.googleapis.com/fcm/send/late");
      slow.addDevice(ME, late.sub);
      slow.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      slow.notifyInvite(ME, WRITER);
      // The recipient blocks the sender while the job is queued.
      slow.setFilter(ME, { reach: "anyone", blocked: [WRITER], muted: [] });
      release();
      for (let i = 0; i < 20 && !slow.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(h.calls.length, 8);
      assert.equal(h.calls.some((c) => c.url === late.sub.endpoint), false);
    } finally {
      h.done();
    }
  });

  it("charges the minute's budget per device", async () => {
    const prev = process.env.MAX_PUSHES_PER_MIN;
    process.env.MAX_PUSHES_PER_MIN = "2";
    try {
      const mod = await import(`./push.mjs?budget=${Date.now()}`);
      const dir = mkdtempSync(join(tmpdir(), "push-"));
      const calls = [];
      const push = mod.createPush({
        dir, subject: "https://x.test", online: () => false, denied: () => false,
        send: async (url) => (calls.push(url), { status: 201, body: null }),
      });
      for (let i = 0; i < 3; i += 1) push.addDevice(ME, subscriber(`https://fcm.googleapis.com/fcm/send/b${i}`).sub);
      push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      push.notifyInvite(ME, WRITER);
      for (let i = 0; i < 20 && !push.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(calls.length, 2);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      if (prev === undefined) delete process.env.MAX_PUSHES_PER_MIN;
      else process.env.MAX_PUSHES_PER_MIN = prev;
    }
  });

  it("keeps five devices per account, the newest replacing the oldest", () => {
    const h = harness();
    try {
      for (let i = 0; i < 7; i += 1) h.push.addDevice(ME, subscriber(`https://fcm.googleapis.com/fcm/send/${i}`).sub);
      assert.equal(h.push.counts().pushDevices, 5);
    } finally {
      h.done();
    }
  });

  it("moves a device to the account that last subscribed it, and removes it by endpoint", () => {
    const h = harness();
    try {
      const { sub } = subscriber();
      h.push.addDevice(ME, sub);
      h.push.addDevice(WRITER, sub);
      assert.equal(h.push.counts().pushDevices, 1);
      assert.equal(h.push.removeDevice(ME, sub.endpoint), false);
      assert.equal(h.push.removeDevice(WRITER, sub.endpoint), true);
      assert.equal(h.push.counts().pushDevices, 0);
    } finally {
      h.done();
    }
  });

  it("pushes an invite to the recipient's devices, with only its kind", async () => {
    const h = harness();
    try {
      const { ecdh, auth, sub } = subscriber();
      h.push.addDevice(ME, sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.notifyInvite(ME, WRITER);
      await h.settle();
      assert.equal(h.calls.length, 1);
      assert.equal(h.calls[0].url, sub.endpoint);
      assert.equal(h.calls[0].init.redirect, "error");
      assert.match(h.calls[0].init.headers.authorization, /^vapid t=/);
      assert.equal(decrypt(ecdh, auth, h.calls[0].init.body).toString(), '{"kind":"invite"}');
      assert.equal(h.push.counts().pushesSent, 1);
    } finally {
      h.done();
    }
  });

  it("pushes a chat to a proven non-writer with no open stream", async () => {
    const h = harness();
    try {
      const writerDevice = subscriber("https://fcm.googleapis.com/fcm/send/w");
      const { ecdh, auth, sub } = subscriber();
      h.push.addDevice(ME, sub);
      h.push.addDevice(WRITER, writerDevice.sub);
      h.push.recordProofs(ME, [CHAT, OTHER]);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.recordProofs(WRITER, [CHAT]);
      h.push.setFilter(WRITER, { reach: "anyone", blocked: [], muted: [] });
      h.push.notifyChat(CHAT, WRITER);
      await h.settle();
      assert.equal(h.calls.length, 1);
      assert.equal(h.calls[0].url, sub.endpoint);
      assert.deepEqual(JSON.parse(decrypt(ecdh, auth, h.calls[0].init.body)), { kind: "chat", space: CHAT });
      // Ignored for a space that is not a chat.
      h.push.notifyChat(OTHER, WRITER);
      await h.settle();
      assert.equal(h.calls.length, 1);
    } finally {
      h.done();
    }
  });

  it("does not push to an account with a stream open, or a denied one", async () => {
    const open = new Set([ME]);
    const h = harness({ online: (did) => open.has(did), denied: (did) => did === WRITER });
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.recordProofs(ME, [CHAT]);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.notifyChat(CHAT, null);
      h.push.notifyInvite(ME, WRITER);
      await h.settle();
      assert.equal(h.calls.length, 0);
      open.clear();
      h.push.addDevice(WRITER, subscriber("https://fcm.googleapis.com/fcm/send/d").sub);
      h.push.setFilter(WRITER, { reach: "anyone", blocked: [], muted: [] });
      h.push.notifyInvite(WRITER, ME);
      await h.settle();
      assert.equal(h.calls.length, 0);
    } finally {
      h.done();
    }
  });

  it("records proofs only for accounts that have a device", () => {
    const h = harness();
    try {
      h.push.recordProofs(ME, [CHAT]);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.flush();
      h.push.addDevice(ME, subscriber().sub);
      h.push.notifyChat(CHAT, null);
      assert.ok(h.push.idle());
    } finally {
      h.done();
    }
  });

  it("allows one push per account and space a minute", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.recordProofs(ME, [CHAT]);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.notifyChat(CHAT, null);
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 1);
      h.clock.t += 61_000;
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 2);
    } finally {
      h.done();
    }
  });

  it("pushes on day 6 of a proof and not on day 8", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.recordProofs(ME, [CHAT]);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.clock.t += 6 * 24 * 3600_000;
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 1);
      h.clock.t += 2 * 24 * 3600_000;
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 1);
    } finally {
      h.done();
    }
  });

  it("dates a proof from its credential's issue, not from when it was shown", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      // A credential issued 50 minutes before it reached the syncer.
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, h.clock.t - 50 * 60_000]]));
      h.clock.t += 7 * 24 * 3600_000 - 40 * 60_000;
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 0);
    } finally {
      h.done();
    }
  });

  it("stops pushing a chat once its member is forgotten, and keeps the others", async () => {
    const h = harness();
    try {
      const other = "did:plc:cccccccccccccccccccccccc";
      for (const did of [ME, other]) {
        h.push.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/${did.slice(-4)}`).sub);
        h.push.recordProofs(did, [CHAT]);
        h.push.setFilter(did, { reach: "anyone", blocked: [], muted: [] });
      }
      h.push.forgetMember(ME, CHAT, nextRev());
      // Forgetting someone not stored is not an error.
      h.push.forgetMember("did:plc:dddddddddddddddddddddddd", CHAT, nextRev());
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(h.calls.map((c) => c.url), ["https://fcm.googleapis.com/fcm/send/cccc"]);
    } finally {
      h.done();
    }
  });

  it("refuses a proof from a credential issued before the removal, and takes one issued after", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      const issuedBefore = h.clock.t - 30 * 60_000;
      const removedAt = h.clock.t;
      h.push.forgetMember(ME, CHAT, nextRev());
      // Much later, the removed member reconnects with its old credential.
      h.clock.t += 20 * 60_000;
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, issuedBefore]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 0);
      // A credential issued at the moment of removal is still rejected.
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, removedAt]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 0);
      // Re-added: the owner lists them and the host issues a new credential.
      h.push.setRoster(CHAT, [ME, THIRD], nextRev());
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, h.clock.t]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 1);
    } finally {
      h.done();
    }
  });

  it("turns away a credential issued within the clock-skew margin after the removal", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      const removedAt = h.clock.t;
      h.push.forgetMember(ME, CHAT, nextRev());
      // Re-added right away. The removal marker, not the roster, rejects the old credential.
      h.push.setRoster(CHAT, [ME, THIRD], nextRev());
      h.clock.t += 120_000;
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, removedAt + 59_999]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 0);
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, removedAt + 60_000]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 1);
    } finally {
      h.done();
    }
  });

  it("a removal survives a restart, until a credential can no longer predate it", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      const issuedBefore = h.clock.t - 1000;
      h.push.forgetMember(ME, CHAT, nextRev());
      h.push.flush();
      const reopen = () => {
        const calls = [];
        const push = createPush({
          dir: h.dir,
          subject: "https://syncer.example.test",
          online: () => false,
          denied: () => false,
          now: () => h.clock.t,
          send: async (url) => (calls.push(url), { status: 201, body: null }),
        });
        return { push, calls };
      };
      h.clock.t += 60_000;
      const again = reopen();
      again.push.setRoster(CHAT, [ME], nextRev());
      again.push.recordProofs(ME, [CHAT], new Map([[CHAT, issuedBefore]]));
      again.push.notifyChat(CHAT, null);
      for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(again.calls.length, 0);
      // An expired marker is dropped on load.
      h.clock.t += 71 * 60_000;
      const later = reopen();
      later.push.setRoster(CHAT, [ME], nextRev());
      later.push.recordProofs(ME, [CHAT], new Map([[CHAT, issuedBefore]]));
      later.push.notifyChat(CHAT, null);
      for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(later.calls.length, 1);
    } finally {
      h.done();
    }
  });

  it("remembers a removal for longer than a credential lives", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      const issuedBefore = h.clock.t - 1000;
      h.push.forgetMember(ME, CHAT, nextRev());
      h.clock.t += 61 * 60_000;
      h.push.sweep();
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, issuedBefore]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 0);
    } finally {
      h.done();
    }
  });

  it("a repeat removal refreshes the marker, so an older credential is still turned away", async () => {
    const h = harness();
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.forgetMember(ME, CHAT, nextRev());
      h.clock.t += 5_000;
      const issued = h.clock.t;
      h.clock.t += 1_000;
      h.push.forgetMember(ME, CHAT, nextRev());
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, issued]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.equal(h.calls.length, 0);
    } finally {
      h.done();
    }
  });

  it("drops the pushes still queued for a forgotten member", async () => {
    const hold = { release: null };
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    const calls = [];
    const push = createPush({
      dir,
      subject: "https://syncer.example.test",
      online: () => false,
      denied: () => false,
      // Every send waits, so the queue behind the first eight stays queued.
      send: (url) => {
        calls.push(url);
        return new Promise((resolve) => {
          const prior = hold.release;
          hold.release = () => {
            prior?.();
            resolve({ status: 201, body: null });
          };
        });
      },
    });
    try {
      const dids = Array.from({ length: 10 }, (_, i) => `did:plc:${String(i).repeat(24)}`);
      push.setRoster(CHAT, dids, nextRev());
      for (const did of dids) {
        push.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/${did.slice(-3)}`).sub);
        push.recordProofs(did, [CHAT]);
        push.setFilter(did, { reach: "anyone", blocked: [], muted: [] });
      }
      push.notifyChat(CHAT, null);
      assert.equal(calls.length, 8);
      push.forgetMember(dids[9], CHAT, nextRev());
      hold.release();
      for (let i = 0; i < 20 && !push.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(calls.length, 9);
      assert.ok(!calls.includes("https://fcm.googleapis.com/fcm/send/999"));
    } finally {
      push.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes a subscription the push service says is gone", async () => {
    for (const status of [404, 410]) {
      const h = harness({ status });
      try {
        h.push.addDevice(ME, subscriber().sub);
        h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
        h.push.notifyInvite(ME, WRITER);
        await h.settle();
        assert.equal(h.push.counts().pushDevices, 0);
        assert.equal(h.push.counts().pushesFailed, 1);
      } finally {
        h.done();
      }
    }
  });

  it("keeps a subscription after a server error", async () => {
    const h = harness({ status: 503 });
    try {
      h.push.addDevice(ME, subscriber().sub);
      h.push.setFilter(ME, { reach: "anyone", blocked: [], muted: [] });
      h.push.notifyInvite(ME, WRITER);
      await h.settle();
      assert.equal(h.push.counts().pushDevices, 1);
      assert.equal(h.push.counts().pushesFailed, 1);
    } finally {
      h.done();
    }
  });
});

describe("push roster", () => {
  const ALT = "did:plc:dddddddddddddddddddddddd";
  const filter = { reach: "anyone", blocked: [], muted: [] };
  /** Gives each account a device, a proof for CHAT and an open filter. */
  const proving = (h, ...dids) => {
    for (const did of dids) {
      h.push.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/${did.slice(-4)}`).sub);
      h.push.recordProofs(did, [CHAT]);
      h.push.setFilter(did, filter);
    }
  };
  const pushedTo = (h) => h.calls.map((c) => c.url.slice(-4)).sort();
  const held = (h) => {
    h.push.flush();
    return JSON.parse(readFileSync(join(h.dir, "push.json"), "utf8"));
  };

  it("does not push a second account presenting a member's credential", async () => {
    const h = harness({ roster: [ME] });
    try {
      proving(h, ME, ALT);
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(pushedTo(h), [ME.slice(-4)]);
      // The proof is not stored. It is held in memory until a roster lists the account.
      assert.deepEqual(Object.keys(held(h).spaces[CHAT]), [ME]);
    } finally {
      h.done();
    }
  });

  it("stops pushing someone left off a new roster at once, and drops what was queued", async () => {
    const h = harness({ status: 201 });
    try {
      proving(h, ME, THIRD);
      h.push.setRoster(CHAT, [THIRD], nextRev());
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(pushedTo(h), [THIRD.slice(-4)]);
      assert.deepEqual(Object.keys(held(h).spaces[CHAT]), [THIRD]);
      // Back on the roster, they must prove access again before a push.
      h.clock.t += 61_000;
      h.push.setRoster(CHAT, [ME, THIRD], nextRev());
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(pushedTo(h), [THIRD.slice(-4), THIRD.slice(-4)]);
    } finally {
      h.done();
    }
  });

  it("drops a push still queued for someone the roster leaves off", async () => {
    const hold = { release: null };
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    const calls = [];
    const push = createPush({
      dir,
      subject: "https://syncer.example.test",
      online: () => false,
      denied: () => false,
      // Every send waits, so the queue behind the first eight stays queued.
      send: (url) => {
        calls.push(url);
        return new Promise((resolve) => {
          const prior = hold.release;
          hold.release = () => {
            prior?.();
            resolve({ status: 201, body: null });
          };
        });
      },
    });
    try {
      const dids = Array.from({ length: 10 }, (_, i) => `did:plc:${String(i).repeat(24)}`);
      push.setRoster(CHAT, dids, nextRev());
      for (const did of dids) {
        push.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/${did.slice(-3)}`).sub);
        push.recordProofs(did, [CHAT]);
        push.setFilter(did, filter);
      }
      push.notifyChat(CHAT, null);
      assert.equal(calls.length, 8);
      push.setRoster(CHAT, dids.slice(0, 9), nextRev());
      hold.release();
      for (let i = 0; i < 20 && !push.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(calls.length, 9);
      assert.ok(!calls.includes("https://fcm.googleapis.com/fcm/send/999"));
    } finally {
      push.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("always pushes the chat's owner, roster or not", async () => {
    const h = harness({ roster: [] });
    try {
      proving(h, WRITER, ME);
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(pushedTo(h), [WRITER.slice(-4)]);
    } finally {
      h.done();
    }
  });

  it("pushes only the owner until a roster comes, then those on it", async () => {
    const h = harness({ roster: null });
    try {
      proving(h, WRITER, ME, ALT);
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(pushedTo(h), [WRITER.slice(-4)]);
      h.clock.t += 61_000;
      // Proofs made before the roster arrives are kept and then checked against it.
      h.push.setRoster(CHAT, [ME], nextRev());
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(pushedTo(h), [ME.slice(-4), WRITER.slice(-4), WRITER.slice(-4)].sort());
    } finally {
      h.done();
    }
  });

  it("keeps rosters across a restart", async () => {
    const h = harness({ roster: [ME] });
    try {
      proving(h, ME);
      h.push.flush();
      assert.deepEqual(held(h).rosters, { [CHAT]: [ME] });
      const again = createPush({
        dir: h.dir,
        subject: "https://x.test",
        online: () => false,
        denied: () => false,
        now: () => h.clock.t,
        send: async (url, init) => {
          h.calls.push({ url, init });
          return { status: 201, body: null };
        },
      });
      again.addDevice(ALT, subscriber("https://fcm.googleapis.com/fcm/send/dddd").sub);
      again.recordProofs(ALT, [CHAT]);
      again.setFilter(ALT, filter);
      again.notifyChat(CHAT, null);
      for (let i = 0; i < 20 && !again.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual(pushedTo(h), [ME.slice(-4)]);
    } finally {
      h.done();
    }
  });

  it("takes a removed member off the roster, so a later credential proves nothing", async () => {
    const h = harness({ roster: [ME, THIRD] });
    try {
      proving(h, ME, THIRD);
      h.push.forgetMember(ME, CHAT, nextRev());
      h.clock.t += 2 * 3600_000;
      h.push.recordProofs(ME, [CHAT], new Map([[CHAT, h.clock.t]]));
      h.push.notifyChat(CHAT, null);
      await h.settle();
      assert.deepEqual(pushedTo(h), [THIRD.slice(-4)]);
      assert.deepEqual(held(h).rosters[CHAT], [THIRD]);
    } finally {
      h.done();
    }
  });

  describe("revisions", () => {
    it("ignores a roster no newer than the one held", async () => {
      const h = harness({ roster: null });
      try {
        proving(h, ME, THIRD);
        const older = nextRev();
        const same = nextRev();
        assert.equal(h.push.setRoster(CHAT, [ME, THIRD], same), true);
        // A late retry of an older roster, and a repeat of this one.
        assert.equal(h.push.setRoster(CHAT, [THIRD], older), false);
        assert.equal(h.push.setRoster(CHAT, [THIRD], same), false);
        assert.deepEqual(held(h).rosters[CHAT].sort(), [ME, THIRD].sort());
        assert.equal(held(h).rosterRevs[CHAT], same);
        h.push.notifyChat(CHAT, null);
        await h.settle();
        assert.deepEqual(pushedTo(h), [ME.slice(-4), THIRD.slice(-4)].sort());
      } finally {
        h.done();
      }
    });

    it("refuses a roster or a removal without a revision", () => {
      const h = harness({ roster: null });
      try {
        assert.equal(h.push.setRoster(CHAT, [ME]), false);
        assert.equal(h.push.setRoster(CHAT, [ME], 0), false);
        assert.equal(h.push.setRoster(CHAT, [ME], 1.5), false);
        assert.equal(h.push.forgetMember(ME, CHAT), false);
      } finally {
        h.done();
      }
    });

    it("does not let a roster older than a removal put the member back", async () => {
      const h = harness({ roster: [ME, THIRD] });
      try {
        proving(h, ME, THIRD);
        const sentBefore = nextRev();
        h.push.forgetMember(ME, CHAT, nextRev());
        // The roster accepted before the removal arrives after it. THIRD
        // counts, ME stays off.
        assert.equal(h.push.setRoster(CHAT, [ME, THIRD, ALT], sentBefore), true);
        assert.deepEqual(held(h).rosters[CHAT].sort(), [ALT, THIRD].sort());
        h.clock.t += 2 * 60_000;
        h.push.recordProofs(ME, [CHAT], new Map([[CHAT, h.clock.t]]));
        h.push.notifyChat(CHAT, null);
        await h.settle();
        assert.deepEqual(pushedTo(h), [THIRD.slice(-4)]);
        // Listed again after the removal, they count with a new credential.
        h.push.setRoster(CHAT, [ME, THIRD], nextRev());
        assert.deepEqual(held(h).rosters[CHAT].sort(), [ME, THIRD].sort());
      } finally {
        h.done();
      }
    });

    it("keeps the removal's revision across a restart", () => {
      const h = harness({ roster: [ME, THIRD] });
      try {
        const sentBefore = nextRev();
        h.push.forgetMember(ME, CHAT, nextRev());
        h.push.flush();
        const again = createPush({ dir: h.dir, subject: "https://x.test", online: () => false, denied: () => false, now: () => h.clock.t });
        assert.equal(again.setRoster(CHAT, [ME, THIRD], sentBefore), true);
        again.flush();
        assert.deepEqual(held(h).rosters[CHAT], [THIRD]);
      } finally {
        h.done();
      }
    });

    it("applies a removal from a device whose clock is behind the roster held", async () => {
      const h = harness({ roster: null });
      try {
        proving(h, ME, THIRD);
        // The slow device's revision is older than the fast device's roster.
        const slow = nextRev();
        h.push.setRoster(CHAT, [ME, THIRD], nextRev());
        assert.equal(h.push.forgetMember(ME, CHAT, slow), true);
        h.push.notifyChat(CHAT, null);
        await h.settle();
        assert.deepEqual(pushedTo(h), [THIRD.slice(-4)]);
      } finally {
        h.done();
      }
    });

    it("pushes someone added back once a newer roster names them", async () => {
      const h = harness({ roster: null });
      try {
        const roster = nextRev();
        h.push.setRoster(CHAT, [ME, THIRD], roster);
        h.push.forgetMember(ME, CHAT, nextRev());
        // The roster stored at the time of removal does not re-add them.
        h.push.flush();
        assert.deepEqual(held(h).rosters[CHAT], [THIRD]);
        h.clock.t += 61_000;
        assert.equal(h.push.setRoster(CHAT, [ME, THIRD], nextRev()), true);
        proving(h, ME, THIRD);
        h.push.notifyChat(CHAT, null);
        await h.settle();
        assert.deepEqual(pushedTo(h), [ME.slice(-4), THIRD.slice(-4)].sort());
      } finally {
        h.done();
      }
    });
  });

  describe("proofs before the roster", () => {
    it("counts a proof made before the roster that names its account", async () => {
      const h = harness({ roster: [THIRD] });
      try {
        // ME was added a moment ago. Their desktop connects before the owner's roster arrives.
        proving(h, ME, THIRD);
        h.push.notifyChat(CHAT, null);
        await h.settle();
        assert.deepEqual(pushedTo(h), [THIRD.slice(-4)]);
        h.clock.t += 61_000;
        h.push.setRoster(CHAT, [ME, THIRD], nextRev());
        assert.deepEqual(Object.keys(held(h).spaces[CHAT]).sort(), [ME, THIRD].sort());
        h.push.notifyChat(CHAT, null);
        await h.settle();
        assert.deepEqual(pushedTo(h), [ME.slice(-4), THIRD.slice(-4), THIRD.slice(-4)].sort());
      } finally {
        h.done();
      }
    });

    it("keeps a held proof for an hour only", () => {
      const h = harness({ roster: [THIRD] });
      try {
        proving(h, ME);
        h.clock.t += 3600_000;
        h.push.setRoster(CHAT, [ME, THIRD], nextRev());
        assert.equal(held(h).spaces[CHAT], undefined);
      } finally {
        h.done();
      }
    });

    it("holds at most fifty per chat, letting the oldest go", () => {
      const h = harness({ roster: [] });
      try {
        const dids = Array.from({ length: 51 }, (_, i) => `did:plc:${String(i).padStart(24, "e")}`);
        for (const did of dids) {
          h.push.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/${did.slice(-4)}`).sub);
          h.push.recordProofs(did, [CHAT]);
        }
        h.push.setRoster(CHAT, dids, nextRev());
        assert.deepEqual(Object.keys(held(h).spaces[CHAT]).sort(), dids.slice(1).sort());
      } finally {
        h.done();
      }
    });

    it("does not count a held proof made before a removal", () => {
      const h = harness({ roster: [THIRD] });
      try {
        proving(h, ME);
        // Removed (the owner added them, then undid it), then listed by a
        // roster sent before the removal. The pending proof is gone.
        const sentBefore = nextRev();
        h.push.forgetMember(ME, CHAT, nextRev());
        h.push.setRoster(CHAT, [ME, THIRD], sentBefore);
        assert.equal(held(h).spaces[CHAT], undefined);
        // Re-added later. A credential from before the removal does not count.
        h.push.recordProofs(ME, [CHAT], new Map([[CHAT, h.clock.t - 1]]));
        h.push.setRoster(CHAT, [ME, THIRD], nextRev());
        assert.equal(held(h).spaces[CHAT], undefined);
      } finally {
        h.done();
      }
    });
  });

  describe("room for filters and accounts", () => {
    const make = (limits) => {
      const dir = mkdtempSync(join(tmpdir(), "push-"));
      const push = createPush({ dir, subject: "https://x.test", online: () => false, denied: () => false, ...limits });
      const stored = () => {
        push.flush();
        return JSON.parse(readFileSync(join(dir, "push.json"), "utf8"));
      };
      return { push, stored, done: () => rmSync(dir, { recursive: true, force: true }) };
    };
    const blocking = (n) => ({
      reach: "anyone",
      blocked: Array.from({ length: n }, (_, i) => `did:plc:${String(i).padStart(24, "b")}`),
      muted: [],
    });

    it("holds a filter past its size closed, and one past what is left of the total, until there is room", () => {
      const h = make({ maxFilterBytes: 2_000, maxFiltersBytes: 2_500 });
      try {
        const [a, b, c] = ["did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", "did:plc:cccccccccccccccccccccccc", "did:plc:dddddddddddddddddddddddd"];
        for (const [i, did] of [a, b, c].entries()) h.push.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/f${i}`).sub);
        const at = (hour) => `2026-11-18T${hour}:00:00.000Z`;
        h.push.setFilter(a, blocking(100));
        h.push.setFilter(b, { ...blocking(40), rev: at(10) });
        h.push.setFilter(c, { ...blocking(40), rev: at(12) });
        let { filters } = h.stored();
        assert.equal(filters[a].closed, true);
        assert.equal(filters[b].blocked.length, 40);
        assert.equal(filters[c].closed, true);
        // Still no room, so the same copy stays closed.
        h.push.setFilter(c, { ...blocking(40), rev: at(12) });
        assert.equal(h.stored().filters[c].closed, true);
        // Room freed, so the same copy is accepted on resend.
        h.push.setFilter(b, { ...blocking(1), rev: at(11) });
        h.push.setFilter(c, { ...blocking(40), rev: at(12) });
        filters = h.stored().filters;
        assert.equal(filters[c].closed, undefined);
        assert.equal(filters[c].blocked.length, 40);
      } finally {
        h.done();
      }
    });

    it("does not reopen a filter closed for room once an older copy has added to it", () => {
      const h = make({ maxFilterBytes: 2_000 });
      try {
        const a = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
        h.push.addDevice(a, subscriber("https://fcm.googleapis.com/fcm/send/o1").sub);
        const big = { ...blocking(100), rev: "2026-11-18T12:00:00.000Z" };
        h.push.setFilter(a, big);
        h.push.setFilter(a, { reach: "anyone", blocked: ["did:plc:zzzzzzzzzzzzzzzzzzzzzzzz"], muted: [], rev: "2026-11-18T11:00:00.000Z" });
        // The stored revision again, now small enough to fit. Accepting it would drop the older copy's block.
        h.push.setFilter(a, { ...blocking(10), rev: "2026-11-18T12:00:00.000Z" });
        assert.equal(h.stored().filters[a].closed, true);
      } finally {
        h.done();
      }
    });

    it("does not let the same copy undo blocks merged in from an older one that overflowed", () => {
      const h = make({ maxFilterBytes: 2_000 });
      try {
        const a = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
        h.push.addDevice(a, subscriber("https://fcm.googleapis.com/fcm/send/m1").sub);
        const some = (n, c) => Array.from({ length: n }, (_, i) => `did:plc:${String(i).padStart(24, c)}`);
        const held = { reach: "anyone", blocked: some(30, "b"), muted: [], rev: "2026-11-18T12:00:00.000Z" };
        h.push.setFilter(a, held);
        h.push.setFilter(a, { reach: "anyone", blocked: some(30, "c"), muted: [], rev: "2026-11-18T11:00:00.000Z" });
        assert.equal(h.stored().filters[a].closed, true);
        h.push.setFilter(a, held);
        assert.equal(h.stored().filters[a].closed, true);
        // A newer copy replaces it.
        h.push.setFilter(a, { ...held, rev: "2026-11-18T13:00:00.000Z" });
        assert.equal(h.stored().filters[a].blocked.length, 30);
      } finally {
        h.done();
      }
    });

    it("keeps a filter closed for good closed for good across a restart, however full", () => {
      const dir = mkdtempSync(join(tmpdir(), "push-"));
      try {
        const a = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
        const first = createPush({ dir, subject: "https://x.test", online: () => false, denied: () => false, maxFilterBytes: 2_000 });
        first.addDevice(a, subscriber("https://fcm.googleapis.com/fcm/send/r1").sub);
        const held = { ...blocking(30), rev: "2026-11-18T12:00:00.000Z" };
        first.setFilter(a, held);
        first.setFilter(a, { reach: "anyone", blocked: Array.from({ length: 30 }, (_, i) => `did:plc:${String(i).padStart(24, "c")}`), muted: [], rev: "2026-11-18T11:00:00.000Z" });
        first.flush();
        // Restarted with no room at all. The closed filter stays non-retryable.
        const again = createPush({ dir, subject: "https://x.test", online: () => false, denied: () => false, maxFiltersBytes: 1 });
        // The stored revision again. If the reload had made it retryable, it would be retried and closed for room.
        again.setFilter(a, { ...blocking(10), rev: held.rev });
        again.flush();
        const after = JSON.parse(readFileSync(join(dir, "push.json"), "utf8")).filters[a];
        assert.equal(after.closed, true);
        assert.equal(after.full, undefined);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps did:web accounts under one domain to their own share of push accounts", () => {
      const h = make({ maxAccountsPerHolder: 2 });
      try {
        const device = (n) => subscriber(`https://fcm.googleapis.com/fcm/send/h${n}`).sub;
        assert.equal(h.push.addDevice("did:web:a.example.com", device(1)), true);
        assert.equal(h.push.addDevice("did:web:example.com:u:2", device(2)), true);
        assert.equal(h.push.addDevice("did:web:b.example.com", device(3)), false);
        // An account already stored can still add devices.
        assert.equal(h.push.addDevice("did:web:a.example.com", device(4)), true);
        assert.equal(h.push.addDevice("did:web:other.test", device(5)), true);
        assert.equal(h.push.addDevice("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", device(6)), true);
      } finally {
        h.done();
      }
    });
  });

  describe("room for rosters", () => {
    const owner = (c) => `did:plc:${c.repeat(24)}`;
    const chat = (who, key) => `at:space/${who}/computer.spaces.chat/${key}`;
    const dids = (n, c) => Array.from({ length: n }, (_, i) => `did:plc:${String(i).padStart(24, c)}`);
    const capped = (limits) => {
      const dir = mkdtempSync(join(tmpdir(), "push-"));
      const push = createPush({ dir, subject: "https://x.test", online: () => false, denied: () => false, ...limits });
      const kept = () => {
        push.flush();
        return Object.keys(JSON.parse(readFileSync(join(dir, "push.json"), "utf8")).rosters ?? {}).sort();
      };
      return { push, kept, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
    };

    it("drops an owner's own oldest rosters past its cap, not anyone else's", () => {
      const h = capped({ maxOwnerRosterEntries: 4, maxOwnerRosters: 10 });
      try {
        const [a, b] = [owner("e"), owner("f")];
        h.push.setRoster(chat(b, "one"), dids(2, "x"), nextRev());
        h.push.setRoster(chat(a, "one"), dids(2, "y"), nextRev());
        h.push.setRoster(chat(a, "two"), dids(2, "y"), nextRev());
        h.push.setRoster(chat(a, "three"), dids(2, "y"), nextRev());
        assert.deepEqual(h.kept(), [chat(a, "three"), chat(a, "two"), chat(b, "one")].sort());
      } finally {
        h.done();
      }
    });

    it("caps how many rosters one owner holds", () => {
      const h = capped({ maxOwnerRosters: 2 });
      try {
        const a = owner("e");
        for (const key of ["one", "two", "three"]) h.push.setRoster(chat(a, key), [], nextRev());
        assert.deepEqual(h.kept(), [chat(a, "three"), chat(a, "two")].sort());
      } finally {
        h.done();
      }
    });

    it("at the overall cap, makes room from the sender's own rosters first", () => {
      const h = capped({ maxRosterEntries: 6, maxOwnerRosterEntries: 6 });
      try {
        const [a, b, c] = [owner("e"), owner("f"), owner("1")];
        h.push.setRoster(chat(b, "one"), dids(2, "x"), nextRev());
        h.push.setRoster(chat(a, "one"), dids(2, "y"), nextRev());
        h.push.setRoster(chat(a, "two"), dids(2, "y"), nextRev());
        // Full. a's oldest is dropped, not b's, even though b's is older.
        h.push.setRoster(chat(a, "three"), dids(2, "y"), nextRev());
        assert.deepEqual(h.kept(), [chat(a, "three"), chat(a, "two"), chat(b, "one")].sort());
        // An owner with nothing stored cannot evict others, so theirs is not kept.
        assert.equal(h.push.setRoster(chat(c, "one"), dids(2, "z"), nextRev()), false);
        assert.deepEqual(h.kept(), [chat(a, "three"), chat(a, "two"), chat(b, "one")].sort());
        // did:web owners under one domain count as one owner.
        const [w1, w2] = ["did:web:u1.example.com", "did:web:example.com:u:2"];
        const h2 = capped({ maxOwnerRosterEntries: 4 });
        try {
          h2.push.setRoster(chat(w1, "one"), dids(2, "x"), nextRev());
          h2.push.setRoster(chat(w2, "one"), dids(2, "y"), nextRev());
          h2.push.setRoster(chat(w2, "two"), dids(2, "z"), nextRev());
          assert.deepEqual(h2.kept(), [chat(w2, "one"), chat(w2, "two")].sort());
        } finally {
          h2.done();
        }
      } finally {
        h.done();
      }
    });

    it("takes a member off the roster of a chat whose owner is a did:web under a subdomain", () => {
      const h = capped({});
      try {
        const space = chat("did:web:chat.example.com", "one");
        const list = dids(2, "y");
        assert.equal(h.push.setRoster(space, list, nextRev()), true);
        assert.equal(h.push.forgetMember(list[0], space, nextRev()), true);
        h.push.flush();
        assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "push.json"), "utf8")).rosters[space], [list[1]]);
      } finally {
        h.done();
      }
    });

    it("counts a removal and a resend against the owner", () => {
      const h = capped({ maxOwnerRosterEntries: 4 });
      try {
        const [a, b] = [owner("e"), owner("f")];
        const list = dids(2, "y");
        h.push.setRoster(chat(a, "one"), list, nextRev());
        h.push.setRoster(chat(a, "one"), list, nextRev());
        h.push.forgetMember(list[0], chat(a, "one"), nextRev());
        h.push.setRoster(chat(a, "two"), dids(3, "z"), nextRev());
        h.push.setRoster(chat(b, "one"), dids(4, "x"), nextRev());
        assert.deepEqual(h.kept(), [chat(a, "one"), chat(a, "two"), chat(b, "one")].sort());
      } finally {
        h.done();
      }
    });
  });

  it("refuses a roster for a space that is not a chat, or past the cap", () => {
    const h = harness({ roster: null });
    try {
      assert.equal(h.push.setRoster(OTHER, [ME], nextRev()), false);
      const many = Array.from({ length: 1001 }, (_, i) => `did:plc:${String(i).padStart(24, "a")}`);
      assert.equal(h.push.setRoster(CHAT, many, nextRev()), false);
      assert.equal(h.push.setRoster(CHAT, many.slice(0, 1000), nextRev()), true);
    } finally {
      h.done();
    }
  });
});

describe("room for proofs", () => {
  const account = (c) => `did:plc:${c.repeat(24)}`;
  const chat = (who, key) => `at:space/${who}/computer.spaces.chat/${key}`;
  /** Each account owns the chats it proves here, so it gets pushes for them without a roster. */
  const capped = (limits, dir = mkdtempSync(join(tmpdir(), "push-"))) => {
    const clock = { t: 1_800_000_000_000 };
    const calls = [];
    const push = createPush({
      dir,
      subject: "https://x.test",
      online: () => false,
      denied: () => false,
      now: () => clock.t,
      send: async (url) => {
        calls.push(url);
        return { status: 201, body: null };
      },
      ...limits,
    });
    const join_ = (did) => {
      push.addDevice(did, subscriber(`https://fcm.googleapis.com/fcm/send/${did.slice(-4)}`).sub);
      push.setFilter(did, { reach: "anyone", blocked: [], muted: [] });
    };
    /** Proves each chat a minute apart, oldest first. */
    const prove = (did, keys) => {
      for (const key of keys) {
        clock.t += 60_000;
        push.recordProofs(did, [chat(did, key)]);
      }
    };
    const kept = (did) => {
      push.flush();
      const spaces = JSON.parse(readFileSync(join(dir, "push.json"), "utf8")).spaces;
      return Object.keys(spaces).filter((s) => spaces[s][did]).map((s) => s.split("/").pop()).sort();
    };
    const settle = async () => {
      for (let i = 0; i < 20 && !push.idle(); i += 1) await new Promise((r) => setTimeout(r, 5));
    };
    return { push, dir, clock, calls, join: join_, prove, kept, settle, done: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it("does not let one account's proofs keep another's new chat from being pushed", async () => {
    const h = capped({ maxProofSpaces: 4, maxSpacesPerHolder: 10 });
    try {
      const [a, b] = [account("e"), account("f")];
      h.join(a);
      h.join(b);
      h.prove(a, ["1", "2", "3", "4", "5"]);
      assert.equal(h.push.counts().pushChats, 4);
      h.prove(b, ["one"]);
      h.push.notifyChat(chat(b, "one"), null);
      await h.settle();
      assert.deepEqual(h.calls, ["https://fcm.googleapis.com/fcm/send/ffff"]);
      // Room comes from the account with the most entries, oldest first.
      assert.deepEqual(h.kept(a), ["3", "4", "5"]);
      assert.deepEqual(h.kept(b), ["one"]);
      assert.equal(h.push.counts().pushProofsForRoom, 2);
      // Full again. b's next proof takes a's oldest while a has more, then
      // b's own once they are equal.
      h.prove(b, ["two"]);
      assert.deepEqual(h.kept(a), ["4", "5"]);
      assert.deepEqual(h.kept(b), ["one", "two"]);
      h.prove(b, ["three"]);
      assert.deepEqual(h.kept(a), ["4", "5"]);
      assert.deepEqual(h.kept(b), ["three", "two"]);
    } finally {
      h.done();
    }
  });

  it("lets a holder's oldest proof go by its time, and takes no newcomer older than all it keeps", () => {
    const h = capped({ maxProofSpaces: 100, maxSpacesPerHolder: 2 });
    try {
      const a = account("e");
      h.join(a);
      const at = (key, ago) => h.push.recordProofs(a, [chat(a, key)], new Map([[chat(a, key), h.clock.t - ago]]));
      at("ten", 10 * 60_000);
      at("forty", 40 * 60_000);
      at("now", 0);
      assert.deepEqual(h.kept(a), ["now", "ten"]);
      at("hour", 60 * 60_000);
      assert.deepEqual(h.kept(a), ["now", "ten"]);
      assert.equal(h.push.counts().pushProofsOverShare, 2);
    } finally {
      h.done();
    }
  });

  it("looks for lapsed proofs whenever one can be there, however recent the last look", () => {
    const h = capped({ maxProofSpaces: 3, maxSpacesPerHolder: 10 });
    try {
      const [a, b] = [account("e"), account("f")];
      h.join(a);
      h.join(b);
      h.prove(b, ["x"]);
      h.prove(a, ["1", "2"]);
      // b's proof has 30 seconds left, so a's oldest is dropped.
      h.clock.t += 7 * 24 * 3600_000 - 2 * 60_000 - 30_000;
      h.push.recordProofs(a, [chat(a, "3")]);
      assert.deepEqual(h.kept(a), ["2", "3"]);
      // Forty seconds later b's has expired, so it is dropped before a's live one.
      h.clock.t += 40_000;
      h.push.recordProofs(a, [chat(a, "4")]);
      assert.deepEqual(h.kept(a), ["2", "3", "4"]);
      assert.deepEqual(h.kept(b), []);
    } finally {
      h.done();
    }
  });

  it("makes room from lapsed proofs before anyone's live ones", () => {
    const h = capped({ maxProofSpaces: 3, maxSpacesPerHolder: 10 });
    try {
      const [a, b] = [account("e"), account("f")];
      h.join(a);
      h.join(b);
      h.prove(a, ["1", "2"]);
      h.clock.t += 8 * 24 * 3600_000;
      h.prove(a, ["3"]);
      h.prove(b, ["one"]);
      assert.deepEqual(h.kept(a), ["3"]);
      assert.deepEqual(h.kept(b), ["one"]);
      assert.equal(h.push.counts().pushProofsForRoom, 0);
    } finally {
      h.done();
    }
  });

  it("keeps an account past its share to its newest, and did:web accounts under one domain share one", async () => {
    const h = capped({ maxSpacesPerHolder: 2 });
    try {
      const [a, b] = [account("e"), account("f")];
      h.join(a);
      h.join(b);
      h.prove(b, ["one"]);
      h.prove(a, ["1", "2", "3"]);
      assert.deepEqual(h.kept(a), ["2", "3"]);
      assert.deepEqual(h.kept(b), ["one"]);
      // A newer proof for an old chat makes it the newest again.
      h.clock.t += 3600_000;
      h.prove(a, ["2"]);
      h.prove(a, ["4"]);
      assert.deepEqual(h.kept(a), ["2", "4"]);
      assert.equal(h.push.counts().pushProofsOverShare, 2);
      h.push.notifyChat(chat(a, "3"), null);
      h.push.notifyChat(chat(a, "4"), null);
      await h.settle();
      assert.deepEqual(h.calls, ["https://fcm.googleapis.com/fcm/send/eeee"]);
      const [w1, w2] = ["did:web:u1.example.com", "did:web:example.com:u:2"];
      h.join(w1);
      h.join(w2);
      h.prove(w1, ["x"]);
      h.prove(w2, ["y", "z"]);
      assert.deepEqual([...h.kept(w1), ...h.kept(w2)], ["y", "z"]);
    } finally {
      h.done();
    }
  });

  it("holds the caps on proofs read back from push.json", () => {
    const h = capped({});
    try {
      const [a, b] = [account("e"), account("f")];
      h.join(a);
      h.join(b);
      h.prove(a, ["1", "2", "3", "4"]);
      h.prove(b, ["one", "two"]);
      h.push.flush();
      const again = capped({ maxProofSpaces: 4, maxSpacesPerHolder: 3 }, h.dir);
      assert.deepEqual(again.kept(a), ["3", "4"]);
      assert.deepEqual(again.kept(b), ["one", "two"]);
      // The counts are rebuilt on load, so a's next proofs make room from a's own, not b's.
      again.clock.t = h.clock.t;
      again.prove(a, ["5", "6"]);
      assert.deepEqual(again.kept(a), ["5", "6"]);
      assert.deepEqual(again.kept(b), ["one", "two"]);
    } finally {
      h.done();
    }
  });

  it("frees one whole space for a new chat, not one proof from each of many", () => {
    const h = capped({ maxProofSpaces: 6, maxSpacesPerHolder: 10 });
    try {
      const [a, b, c, owner] = [account("e"), account("f"), account("9"), account("1")];
      h.join(a);
      h.join(b);
      h.join(c);
      const chats = ["1", "2", "3", "4", "5", "6"].map((k) => chat(owner, k));
      for (const space of chats) h.push.setRoster(space, [a, b, c], nextRev());
      // a and b prove the same six chats in opposite orders, so every chat
      // has an older and a newer proof.
      for (let i = 0; i < 6; i += 1) {
        h.clock.t += 60_000;
        h.push.recordProofs(a, [chats[i]]);
        h.push.recordProofs(b, [chats[5 - i]]);
      }
      h.clock.t += 60_000;
      h.push.recordProofs(c, [chat(c, "own")]);
      assert.equal(h.push.counts().pushChats, 6);
      assert.equal(h.push.counts().pushProofsForRoom, 2);
      assert.equal(h.kept(a).length + h.kept(b).length, 10);
      assert.deepEqual(h.kept(c), ["own"]);
    } finally {
      h.done();
    }
  });

  it("lets a held proof go by its credential's time, not when it came", () => {
    const h = capped({ maxProofSpaces: 100, maxSpacesPerHolder: 2 });
    try {
      const [a, owner] = [account("e"), account("1")];
      h.join(a);
      const space = (k) => chat(owner, k);
      for (const k of ["ten", "forty", "now"]) h.push.setRoster(space(k), [], nextRev());
      const hold = (k, ago) => h.push.recordProofs(a, [space(k)], new Map([[space(k), h.clock.t - ago]]));
      hold("ten", 10 * 60_000);
      hold("forty", 40 * 60_000);
      hold("now", 0);
      // Now listed. The pending proofs still held move over, minus the oldest by issue time.
      for (const k of ["ten", "forty", "now"]) h.push.setRoster(space(k), [a], nextRev());
      assert.deepEqual(h.kept(a), ["now", "ten"]);
    } finally {
      h.done();
    }
  });

  it("does not let one account's held proofs keep another's out", () => {
    const h = capped({ maxProofSpaces: 2, maxSpacesPerHolder: 10 });
    try {
      const [a, b, owner] = [account("e"), account("f"), account("1")];
      h.join(a);
      h.join(b);
      // Rosters that do not list them, so their proofs stay pending.
      const chats = ["1", "2", "3"].map((k) => chat(owner, k));
      for (const space of chats) h.push.setRoster(space, [], nextRev());
      h.push.recordProofs(a, chats.slice(0, 2));
      h.push.recordProofs(b, [chats[2]]);
      h.push.setRoster(chats[2], [b], nextRev());
      assert.deepEqual(h.kept(b), ["3"]);
      assert.equal(h.push.counts().pushPendingForRoom, 1);
    } finally {
      h.done();
    }
  });
});

describe("push state at start", () => {
  const make = (dir) => createPush({ dir, subject: "https://x.test", online: () => false, denied: () => false });

  it("starts empty with no push.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    try {
      assert.equal(make(dir).filterRev("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const [name, content] of [["not JSON", '{"devices": {'], ["not an object", "[]"], ["null", "null"]]) {
    it(`does not start with a push.json that is ${name}, and leaves it as it was`, () => {
      const dir = mkdtempSync(join(tmpdir(), "push-"));
      try {
        writeFileSync(join(dir, "push.json"), content, { mode: 0o600 });
        assert.throws(() => make(dir), /push state/);
        assert.equal(readFileSync(join(dir, "push.json"), "utf8"), content);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("does not start with a push.json it cannot read", () => {
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    try {
      mkdirSync(join(dir, "push.json"));
      assert.throws(() => make(dir), /push state/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
