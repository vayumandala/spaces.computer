import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePushRecord, pushAvailability, pushBodyFields, pushKey, urlBase64ToBytes, writeLocalPush } from "./push-state";

const record = { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "pk", auth: "au" } };

function stubStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  });
  return data;
}

afterEach(() => vi.unstubAllGlobals());

describe("parsePushRecord", () => {
  it("accepts an endpoint with both keys and nothing else", () => {
    expect(parsePushRecord({ ...record, expirationTime: null })).toEqual(record);
    expect(parsePushRecord({ endpoint: record.endpoint })).toBeNull();
    expect(parsePushRecord({ ...record, keys: { p256dh: "pk" } })).toBeNull();
    expect(parsePushRecord({ ...record, endpoint: "" })).toBeNull();
    expect(parsePushRecord(null)).toBeNull();
    expect(parsePushRecord("x")).toBeNull();
  });
});

describe("the stored subscription", () => {
  it("is sent with the stream only while one is stored, under the account's own key", () => {
    const data = stubStorage();
    expect(pushBodyFields("did:plc:me")).toEqual({});
    writeLocalPush("did:plc:me", record);
    expect(data.has(pushKey("did:plc:me"))).toBe(true);
    expect(pushBodyFields("did:plc:me")).toEqual({ push: record });
    expect(pushBodyFields("did:plc:other")).toEqual({});
    writeLocalPush("did:plc:me", null);
    expect(pushBodyFields("did:plc:me")).toEqual({});
  });

  it("is absent when storage holds junk or throws", () => {
    const data = stubStorage();
    data.set(pushKey("did:plc:me"), "{not json");
    expect(pushBodyFields("did:plc:me")).toEqual({});
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(pushBodyFields("did:plc:me")).toEqual({});
  });
});

describe("pushAvailability", () => {
  const base = { serviceWorker: true, pushManager: true, notification: true, ios: false, standalone: false };
  it("is available where push exists", () => {
    expect(pushAvailability(base)).toBe("available");
    expect(pushAvailability({ ...base, ios: true, standalone: true })).toBe("available");
  });
  it("asks iOS Safari outside an installed app to install", () => {
    expect(pushAvailability({ ...base, ios: true, pushManager: false })).toBe("install");
  });
  it("is unsupported elsewhere", () => {
    expect(pushAvailability({ ...base, pushManager: false })).toBe("unsupported");
    expect(pushAvailability({ ...base, ios: true, standalone: true, pushManager: false })).toBe("unsupported");
  });
});

describe("urlBase64ToBytes", () => {
  it("decodes base64url", () => {
    expect([...urlBase64ToBytes("-_8")]).toEqual([251, 255]);
    expect(urlBase64ToBytes(Buffer.alloc(65, 7).toString("base64url")).length).toBe(65);
  });
});

describe("the invite filter", () => {
  it("goes with the subscription only, and a changed one is reported", async () => {
    const { setPushFilter } = await import("./push-state");
    stubStorage();
    writeLocalPush("did:plc:me", record);
    expect(pushBodyFields("did:plc:me")).toEqual({ push: record });
    expect(setPushFilter("did:plc:me", { reach: "anyone", blocked: [], muted: [] })).toBe(true);
    expect(setPushFilter("did:plc:me", { reach: "anyone", blocked: [], muted: [] })).toBe(false);
    expect(pushBodyFields("did:plc:me")).toEqual({ push: record, pushFilter: { reach: "anyone", blocked: [], muted: [] } });
    expect(pushBodyFields("did:plc:other")).toEqual({});
  });

  it("goes without this device's subscription once the account has push devices, newest first", async () => {
    const { noteSyncerFilter, setPushFilter } = await import("./push-state");
    stubStorage();
    const filter = { reach: "nobody", blocked: [], muted: [], rev: "2026-11-18T12:00:00.000Z" };
    setPushFilter("did:plc:laptop", filter);
    // No devices, so nothing to send.
    expect(noteSyncerFilter("did:plc:laptop", undefined)).toBe(false);
    expect(pushBodyFields("did:plc:laptop")).toEqual({});
    // Another device has an older filter. Reconnect once to send this one.
    expect(noteSyncerFilter("did:plc:laptop", "2026-11-18T11:00:00.000Z")).toBe(true);
    expect(pushBodyFields("did:plc:laptop")).toEqual({ pushFilter: filter });
    expect(noteSyncerFilter("did:plc:laptop", "2026-11-18T11:00:00.000Z")).toBe(false);
    // Already up to date.
    expect(noteSyncerFilter("did:plc:laptop", "2026-11-18T12:00:00.000Z")).toBe(false);
    // Devices removed, then one re-added with the old filter. Send again.
    expect(noteSyncerFilter("did:plc:laptop", undefined)).toBe(false);
    expect(noteSyncerFilter("did:plc:laptop", "2026-11-18T11:00:00.000Z")).toBe(true);
  });

  it("goes closed when it would not fit in the event request", async () => {
    const { setPushFilter } = await import("./push-state");
    stubStorage();
    writeLocalPush("did:plc:big", record);
    const muted = Array.from({ length: 1000 }, (_, i) => `at:space/did:plc:${"a".repeat(24)}/computer.spaces.chat/${"k".repeat(200)}${i}`);
    setPushFilter("did:plc:big", { reach: "anyone", blocked: [], muted });
    expect(pushBodyFields("did:plc:big").pushFilter).toEqual({ reach: "anyone", blocked: [], muted: [], overflow: true });
  });
});

describe("syncLocalPush", () => {
  it("clears this account's record when the browser's subscription is another account's", async () => {
    const { syncLocalPush } = await import("./push-state");
    const data = stubStorage();
    Object.defineProperty(localStorage, "length", { get: () => data.size });
    (localStorage as unknown as { key: (i: number) => string | null }).key = (i) => [...data.keys()][i] ?? null;
    vi.stubGlobal("window", { PushManager: {}, Notification: {}, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("Notification", { permission: "granted" });
    const renewed = { endpoint: "https://fcm.googleapis.com/fcm/send/renewed", keys: { p256dh: "p2", auth: "a2" } };
    vi.stubGlobal("navigator", {
      userAgent: "", platform: "", maxTouchPoints: 0,
      serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ toJSON: () => renewed }) } }) },
    });
    writeLocalPush("did:plc:a", record);
    writeLocalPush("did:plc:b", renewed);
    await syncLocalPush("did:plc:a");
    expect(data.has(pushKey("did:plc:a"))).toBe(false);
    expect(data.has(pushKey("did:plc:b"))).toBe(true);
    // A renewed subscription no other account owns is stored.
    writeLocalPush("did:plc:b", null);
    writeLocalPush("did:plc:a", record);
    await syncLocalPush("did:plc:a");
    expect(JSON.parse(data.get(pushKey("did:plc:a"))!)).toEqual(renewed);
  });
});

describe("the filter's lists", () => {
  it("are sent whole, and past the cap as an overflow", async () => {
    const { setPushFilter } = await import("./push-state");
    stubStorage();
    writeLocalPush("did:plc:me", record);
    const many = (n: number) => Array.from({ length: n }, (_, i) => `x${i}`);
    setPushFilter("did:plc:me", { reach: "anyone", blocked: many(1000), muted: many(1000) });
    expect(pushBodyFields("did:plc:me").pushFilter?.blocked).toHaveLength(1000);
    setPushFilter("did:plc:me", { reach: "anyone", blocked: many(1001), muted: [] });
    expect(pushBodyFields("did:plc:me").pushFilter).toEqual({ reach: "anyone", blocked: [], muted: [], overflow: true });
  });

  it("find an in-memory copy when storage cannot be written", async () => {
    const { releaseOtherOwners } = await import("./push-state");
    vi.stubGlobal("localStorage", {
      length: 0, key: () => null,
      getItem: () => null,
      setItem: () => { throw new Error("full"); },
      removeItem: () => { throw new Error("full"); },
    });
    writeLocalPush("did:plc:a", record);
    expect(pushBodyFields("did:plc:a")).toEqual({ push: record });
    releaseOtherOwners("did:plc:b", record.endpoint);
    expect(pushBodyFields("did:plc:a")).toEqual({});
  });
});

describe("one owner for a browser subscription", () => {
  it("drops other accounts' copies of the same endpoint", async () => {
    const { releaseOtherOwners } = await import("./push-state");
    const data = stubStorage();
    Object.defineProperty(localStorage, "length", { get: () => data.size });
    (localStorage as unknown as { key: (i: number) => string | null }).key = (i) => [...data.keys()][i] ?? null;
    writeLocalPush("did:plc:a", record);
    writeLocalPush("did:plc:b", record);
    writeLocalPush("did:plc:c", { ...record, endpoint: "https://fcm.googleapis.com/fcm/send/other" });
    releaseOtherOwners("did:plc:b", record.endpoint);
    expect(data.has(pushKey("did:plc:a"))).toBe(false);
    expect(data.has(pushKey("did:plc:b"))).toBe(true);
    expect(data.has(pushKey("did:plc:c"))).toBe(true);
  });
});
