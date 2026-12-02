/**
 * Find every blob a record references, at any depth (a top-level field, an
 * item in a `files` array, or deeper). Records from other apps use their own
 * shapes, and the desktop shows all of their blobs.
 */

export interface RecordBlob {
  cid: string;
  mimeType: string;
  /** Size in bytes, if the reference gives one. */
  size: number | null;
  /** Name from the object holding the blob (name, filename, fileName, title), or null. */
  name: string | null;
  /** Alt text from the holding object, for images. */
  alt: string | null;
}

const NAME_KEYS = ["name", "filename", "fileName", "title"];

function isRecordObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A blob reference in either the `{$type: "blob", ref: {$link}}` or older `{cid}` form. */
function blobOf(obj: Record<string, unknown>): { cid: string; mimeType: string; size: number | null } | null {
  const ref = obj.ref;
  const cid =
    (isRecordObject(ref) && typeof ref.$link === "string" && ref.$link) ||
    (typeof obj.cid === "string" && obj.cid) ||
    null;
  if (!cid) return null;
  const mimeType = typeof obj.mimeType === "string" ? obj.mimeType : null;
  // Without a MIME type this is a plain link, not a blob reference.
  if (!mimeType) return null;
  const size = typeof obj.size === "number" && Number.isFinite(obj.size) && obj.size >= 0 ? obj.size : null;
  return { cid, mimeType, size };
}

export function findBlobs(value: unknown): RecordBlob[] {
  const out: RecordBlob[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, holder: Record<string, unknown> | null, depth: number) => {
    if (depth > 12) return;
    if (Array.isArray(node)) {
      // Array items are their own holders, so a bare blob in a list
      // doesn't take the name of the object that holds the list.
      for (const item of node) walk(item, null, depth + 1);
      return;
    }
    if (!isRecordObject(node)) return;
    const blob = blobOf(node);
    if (blob) {
      if (seen.has(blob.cid)) return;
      seen.add(blob.cid);
      const from = holder ?? node;
      const nameKey = NAME_KEYS.find((k) => typeof from[k] === "string" && (from[k] as string).trim());
      const alt =
        typeof from.alt === "string" ? from.alt : typeof from.imageAlt === "string" ? from.imageAlt : null;
      out.push({ ...blob, name: nameKey ? (from[nameKey] as string).trim() : null, alt });
      return;
    }
    for (const v of Object.values(node)) walk(v, node, depth + 1);
  };
  walk(value, null, 0);
  return out;
}

/**
 * Image types a browser displays without running code. HEIC, HEIF and TIFF
 * display in Safari. SVG is excluded because it can contain script.
 */
const PICTURE = /^image\/(png|jpeg|gif|webp|avif|bmp|apng|x-icon|vnd\.microsoft\.icon|heic|heif|tiff)$/;
const MEDIA = /^(video|audio)\/[a-z0-9][a-z0-9.+-]*$/;

/** Lowercased type without parameters. */
const bareType = (mime: string) => mime.split(";")[0].trim().toLowerCase();

/** Whether a blob of this type is shown as a picture. */
export function isPicture(mimeType: string): boolean {
  return PICTURE.test(bareType(mimeType));
}

/**
 * The type to create a blob's object URL with. Object URLs run on this
 * app's origin, so an HTML or SVG file opened in its own tab would run as
 * spaces.computer, signed in. Images, video, audio and PDF keep the type
 * the record names. Everything else becomes application/octet-stream,
 * which the browser only downloads.
 */
export function blobUrlType(mimeType: string): string {
  const type = bareType(mimeType);
  if (PICTURE.test(type) || type === "application/pdf") return type;
  if (MEDIA.test(type) && !type.includes("xml")) return type;
  return "application/octet-stream";
}

/** How to show a blob: inline as an image or text, or as a download. */
export function blobShape(mimeType: string): "image" | "text" | "other" {
  if (isPicture(mimeType)) return "image";
  if (mimeType.startsWith("text/") || mimeType === "application/json" || mimeType.endsWith("+json")) return "text";
  return "other";
}

/** Max bytes of text shown inline. Larger text is offered as a download. */
export const INLINE_TEXT_MAX = 512 * 1024;
