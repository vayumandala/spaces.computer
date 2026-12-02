import { describe, expect, it } from "vitest";
import {
  danglingSpaceTypeRefs,
  extractSpacesRegistry,
  permissionSetsForSpaceType,
  type LexiconDoc,
} from "./extract";

const docs: LexiconDoc[] = [
  {
    id: "at.atproto.test.board",
    defs: {
      main: {
        type: "space",
        key: "literal:self",
        name: "Test Board",
        description: "A personal board.",
        collections: ["at.atproto.test.post", "at.atproto.test.removal"],
      },
    },
  },
  {
    id: "at.atproto.test.removal",
    defs: {
      main: {
        type: "record",
        key: "tid",
        description: "A removal tombstone.",
        record: {
          type: "object",
          properties: { subject: {}, createdAt: {} },
        },
      },
    },
  },
  {
    id: "at.atproto.test.permissions",
    defs: {
      main: {
        type: "permission-set",
        title: "Test Board",
        detail: "Read and post on test boards",
        permissions: [
          {
            type: "permission",
            resource: "space",
            spaceType: "at.atproto.test.board",
            authority: "*",
            skey: "self",
            action: ["read", "create"],
            manage: ["create"],
          },
        ],
      },
    },
  },
  {
    id: "com.example.books.auth",
    defs: {
      main: {
        type: "permission-set",
        title: "Books",
        detail: "Track books",
        "title:lang": { de: "Books" },
        permissions: [
          {
            type: "permission",
            resource: "repo",
            collection: ["com.example.books.book"],
            action: ["create", "update", "delete"],
          },
        ],
      },
    },
  },
  {
    id: "com.example.labels.permissionSet",
    defs: {
      main: {
        type: "permission-set",
        title: "Labels",
        permissions: [
          {
            type: "permission",
            resource: "space",
            spaceType: "com.example.labels.space",
            authority: "*",
          },
        ],
      },
    },
  },
  { id: "app.bsky.feed.post", defs: { main: { type: "record", key: "tid" } } },
];

describe("extractSpacesRegistry", () => {
  const reg = extractSpacesRegistry(docs);

  it("finds space types", () => {
    expect(reg.spaceTypes).toHaveLength(1);
    const st = reg.spaceTypes[0];
    expect(st.nsid).toBe("at.atproto.test.board");
    expect(st.key).toBe("literal:self");
    expect(st.collections).toEqual(["at.atproto.test.post", "at.atproto.test.removal"]);
  });

  it("finds permission sets and flags space-touching ones", () => {
    expect(reg.permissionSets).toHaveLength(3);
    const spaceish = reg.permissionSets.filter((p) => p.touchesSpaces);
    expect(spaceish.map((p) => p.nsid).sort()).toEqual([
      "at.atproto.test.permissions",
      "com.example.labels.permissionSet",
    ]);
  });

  it("resolves referenced collections, noting unpublished ones", () => {
    expect(reg.collections["at.atproto.test.removal"].properties).toEqual([
      "subject",
      "createdAt",
    ]);
    // Referenced by the space type but not published.
    expect(reg.collections["at.atproto.test.post"].properties).toEqual([]);
    expect(reg.collections["at.atproto.test.post"].description).toBeNull();
  });

  it("keeps language maps", () => {
    const bh = reg.permissionSets.find((p) => p.nsid === "com.example.books.auth");
    expect(bh?.titleLang).toEqual({ de: "Books" });
  });

  it("counts the whole registry", () => {
    expect(reg.totalLexicons).toBe(docs.length);
  });

  it("links permission sets to a space type", () => {
    const linked = permissionSetsForSpaceType(reg, "at.atproto.test.board");
    expect(linked.map((p) => p.nsid)).toEqual(["at.atproto.test.permissions"]);
  });

  it("surfaces dangling space-type references", () => {
    expect(danglingSpaceTypeRefs(reg)).toEqual([
      {
        permissionSet: "com.example.labels.permissionSet",
        spaceType: "com.example.labels.space",
      },
    ]);
  });
});
