/**
 * XRPC error handling and the spaces error types.
 *
 * Error names come from the com.atproto.space lexicons. Which errors mean
 * "absent" and which mean "exists but denied" follows those lexicons' docs.
 */

export class XrpcError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    message?: string,
  ) {
    super(message ?? error);
    this.name = "XrpcError";
  }
}

/**
 * An error written by this app for the user, such as "Give it a name.".
 * The error line shows this message directly, while a host's message goes
 * under details. Extends XrpcError so existing checks still match.
 */
export class Refusal extends XrpcError {
  constructor(message: string, status = 400, error = "InvalidRequest") {
    super(status, error, message);
    this.name = "Refusal";
  }
}

/**
 * A save refused because the record changed after the editor read it. The
 * editor keeps the draft, and its discard button loads the saved version.
 * `noun` is what the editor calls the record, such as "task".
 */
export function changedElsewhere(noun: string): Refusal {
  return new Refusal(`This ${noun} changed elsewhere. Copy your edits, then discard them.`, 409, "RecordChanged");
}

/** The same, for a record that was deleted after the editor read it. */
export function deletedElsewhere(noun: string): Refusal {
  return new Refusal(`This ${noun} was deleted elsewhere. Copy your edits, then discard them.`, 409, "RecordDeleted");
}

/** Max bytes of one JSON response from an untrusted host. */
export const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** Max bytes of an error body from an untrusted host. */
export const MAX_ERROR_BYTES = 256 * 1024;

const tooLarge = () => new XrpcError(413, "ResponseTooLarge", "The server response was too large.");

/**
 * Read the body as text, up to max bytes. Fails immediately if
 * Content-Length is over the limit, or mid-stream (cancelling the rest) if
 * the host sends more than declared or declares nothing. onBytes gets the
 * size read.
 */
export async function readTextBounded(res: Response, max: number, onBytes?: (n: number) => void): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (res.headers.get("content-length") !== null && Number.isFinite(declared) && declared > max) {
    void res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) {
    const text = await res.text();
    const size = new TextEncoder().encode(text).length;
    if (size > max) throw tooLarge();
    onBytes?.(size);
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > max) {
      void reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  onBytes?.(seen);
  const all = new Uint8Array(seen);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** readTextBounded, then JSON.parse. */
export async function readJsonBounded(res: Response, max: number, onBytes?: (n: number) => void): Promise<unknown> {
  return JSON.parse(await readTextBounded(res, max, onBytes));
}

/**
 * Parse an error body and throw a typed XrpcError.
 *
 * 5xx messages include the host, the method and the space (if any). A
 * window may read from several hosts, and "Internal Server Error" alone
 * doesn't say which one failed.
 */
export async function throwXrpcError(res: Response): Promise<never> {
  let error = res.status >= 500 ? "UpstreamFailure" : "InvalidRequest";
  let message: string | undefined;
  try {
    const body = (await readJsonBounded(res, MAX_ERROR_BYTES)) as { error?: string; message?: string };
    if (typeof body.error === "string") error = body.error;
    if (typeof body.message === "string") message = body.message;
  } catch {
    // non-JSON body; keep defaults
  }
  if (res.status >= 500) message = describeHostFailure(res.url, res.status, message);
  throw new XrpcError(res.status, error, message);
}

/**
 * Format "host failed on method for space: detail (HTTP 500)". The method
 * is the full NSID, since two namespaces can share a final name. The URL
 * may be missing (in mocks) or relative. Any part that can't be read is
 * left out.
 */
export function describeHostFailure(url: string, status: number, detail?: string): string {
  let host = "";
  let method = "";
  let space = "";
  try {
    const u = new URL(url);
    host = u.hostname;
    const m = /\/xrpc\/([^/?]+)/.exec(u.pathname);
    if (m) method = m[1];
    space = u.searchParams.get("space") ?? "";
  } catch {
    // no usable URL
  }
  const what = [host || "The host", method ? `failed on ${method}` : "failed", space ? `for ${space}` : ""]
    .filter(Boolean)
    .join(" ");
  const why = detail?.trim() ? `${detail.trim()} (HTTP ${status})` : `HTTP ${status}`;
  return `${what}: ${why}`;
}

/**
 * True only when the host names the record as missing. A bare 404 can also
 * mean the method doesn't exist.
 */
export function isRecordGone(e: unknown): boolean {
  return e instanceof XrpcError && (e.error === "RecordNotFound" || /could not locate record/i.test(e.message));
}

/**
 * The record doesn't exist. Hosts report this as a 404, or as a 400 with
 * RecordNotFound ("Could not locate record") like the reference PDS.
 */
export function isRecordNotFound(e: unknown): boolean {
  return (
    e instanceof XrpcError &&
    (e.status === 404 ||
      e.error === "RecordNotFound" ||
      e.error === "NotFound" ||
      /could not locate record/i.test(e.message))
  );
}

export function isSpaceNotFound(e: unknown): boolean {
  return e instanceof XrpcError && e.error === "SpaceNotFound";
}

export function isSpaceDeleted(e: unknown): boolean {
  return e instanceof XrpcError && e.error === "SpaceDeleted";
}

/** The space exists but this user or app was denied access. */
export function isAccessDenied(e: unknown): boolean {
  return (
    e instanceof XrpcError &&
    (e.error === "NotAuthorized" ||
      e.error === "AccountNotAuthorized" ||
      e.error === "ClientNotAuthorized" ||
      e.error === "AppNotAuthorized" ||
      e.error === "AttestationRequired")
  );
}

/** The space was deleted or never existed. */
export function isSpaceAbsent(e: unknown): boolean {
  return isSpaceNotFound(e) || isSpaceDeleted(e);
}

/** The host reported that the space, or my repo in it, doesn't exist. */
export function isRepoAbsent(e: unknown): boolean {
  return isSpaceAbsent(e) || (e instanceof XrpcError && e.error === "RepoNotFound");
}
