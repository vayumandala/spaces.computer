/**
 * Space credentials use HTTP signatures. The OAuth session uses DPoP. The
 * credential request (authorizeSpaceSync) is unsigned. Its body carries the
 * delegation token and the key the credential binds to. It also carries the
 * syncer's registration once the syncer's token for the space is stored.
 */
import { createSpaceSigHeaders, decodeJwtPayload, generateSpaceKey, type SpaceSigningKey } from "./signature";
import { MAX_ERROR_BYTES, readJsonBounded, throwXrpcError, XrpcError } from "./errors";
import { kemKeyFor, macTypeFor, verifyMacResponse, wantMac, WANT_MAC_HEADER } from "./mac";
import type { Encapsulation } from "@atproto/space";
import { resolveIdentity } from "@/lib/identity/resolve";
import { parseAtIdentifier } from "./uri";
import { SYNCER_HOST } from "@/lib/site";

export type SessionFetch = (pathname: string, init?: RequestInit) => Promise<Response>;
interface CredentialMaterial { token: string; key: SpaceSigningKey; expiresAt: number }
const MINT_TIMEOUT_MS = 15_000;
const SCHEME = "Atproto-Space-Credential";
const EXPIRY_MARGIN_MS = 60_000;
/**
 * Shortest accepted lifetime. Credentials are renewed a margin before they
 * expire, so a shorter one would be renewed on every use and the live
 * stream would reconnect each time.
 */
const MIN_LIFETIME_S = 120;
const REPO_METHODS = new Set([
  "com.atproto.space.getRecord", "com.atproto.space.listRecords",
  "com.atproto.space.listRepoOps", "com.atproto.space.getLatestCommit",
  "com.atproto.space.getRepo", "com.atproto.space.listBlobs", "com.atproto.space.getBlob",
]);
const AUTHORITY_METHODS = new Set(["com.atproto.space.getSpace", "com.atproto.space.listWriters"]);

// ---- the syncer's notify tokens --------------------------------------------------

const NOTIFY_ENDPOINT = `https://${SYNCER_HOST}`;
const TOKENS_KEY = "os-notify-tokens";
/** space uri -> the syncer's token for it. Shared across accounts. */
const notifyTokens = new Map<string, string>();
let tokensLoaded = false;

/** Storage can throw (private mode, full quota). Losing it means getting the tokens from the syncer again. */
function loadNotifyTokens() {
  if (tokensLoaded) return;
  tokensLoaded = true;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(TOKENS_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    for (const [space, token] of Object.entries(parsed)) {
      if (typeof token === "string" && token) notifyTokens.set(space, token);
    }
  } catch {
    // unreadable or unavailable storage: start empty
  }
}

/**
 * Store the syncer's tokens. Returns the spaces whose token is new, since
 * their credentials were minted without a registration.
 */
export function rememberNotifyTokens(tokens: Record<string, unknown>): string[] {
  loadNotifyTokens();
  const fresh: string[] = [];
  for (const [space, token] of Object.entries(tokens)) {
    if (typeof token !== "string" || !token || token.length > 512 || notifyTokens.get(space) === token) continue;
    notifyTokens.set(space, token);
    fresh.push(space);
  }
  if (fresh.length > 0) {
    try {
      localStorage.setItem(TOKENS_KEY, JSON.stringify(Object.fromEntries(notifyTokens)));
    } catch {
      // storage unavailable: the in-memory copy still works for this session
    }
  }
  return fresh;
}

/** Clear all syncer tokens, in memory and in storage. */
export function clearNotifyTokens(): void {
  tokensLoaded = true;
  notifyTokens.clear();
  try {
    localStorage.removeItem(TOKENS_KEY);
  } catch {
    // storage unavailable: nothing stored
  }
}

function notifyFor(space: string): { endpoint: string; token: string } | undefined {
  loadNotifyTokens();
  const token = notifyTokens.get(space);
  return token ? { endpoint: NOTIFY_ENDPOINT, token } : undefined;
}

function bareDid(value: string): `did:${string}:${string}` {
  const parsed = parseAtIdentifier(`at://${value}`);
  if (parsed.kind !== "at-uri" || !parsed.authority.isDid || parsed.authority.raw !== value || parsed.collection) {
    throw new XrpcError(400, "InvalidRequest", "A space request requires a bare audience DID");
  }
  return value as `did:${string}:${string}`;
}

/**
 * Reject unusable lifetime metadata instead of guessing a cache lifetime.
 * The lifetime counts from receipt on the local clock. The host and relay
 * check freshness with their own clocks, so a skewed browser clock
 * shouldn't block minting or mistime renewal.
 */
function credentialExpiry(token: string): number {
  const p = decodeJwtPayload(token);
  if (!p || typeof p.iat !== "number" || !Number.isFinite(p.iat) ||
      typeof p.exp !== "number" || !Number.isFinite(p.exp) ||
      p.exp - p.iat < MIN_LIFETIME_S || p.exp - p.iat > 3600 ||
      typeof p.jti !== "string" || p.jti.length === 0) {
    throw new XrpcError(502, "InvalidResponse", "The host returned an invalid space credential lifetime");
  }
  return Date.now() + (p.exp - p.iat) * 1000;
}

/** Window for limiting how often one host's "revoked" response is trusted. */
const REVOCATION_WINDOW_MS = 10 * 60_000;
/** Credentials one host may revoke per window: the refused one and its refused replacement. */
const MAX_RETIRED_PER_WINDOW = 2;

export class SpaceCredential {
  private refreshing: Promise<void> | null = null;
  private revokedToken: string | null = null;
  /**
   * Per host: when its revocation window began, and how many current
   * credentials it has revoked in it. A real revocation is fixed by one new
   * credential (two if the replacement is refused too, so it isn't used for
   * proofs). Past that within REVOCATION_WINDOW_MS the host is ignored.
   * Otherwise every read of its repo could trigger a new mint forever.
   */
  private readonly revokers = new Map<string, { at: number; retired: number }>();
  constructor(
    private material: CredentialMaterial,
    private readonly space: string,
    private readonly authorityDid: string,
    private readonly remint: () => Promise<CredentialMaterial>,
    private readonly assertActive: () => void,
  ) {}
  get token() { return this.material.token; }
  get key() { return this.material.key; }
  get expiresAt() { return this.material.expiresAt; }
  get payload(): Record<string, unknown> | null { return decodeJwtPayload(this.token); }

  /** Concurrent expiry/revocation retries share one fresh key and exchange. */
  private async refresh(rejectedToken?: string): Promise<void> {
    this.assertActive();
    if (rejectedToken !== undefined && rejectedToken !== this.token) return;
    if (!this.refreshing) {
      const pending = this.remint().then((material) => {
        this.assertActive();
        this.material = material;
        this.revokedToken = null;
      });
      this.refreshing = pending;
      void pending.finally(() => {
        if (this.refreshing === pending) this.refreshing = null;
      }).catch(() => {});
    }
    await this.refreshing;
  }
  async ensureFresh(): Promise<void> {
    this.assertActive();
    if (this.revokedToken === this.token || this.expiresAt - EXPIRY_MARGIN_MS <= Date.now()) await this.refresh();
  }

  /** Build a syncer proof with the credential and signature from the same mint. */
  async proofFor(audience: string): Promise<{ credential: string; headers: Record<string, string>; expiresAt: number }> {
    const did = bareDid(audience);
    await this.ensureFresh();
    const material = this.material;
    const { headers } = await createSpaceSigHeaders({
      authorization: `${SCHEME} ${material.token}`, audience: did, keypair: material.key,
    });
    this.assertActive();
    return { credential: material.token, headers, expiresAt: material.expiresAt };
  }

  /** The audience is the operation's DID, not the destination hostname. */
  private audienceFor(url: URL, init?: RequestInit): string {
    const method = url.pathname.replace(/^\/xrpc\//, "");
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { /* rejected below */ }
    }
    if ((url.searchParams.get("space") ?? body?.space) !== this.space) {
      throw new XrpcError(400, "InvalidRequest", "The request does not match this space credential");
    }
    if (REPO_METHODS.has(method)) return bareDid(url.searchParams.get("repo") ?? "");
    if (AUTHORITY_METHODS.has(method)) return bareDid(this.authorityDid);
    throw new XrpcError(400, "InvalidRequest", "This method cannot use a space credential");
  }

  /**
   * Refresh before use. A revoked credential gets one re-mint and retry.
   * Commits and records come back with a MAC keyed to this request. If it
   * fails, the request is retried with a freshly resolved writer key, since
   * the writer may have rotated it. A second failure is an error.
   */
  fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const audience = bareDid(this.audienceFor(url, init));
    const macType = macTypeFor(url.pathname.replace(/^\/xrpc\//, ""));
    // The read's signal only ends this wait. A renewal in progress continues for other callers.
    await (init?.signal ? abortable(this.ensureFresh(), init.signal) : this.ensureFresh());
    const send = async (freshKemKey = false) => {
      const material = this.material;
      const headers = new Headers(init?.headers);
      headers.delete("dpop");
      const { headers: signed } = await createSpaceSigHeaders({
        authorization: `${SCHEME} ${material.token}`, audience, keypair: material.key,
      });
      for (const [name, value] of Object.entries(signed)) headers.set(name, value);
      let encapsulation: Encapsulation | null = null;
      if (macType) {
        const want = await wantMac(macType, await kemKeyFor(audience, freshKemKey));
        headers.set(WANT_MAC_HEADER, want.header);
        encapsulation = want.encapsulation;
      }
      this.assertActive();
      return { token: material.token, encapsulation, response: await fetch(url, { ...init, headers, redirect: "error" }) };
    };
    const verified = async (sent: Awaited<ReturnType<typeof send>>): Promise<Response> => {
      if (!macType || !sent.encapsulation) return sent.response;
      if (await verifyMacResponse(sent.response, url, macType, sent.encapsulation)) return sent.response;
      void sent.response.body?.cancel().catch(() => {});
      // An aborted read isn't a key problem, so don't re-resolve the writer.
      init?.signal?.throwIfAborted();
      const again = await send(true);
      // Record a revocation here so the next read re-mints.
      if (await rejected(again)) return again.response;
      if (await verifyMacResponse(again.response, url, macType, again.encapsulation!)) return again.response;
      void again.response.body?.cancel().catch(() => {});
      throw new XrpcError(502, "InvalidSpaceMac", `Couldn't verify the response from the host of ${audience}`);
    };
    const saysRevoked = async (response: Response) => {
      if (response.ok) return false;
      const error = await readJsonBounded(response.clone(), MAX_ERROR_BYTES).catch(() => null) as { error?: string } | null;
      return error?.error === "CredentialRevoked";
    };
    /**
     * Whether a "revoked" response means retrying with a newer credential.
     * Only a refusal of the current credential revokes it, up to
     * MAX_RETIRED_PER_WINDOW per host per window. A refusal of an already
     * replaced credential (a read that raced the renewal) revokes nothing
     * and is retried with the current one.
     */
    const rejected = async ({ token, response }: { token: string; response: Response }) => {
      if (!(await saysRevoked(response))) return false;
      if (this.token !== token) return true;
      // Already revoked by a concurrent read. Wait on the same renewal without counting it again.
      if (this.revokedToken === token) return true;
      const now = Date.now();
      let held = this.revokers.get(audience);
      if (!held || now - held.at >= REVOCATION_WINDOW_MS) {
        held = { at: now, retired: 0 };
        this.revokers.set(audience, held);
      }
      if (held.retired >= MAX_RETIRED_PER_WINDOW) return false;
      held.retired += 1;
      this.revokedToken = token;
      return true;
    };
    const first = await send();
    if (await rejected(first)) {
      await (init?.signal ? abortable(this.refresh(first.token), init.signal) : this.refresh(first.token));
      const retry = await send();
      // If the replacement is refused too, revoke it (within the limit) so proofs don't use it.
      await rejected(retry);
      return verified(retry);
    }
    return verified(first);
  };
}

async function getDelegationToken(pdsFetch: SessionFetch, space: string): Promise<string> {
  const res = await pdsFetch(
    `/xrpc/com.atproto.space.getDelegationToken?space=${encodeURIComponent(space)}`,
    { headers: { accept: "application/json" }, signal: AbortSignal.timeout(MINT_TIMEOUT_MS) },
  );
  if (!res.ok) await throwXrpcError(res);
  const body = await readJsonBounded(res, MAX_ERROR_BYTES) as { token?: string };
  if (typeof body.token !== "string" || !body.token) throw new XrpcError(502, "InvalidResponse", "No delegation token returned");
  return body.token;
}

export async function exchangeSpaceCredential(input: {
  spaceHost: string; delegationToken: string; space: string; key: SpaceSigningKey;
  notify?: { endpoint: string; token: string };
}): Promise<string> {
  const res = await fetch(new URL("/xrpc/com.atproto.space.authorizeSpaceSync", input.spaceHost), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      space: input.space,
      credentialKey: input.key.did(),
      delegationToken: input.delegationToken,
      ...(input.notify ? { notify: input.notify } : {}),
    }),
  });
  if (!res.ok) await throwXrpcError(res);
  const body = await readJsonBounded(res, MAX_ERROR_BYTES) as { credential?: string };
  if (typeof body.credential !== "string" || !body.credential) throw new XrpcError(502, "InvalidResponse", "No credential returned");
  return body.credential;
}

let generation = 0;
export async function mintSpaceCredential(pdsFetch: SessionFetch, space: string): Promise<SpaceCredential> {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space" && parsed.kind !== "space-record") {
    throw new XrpcError(400, "InvalidRequest", `Not a space URI: ${space}`);
  }
  const spaceUri = parsed.kind === "space" ? parsed.uri : parsed.space;
  const startedIn = generation;
  const assertActive = () => {
    if (generation !== startedIn) throw new XrpcError(401, "SessionExpired", "Sign in again");
  };
  const identity = await resolveIdentity(parsed.authority.raw);
  if (!identity?.spaceHost) throw new XrpcError(502, "ServiceNotResolvable", `No space host for ${parsed.authority.raw}`);
  const authorityDid = bareDid(identity.did);
  const remint = async (): Promise<CredentialMaterial> => {
    assertActive();
    const delegationToken = await getDelegationToken(pdsFetch, spaceUri);
    assertActive();
    const key = await generateSpaceKey();
    const notify = notifyFor(spaceUri);
    let token: string;
    try {
      token = await exchangeSpaceCredential({ spaceHost: identity.spaceHost!, delegationToken, space: spaceUri, key, notify });
    } catch (e) {
      // The syncer didn't confirm (it's down, or lost its secret). Reads
      // shouldn't depend on it, so retry without registering. Delegation
      // tokens are single use, so get a new one.
      if (!notify || !(e instanceof XrpcError && e.error === "RegistrationNotConfirmed")) throw e;
      assertActive();
      token = await exchangeSpaceCredential({
        spaceHost: identity.spaceHost!, delegationToken: await getDelegationToken(pdsFetch, spaceUri), space: spaceUri, key,
      });
    }
    assertActive();
    return { token, key, expiresAt: credentialExpiry(token) };
  };
  return new SpaceCredential(await remint(), spaceUri, authorityDid, remint, assertActive);
}

const cache = new Map<string, Promise<SpaceCredential>>();
/** When each cached credential was requested, which is how old the host's answer is. */
const askedAt = new Map<string, number>();
/** Cached credentials the host has returned. One still pending counts as fresh. */
const answered = new Set<string>();
/**
 * Wait for `work` until `signal` aborts. The work itself continues, since
 * other callers share it and one caller giving up shouldn't fail them.
 */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Concurrent callers share a credential holder, including its refresh work.
 * `signal`: stops this caller's wait, not the shared work.
 * `maxAgeMs`: re-request a credential older than this, so the host checks
 * access now. A cached credential may predate a removal from the space.
 */
export function getSpaceCredential(
  did: string,
  pdsFetch: SessionFetch,
  space: string,
  opts: { maxAgeMs?: number; signal?: AbortSignal } = {},
): Promise<SpaceCredential> {
  const work = loadSpaceCredential(did, pdsFetch, space, opts.maxAgeMs);
  return opts.signal ? abortable(work, opts.signal) : work;
}

async function loadSpaceCredential(
  did: string,
  pdsFetch: SessionFetch,
  space: string,
  maxAgeMs: number | undefined,
): Promise<SpaceCredential> {
  const opts = { maxAgeMs };
  const key = `${did}|${space}`;
  let pending = cache.get(key);
  if (pending && opts.maxAgeMs !== undefined && answered.has(key)) {
    const age = Date.now() - (askedAt.get(key) ?? 0);
    // Too old, any age when maxAgeMs is 0, or the clock went backwards.
    if (opts.maxAgeMs <= 0 || age > opts.maxAgeMs || age < 0) {
      cache.delete(key);
      pending = undefined;
    }
  }
  if (!pending) {
    pending = mintSpaceCredential(pdsFetch, space);
    cache.set(key, pending);
    askedAt.set(key, Date.now());
    answered.delete(key);
    const current = pending;
    void pending.then(
      () => {
        if (cache.get(key) === current) answered.add(key);
      },
      () => {
        if (cache.get(key) === current) {
          cache.delete(key);
          askedAt.delete(key);
        }
      },
    );
    return pending;
  }
  const credential = await pending;
  await credential.ensureFresh();
  return credential;
}
export function forgetSpaceCredential(did: string, space: string): void {
  cache.delete(`${did}|${space}`);
  askedAt.delete(`${did}|${space}`);
  answered.delete(`${did}|${space}`);
}
export function clearCredentialCache(): void { generation++; cache.clear(); askedAt.clear(); answered.clear(); }
export const __testing__ = { credentialExpiry };
