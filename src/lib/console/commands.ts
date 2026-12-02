/**
 * Pure helpers for the Console: line parsing, path resolution for cd and ls,
 * and output formatting. No network calls. The executor in ./run.ts uses them.
 */

import { formatSpaceUri, parseAtIdentifier } from "@/lib/spaces/uri";
import type { NormalizedSpaceConfig } from "@/lib/spaces/config";

// ---- the parsed line -------------------------------------------------------

export interface ParsedLine {
  name: string;
  args: string[];
  /** `--read-only` is `{ "read-only": true }`; `--limit=5` is `{ limit: "5" }`. */
  flags: Record<string, string | true>;
  /** Text after an unquoted `|`. Only output lines containing it are shown. */
  filter?: string;
}

/**
 * Split a line into words, handling double and single quotes and backslash
 * escapes. `--name` and `--name=value` become flags. An unquoted `|` ends the
 * command and starts the output filter.
 */
export function parseLine(line: string): ParsedLine {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  let filter: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        cur += line[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      cur += line[++i];
      inWord = true;
      continue;
    }
    if (ch === "|") {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
      filter = line.slice(i + 1).trim();
      break;
    }
    if (/\s/.test(ch)) {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
      continue;
    }
    cur += ch;
    inWord = true;
  }
  if (inWord) words.push(cur);

  const [name = "", ...rest] = words;
  const args: string[] = [];
  const flags: Record<string, string | true> = {};
  for (const w of rest) {
    if (w.startsWith("--") && w.length > 2) {
      const eq = w.indexOf("=");
      if (eq === -1) flags[w.slice(2)] = true;
      else flags[w.slice(2, eq)] = w.slice(eq + 1);
    } else {
      args.push(w);
    }
  }
  return { name: name.toLowerCase(), args, flags, ...(filter ? { filter } : {}) };
}

// ---- where you are ---------------------------------------------------------

/** Root (no space), a space, or a collection inside a space. */
export interface ConsoleLocation {
  space: string | null;
  collection: string | null;
}

export const ROOT: ConsoleLocation = { space: null, collection: null };

/** The user's DID and home space, for resolving paths. */
export interface Whose {
  did: string;
  home: string;
}

// A collection NSID: at least three dotted segments.
const NSID_RE = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+){2,}$/;
const KEY_RE = /^(?!\.{1,2}$)[A-Za-z0-9._~:@!$&'()*+,;=%-]{1,512}$/;

export function isNsid(s: string): boolean {
  return NSID_RE.test(s);
}

/** `type/key` as a space URI under the user's DID, or null if it isn't that shape. */
export function ownSpaceFromShorthand(s: string, did: string): string | null {
  const parts = s.split("/");
  if (parts.length !== 2) return null;
  const [type, key] = parts;
  if (!NSID_RE.test(type) || !KEY_RE.test(key)) return null;
  return formatSpaceUri(did, type, key);
}

// A handle (dotted host) or a DID, as the owner segment of a path.
const OWNER_RE = /^(did:[a-z]+:[A-Za-z0-9._:%-]+|[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+)$/;

/**
 * A space URI from a path: `type/key` for your own, `owner/type/key` for
 * anyone's (owner is a handle or DID). The owner is kept as written. The
 * executor resolves handles before use.
 */
export function spaceFromPath(s: string, did: string): string | null {
  const own = ownSpaceFromShorthand(s, did);
  if (own) return own;
  const parts = s.split("/");
  if (parts.length !== 3) return null;
  const [owner, type, key] = parts;
  if (!OWNER_RE.test(owner) || !NSID_RE.test(type) || !KEY_RE.test(key)) return null;
  return formatSpaceUri(owner, type, key);
}

export type Resolved =
  | { ok: true; loc: ConsoleLocation }
  | { ok: false; error: string };

/**
 * Resolve a cd or ls target against the current location. Accepts `~`
 * (home), `..`, `/`, a space URI, `type/key` under your own DID, and a
 * collection NSID when inside a space.
 */
export function resolveLocation(
  loc: ConsoleLocation,
  target: string | undefined,
  whose: Whose,
): Resolved {
  const t = (target ?? "").trim();
  // Empty or / goes to the top (your spaces). ~ is the home space.
  if (t === "" || t === "/") return { ok: true, loc: ROOT };
  if (t === "~") return { ok: true, loc: { space: whose.home, collection: null } };
  if (t === ".") return { ok: true, loc };
  if (t === "..") {
    if (loc.collection) return { ok: true, loc: { space: loc.space, collection: null } };
    return { ok: true, loc: ROOT };
  }
  if (t.startsWith("at:")) {
    const p = parseAtIdentifier(t);
    if (p.kind === "space") return { ok: true, loc: { space: p.uri, collection: null } };
    if (p.kind === "space-record") {
      return { ok: true, loc: { space: p.space, collection: p.collection } };
    }
    if (p.kind === "invalid") return { ok: false, error: `Not a space URI. ${p.reason}` };
    return { ok: false, error: "Not a space URI. Use at:space/did/type/key." };
  }
  const byPath = spaceFromPath(t, whose.did);
  if (byPath) return { ok: true, loc: { space: byPath, collection: null } };
  if (loc.space && NSID_RE.test(t)) {
    return { ok: true, loc: { space: loc.space, collection: t } };
  }
  if (loc.space) {
    return { ok: false, error: `No folder named ${t}.` };
  }
  return { ok: false, error: `No space at ${t}.` };
}

/**
 * The full path of a location, in a form cd accepts: `/`, `~`, `type/key` for
 * your own spaces, `owner/type/key` for others (handle if known, else DID),
 * plus `/folder` inside a folder.
 */
export function locationLabel(
  loc: ConsoleLocation,
  whose: Whose,
  ownerNames: Record<string, string> = {},
): string {
  if (!loc.space) return "/";
  let head: string;
  if (loc.space === whose.home) {
    head = "~";
  } else {
    const p = parseAtIdentifier(loc.space);
    if (p.kind !== "space") head = loc.space;
    else if (p.authority.raw === whose.did) head = `${p.spaceType}/${p.skey}`;
    else head = `${ownerNames[p.authority.raw] ?? p.authority.raw}/${p.spaceType}/${p.skey}`;
  }
  return loc.collection ? `${head}/${loc.collection}` : head;
}

/**
 * The short location shown in the prompt. Types and folders use the last
 * segment of their NSID. Owner and key are shown in full; the prompt wraps.
 * The window title and pwd show the full path.
 */
export function promptLabel(loc: ConsoleLocation, whose: Whose, ownerNames: Record<string, string> = {}): string {
  if (!loc.space) return "/";
  if (loc.space === whose.home) return loc.collection ? `~/${lastSegment(loc.collection)}` : "~";
  const p = parseAtIdentifier(loc.space);
  const key = p.kind === "space" ? p.skey : loc.space;
  const mine = p.kind === "space" && p.authority.raw === whose.did;
  // Your own spaces show the type's last segment. Others' spaces show
  // `owner:key` so the prompt always shows whose space it is.
  const owner = p.kind === "space" ? (ownerNames[p.authority.raw] ?? p.authority.raw) : "?";
  // Inside a folder, drop the type and show key/folder.
  const head = mine
    ? loc.collection
      ? key
      : `${lastSegment(p.spaceType)}/${key}`
    : `${owner}:${key}`;
  return loc.collection ? `${head}/${lastSegment(loc.collection)}` : head;
}

function lastSegment(nsid: string): string {
  const i = nsid.lastIndexOf(".");
  return i === -1 ? nsid : nsid.slice(i + 1);
}

/** The command a typo was probably meant as, or null. */
export function suggestCommand(name: string): string | null {
  // Long input is not a typo.
  if (name.length > 24) return null;
  const n = name.toLowerCase();
  const byPrefix = COMMAND_NAMES.find((c) => c.startsWith(n) || n.startsWith(c));
  if (byPrefix && Math.abs(byPrefix.length - n.length) <= 2) return byPrefix;
  let best: string | null = null;
  let bestD = 3;
  for (const c of COMMAND_NAMES) {
    const d = editDistance(n, c);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

// ---- shaping output --------------------------------------------------------

export interface OutLine {
  text: string;
  kind?: "error" | "muted" | "input";
}

export const MAX_LINES = 500;

/** Keep only lines containing the filter text (case-insensitive). */
export function filterLines(lines: string[], filter: string | undefined): string[] {
  if (!filter) return lines;
  const f = filter.toLowerCase();
  return lines.filter((l) => l.toLowerCase().includes(f));
}

/** Cut a long output at MAX_LINES with a count of what was left out. */
export function capLines(lines: string[], max = MAX_LINES): string[] {
  if (lines.length <= max) return lines;
  const more = lines.length - max;
  return [...lines.slice(0, max), `${more} more lines. Add | text to filter.`];
}

/** Left-align columns with two spaces between them. */
export function columns(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i])))
      .join("  ")
      .trimEnd(),
  );
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A blob ref in either shape: `{ $type: "blob", ref: { $link }, mimeType, size }` or the older `{ cid, mimeType }`. */
function blobMarker(v: Record<string, unknown>): string | null {
  const ref = v.ref;
  const link = isRecord(ref) && typeof ref.$link === "string" ? ref.$link : null;
  if (v.$type === "blob" && link) {
    const mime = typeof v.mimeType === "string" ? v.mimeType : "?";
    const size = typeof v.size === "number" ? formatSize(v.size) : "?";
    return `[blob ${mime} ${size} ${link}]`;
  }
  if (typeof v.cid === "string" && typeof v.mimeType === "string" && Object.keys(v).length <= 3) {
    return `[blob ${v.mimeType} ? ${v.cid}]`;
  }
  return null;
}

/** The value with every blob ref replaced by its marker string. */
export function withBlobMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withBlobMarkers);
  if (!isRecord(value)) return value;
  const marker = blobMarker(value);
  if (marker) return marker;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = withBlobMarkers(v);
  return out;
}

/** Pretty-printed record JSON, blobs shown as `[blob mime size cid]`. */
export function formatRecord(value: unknown): string[] {
  return JSON.stringify(withBlobMarkers(value), null, 2).split("\n");
}

const POLICY_WORDS: Record<string, string> = {
  "only-me": "owner only",
  public: "public",
  "member-list": "member list",
  "managing-app": "managing app",
  unknown: "unknown",
};

const KIND_WORDS: Record<string, string> = {
  personal: "personalspace",
  member: "memberspace",
  managed: "managedspace",
  unknown: "unknown",
};

/** The `space` command's lines from a normalized config. */
export function describeLines(space: string, config: NormalizedSpaceConfig): string[] {
  const rows: string[][] = [
    ["space", space],
    ["policy", KIND_WORDS[config.kind] ?? config.kind],
    ["read policy", POLICY_WORDS[config.policy] ?? config.policy],
    ["write policy", POLICY_WORDS[config.writePolicy] ?? config.writePolicy],
  ];
  if (config.kind === "member") {
    const n = config.allowedApps?.length ?? 0;
    rows.push(["app access", config.allowedApps ? `allow list (${n} ${n === 1 ? "client" : "clients"})` : "open"]);
  }
  if (config.managingApp) rows.push(["managing app", config.managingApp]);
  return columns(rows);
}

/** `read write`, `read`, `write`, or `none`. */
export function accessWords(m: { read: boolean; write: boolean }): string {
  const w = [m.read ? "read" : null, m.write ? "write" : null].filter(Boolean);
  return w.length ? w.join(" ") : "none";
}

export const COMMAND_NAMES = [
  "help",
  "clear",
  "whoami",
  "pwd",
  "ls",
  "cd",
  "cat",
  "info",
  "members",
  "rm",
  "open",
] as const;

/** Usage, description and examples for each command. */
const HELP: Record<string, { use: string; what: string; examples: string[] }> = {
  ls: { use: "ls [path]", what: "list spaces, folders or records", examples: ["ls", "ls computer.spaces.note", "ls | alice"] },
  cd: {
    use: "cd [path]",
    what: "go to a space or folder",
    examples: ["cd", "cd ~", "cd ..", "cd computer.spaces.note", "cd alice.test/computer.spaces.folder/photos"],
  },
  pwd: { use: "pwd", what: "show the current path and URI", examples: ["pwd"] },
  cat: {
    use: "cat <record>",
    what: "show a record as JSON",
    examples: ["cat 3lx2abc", "cat at:space/owner/type/key/author/collection/rkey"],
  },
  info: { use: "info", what: "show this space's settings", examples: ["info"] },
  members: {
    use: "members",
    what: "list members (owner only)",
    examples: ["members", "members add alice.test", "members add alice.test read-only", "members remove alice.test"],
  },
  rm: { use: "rm <record>", what: "delete one of your records", examples: ["rm 3lx2abc"] },
  open: { use: "open [path]", what: "open in a window", examples: ["open", "open ~", "open 3lx2abc"] },
  whoami: { use: "whoami", what: "show your handle, DID and PDS", examples: ["whoami"] },
  clear: { use: "clear", what: "clear the screen (ctrl-L)", examples: ["clear"] },
  help: { use: "help [command]", what: "show help", examples: ["help", "help members"] },
  space: { use: "space", what: "same as info", examples: ["space"] },
};

export function helpLines(command?: string): string[] {
  const one = command ? HELP[command.toLowerCase()] : undefined;
  if (command && !one) return [`No command ${command}. Type help for the list.`];
  if (one) {
    return [...columns([[one.use, one.what]]), "", "Examples", ...one.examples.map((e) => `  ${e}`)];
  }
  const rows = (list: string[][]) => columns(list).map((l) => `  ${l}`);
  const cmd = (name: string) => [HELP[name].use, HELP[name].what];
  return [
    "Commands",
    ...rows([
      cmd("ls"),
      cmd("cd"),
      cmd("pwd"),
      cmd("cat"),
      cmd("info"),
      cmd("members"),
      ["members add <handle> [read-only]", "add a member"],
      ["members remove <handle>", "remove a member"],
      cmd("rm"),
      cmd("open"),
      cmd("whoami"),
      cmd("clear"),
      cmd("help"),
    ]),
    "",
    "Paths",
    ...rows([
      ["/", "all your spaces"],
      ["~", "your home space"],
      ["..", "up one level"],
      ["alice.test/<type>/<key>", "someone else's space"],
      ["at://...", "any URI"],
    ]),
    "",
    "Add | text to filter output: ls | alice",
    "Tab completes. Up arrow recalls earlier commands.",
  ];
}

/**
 * Complete a prefix against candidates. With several matches, returns their
 * shared prefix. Duplicates are dropped, since a host can list a space twice.
 */
export function complete(prefix: string, candidates: string[]): { text: string; matches: string[] } {
  const matches = [...new Set(candidates.filter((c) => c.startsWith(prefix)))];
  if (matches.length === 0) return { text: prefix, matches };
  if (matches.length === 1) return { text: matches[0], matches };
  let common = matches[0];
  for (const m of matches.slice(1)) {
    let i = 0;
    while (i < common.length && i < m.length && common[i] === m[i]) i++;
    common = common.slice(0, i);
  }
  return { text: common.length >= prefix.length ? common : prefix, matches };
}
