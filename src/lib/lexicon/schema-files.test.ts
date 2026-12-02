import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: async () => null }));
vi.mock("@/stores/auth", () => ({
  useActiveSession: () => null,
  useAuthStore: Object.assign(() => null, { getState: () => ({ sessions: [] }) }),
}));

import { MAX_TAGS } from "@/lib/spaces/bookmarks";
import { EVENT_LOCATION_MAX, EVENT_NOTES_MAX, EVENT_TITLE_MAX } from "@/lib/spaces/calendar";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_MESSAGE_BYTES, MAX_MESSAGE_GRAPHEMES } from "@/lib/spaces/chat";
import { MAX_CIRCLE_MEMBERS } from "@/lib/spaces/circles";
import { MAX_BLOB_BYTES, MAX_RECORD_BYTES } from "@/lib/spaces/client";
import { MAX_FACETS, MAX_LINK_LENGTH } from "@/lib/spaces/facets";
import { MAX_FILE_BYTES } from "@/lib/spaces/files";
import { MAX_LIST_LENGTH } from "@/lib/spaces/preferences";
import { MAX_NAME_BYTES, MAX_NAME_GRAPHEMES } from "@/lib/spaces/shared";

type Node = Record<string, unknown>;
interface Doc {
  lexicon: number;
  id: string;
  defs: Record<string, Node>;
}

const dir = fileURLToPath(new URL("../../../lexicons/", import.meta.url));
const files = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
const docs = new Map(files.map((name) => [name.slice(0, -".json".length), JSON.parse(readFileSync(dir + name, "utf8")) as Doc]));

/** Every object in a schema, with the path to it. */
function nodes(value: unknown, path: string, out: { path: string; node: Node }[] = []): { path: string; node: Node }[] {
  if (Array.isArray(value)) value.forEach((item, i) => nodes(item, `${path}[${i}]`, out));
  else if (value && typeof value === "object") {
    out.push({ path, node: value as Node });
    for (const [key, child] of Object.entries(value)) nodes(child, `${path}.${key}`, out);
  }
  return out;
}

/** A property of a record type, or of one of its named definitions. */
function field(type: string, name: string, def = "main"): Node {
  const found = docs.get(`computer.spaces.${type}`)?.defs[def] as Node | undefined;
  const holder = (def === "main" ? found?.record : found) as { properties?: Record<string, Node> } | undefined;
  const property = holder?.properties?.[name];
  if (!property) throw new Error(`computer.spaces.${type} has no ${def === "main" ? "" : `#${def} `}property ${name}.`);
  return property;
}

describe("the schema files", () => {
  it("are named after their ids, all directly under computer.spaces", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const [name, doc] of docs) {
      expect(doc.id).toBe(name);
      expect(doc.lexicon).toBe(1);
      // One DNS record, _lexicon.spaces.computer, covers exactly these names.
      expect(name).toMatch(/^computer\.spaces\.[a-zA-Z][a-zA-Z0-9]*$/);
      expect(doc.defs.main).toBeDefined();
    }
  });

  it("only refer to definitions that exist", () => {
    const missing: string[] = [];
    for (const [id, doc] of docs) {
      for (const { path, node } of nodes(doc.defs, id)) {
        const refs = node.type === "ref" ? [node.ref as string] : node.type === "union" ? (node.refs as string[]) : [];
        for (const ref of refs) {
          const [nsid, name = "main"] = ref.startsWith("#") ? [id, ref.slice(1)] : ref.split("#");
          if (!docs.get(nsid)?.defs[name]) missing.push(`${path}: ${ref}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("only require properties they define", () => {
    const stray: string[] = [];
    for (const [id, doc] of docs) {
      for (const { path, node } of nodes(doc.defs, id)) {
        if (node.type !== "object") continue;
        const defined = Object.keys((node.properties as Node | undefined) ?? {});
        for (const name of [...((node.required as string[] | undefined) ?? []), ...((node.nullable as string[] | undefined) ?? [])]) {
          if (!defined.includes(name)) stray.push(`${path}: ${name}`);
        }
      }
    }
    expect(stray).toEqual([]);
  });

  it("list only record types that exist in each space type", () => {
    const spaces = [...docs.values()].filter((doc) => doc.defs.main.type === "space");
    expect(spaces.length).toBeGreaterThan(0);
    for (const doc of spaces) {
      const collections = doc.defs.main.collections as string[];
      expect(collections.length).toBeGreaterThan(0);
      expect(new Set(collections).size).toBe(collections.length);
      for (const collection of collections) expect(docs.get(collection)?.defs.main.type, `${doc.id} lists ${collection}`).toBe("record");
    }
  });
});

describe("the limits in the schema files", () => {
  it("let a note or a journal entry be as large as a record", () => {
    // Notes and Journal have no limit of their own. The record size is the limit.
    for (const text of [field("note", "title"), field("note", "text"), field("journal", "text")]) {
      expect(text.maxLength).toBe(MAX_RECORD_BYTES);
      expect(text.maxGraphemes).toBeUndefined();
    }
  });

  it("are the ones Calendar's form and its cut for a shared calendar use", () => {
    const limits = (node: Node) => ({ graphemes: node.maxGraphemes, bytes: node.maxLength });
    expect(limits(field("event", "title"))).toEqual(EVENT_TITLE_MAX);
    expect(limits(field("event", "location"))).toEqual(EVENT_LOCATION_MAX);
    expect(limits(field("event", "notes"))).toEqual(EVENT_NOTES_MAX);
    // The form counts UTF-16 units, each at most three bytes of UTF-8.
    for (const max of [EVENT_TITLE_MAX, EVENT_LOCATION_MAX, EVENT_NOTES_MAX]) expect(max.bytes).toBe(3 * max.graphemes);
  });

  it("fit an event's day and time, which are written as YYYY-MM-DD and HH:MM", () => {
    expect([field("event", "day").maxLength, field("event", "endDay").maxLength]).toEqual([10, 10]);
    expect([field("event", "start").maxLength, field("event", "end").maxLength]).toEqual([5, 5]);
  });

  it("are the ones chat enforces", () => {
    expect(field("message", "text")).toMatchObject({ maxGraphemes: MAX_MESSAGE_GRAPHEMES, maxLength: MAX_MESSAGE_BYTES });
    expect(field("message", "attachments").maxLength).toBe(MAX_ATTACHMENTS);
    expect(field("message", "file", "attachment").maxSize).toBe(MAX_ATTACHMENT_BYTES);
    expect(field("message", "facets").maxLength).toBe(MAX_FACETS);
    expect(field("message", "uri", "link").maxLength).toBe(MAX_LINK_LENGTH);
  });

  it("are the ones files, names and lists enforce", () => {
    expect(field("file", "file").maxSize).toBe(MAX_FILE_BYTES);
    // The app has no size check for a wallpaper. This is the largest picture it can read back.
    expect(field("wallpaper", "image").maxSize).toBe(MAX_BLOB_BYTES);
    for (const name of [field("about", "name"), field("mount", "name"), field("circle", "name")]) {
      expect(name).toMatchObject({ maxGraphemes: MAX_NAME_GRAPHEMES, maxLength: MAX_NAME_BYTES });
    }
    expect(field("circle", "members").maxLength).toBe(MAX_CIRCLE_MEMBERS);
    expect(field("bookmark", "tags").maxLength).toBe(MAX_TAGS);
    for (const list of ["ignored", "mutedChats", "removedChats", "hiddenMessages"]) {
      expect(field("preferences", list).maxLength).toBe(MAX_LIST_LENGTH);
    }
  });
});
