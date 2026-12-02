/**
 * Decoding for at.new compose intents. A drafted record arrives in the URL
 * as ?collection= (alias ?type=), ?rkey=, and ?record= or #record=. The
 * decoded record only prefills the composer. The user still has to save.
 */

const NSID_RE = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+){2,}$/;
const MAX_DECODED = 200_000;

export interface ComposeIntent {
  collection?: string;
  rkey?: string;
  record?: unknown;
}

function base64UrlToBytes(value: string): Uint8Array | null {
  try {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function inflate(bytes: Uint8Array): Promise<string | null> {
  if (typeof DecompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes.buffer as ArrayBuffer])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    // Check the cap while inflating so a decompression bomb is stopped
    // mid-stream instead of after it is fully buffered.
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DECODED) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder().decode(out);
  } catch {
    return null;
  }
}

/** Decode a #record= payload in any of at.new's three forms. */
export async function decodeRecordPayload(payload: string): Promise<unknown | null> {
  let json: string | null = null;
  if (payload.startsWith("dfl:")) {
    const bytes = base64UrlToBytes(payload.slice(4));
    json = bytes ? await inflate(bytes) : null;
  } else if (payload.startsWith("b64:")) {
    const bytes = base64UrlToBytes(payload.slice(4));
    json = bytes ? new TextDecoder().decode(bytes) : null;
  } else {
    try {
      json = decodeURIComponent(payload);
    } catch {
      json = payload;
    }
  }
  if (!json || json.length > MAX_DECODED) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

/** Parse the current location's compose intent, if any. */
export async function parseComposeIntent(
  search: string,
  hash: string,
): Promise<ComposeIntent | null> {
  const params = new URLSearchParams(search);
  const intent: ComposeIntent = {};

  const collection = params.get("collection") ?? params.get("type");
  if (collection && NSID_RE.test(collection)) intent.collection = collection;
  const rkey = params.get("rkey");
  if (rkey) intent.rkey = rkey;

  const inline = params.get("record");
  if (inline) {
    try {
      const parsed: unknown = JSON.parse(inline);
      if (typeof parsed === "object" && parsed !== null) intent.record = parsed;
    } catch {
      // malformed inline record: ignore
    }
  }
  const fragment = hash.startsWith("#") ? hash.slice(1) : hash;
  if (fragment.startsWith("record=")) {
    const decoded = await decodeRecordPayload(fragment.slice("record=".length));
    if (decoded) intent.record = decoded;
  }

  // $type in the record can supply the collection.
  if (!intent.collection && typeof intent.record === "object" && intent.record) {
    const t = (intent.record as Record<string, unknown>).$type;
    if (typeof t === "string" && NSID_RE.test(t)) intent.collection = t;
  }

  return intent.collection || intent.record ? intent : null;
}
