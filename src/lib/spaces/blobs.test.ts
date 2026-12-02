import { describe, expect, it } from "vitest";
import { blobShape, blobUrlType, findBlobs, isPicture } from "./blobs";

describe("findBlobs", () => {
  it("finds a blob inside a files array and names it from its holder", () => {
    const value = {
      $type: "com.gustbin.gust",
      files: [
        {
          id: "1",
          blob: { $type: "blob", ref: { $link: "bafyaaa" }, mimeType: "text/plain", size: 11 },
          name: "hello.md",
          encoding: "utf-8",
        },
      ],
      createdAt: "2026-09-12T13:45:35.425Z",
    };
    expect(findBlobs(value)).toEqual([
      { cid: "bafyaaa", mimeType: "text/plain", size: 11, name: "hello.md", alt: null },
    ]);
  });

  it("finds a top-level blob and an older cid form, once each", () => {
    const value = {
      image: { $type: "blob", ref: { $link: "bafyimg" }, mimeType: "image/png", size: 3 },
      again: { $type: "blob", ref: { $link: "bafyimg" }, mimeType: "image/png", size: 3 },
      old: { cid: "bafyold", mimeType: "application/pdf" },
      alt: "a picture",
    };
    const out = findBlobs(value);
    expect(out.map((b) => b.cid)).toEqual(["bafyimg", "bafyold"]);
    expect(out[0].alt).toBe("a picture");
    expect(out[1].size).toBeNull();
  });

  it("ignores links without a mime type and does not crash on odd values", () => {
    expect(findBlobs({ ref: { $link: "bafyx" } })).toEqual([]);
    expect(findBlobs(null)).toEqual([]);
    expect(findBlobs("text")).toEqual([]);
    expect(findBlobs({ blob: { ref: { $link: 5 }, mimeType: "text/plain" } })).toEqual([]);
  });
});

describe("blobShape", () => {
  it("sorts by mime type", () => {
    expect(blobShape("image/jpeg")).toBe("image");
    expect(blobShape("text/markdown")).toBe("text");
    expect(blobShape("application/json")).toBe("text");
    expect(blobShape("application/pdf")).toBe("other");
  });

  it("hands an SVG over as a download, not a picture", () => {
    expect(blobShape("image/svg+xml")).toBe("other");
    expect(isPicture("image/svg+xml")).toBe(false);
    expect(isPicture("IMAGE/PNG; charset=binary")).toBe(true);
  });

  it("shows HEIC, HEIF and TIFF as pictures", () => {
    for (const type of ["image/heic", "image/heif", "image/tiff"]) {
      expect(isPicture(type)).toBe(true);
      expect(blobShape(type)).toBe("image");
    }
  });
});

describe("blobUrlType", () => {
  it("keeps the type of a picture, a video, a sound or a PDF", () => {
    for (const type of ["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif", "image/tiff", "video/mp4", "audio/mpeg", "application/pdf"]) {
      expect(blobUrlType(type)).toBe(type);
    }
  });

  it("makes anything a browser could run into plain bytes", () => {
    for (const type of ["text/html", "image/svg+xml", "application/xhtml+xml", "text/xml", "application/javascript", "", "video/x+xml"]) {
      expect(blobUrlType(type)).toBe("application/octet-stream");
    }
  });
});
