"use client";

/**
 * A terminal for the spaces API, with commands like ls and cat. It has one
 * log, one input line and a prompt showing the current location. Reads use
 * the same client calls as the desktop windows. Writes (members, rm) ask
 * for confirmation first.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useActiveSession } from "@/stores/auth";
import { useWindows, type OsWin } from "@/stores/windows";
import { useMySpaces, useResolvedHandles } from "@/lib/hooks/use-spaces";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { getSpaceCredential } from "@/lib/spaces/credential";
import { resolveIdentity } from "@/lib/identity/resolve";
import { XrpcError } from "@/lib/spaces/errors";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import {
  deleteSpaceRecord,
  describeSpace,
  getRecord,
  listMembers,
  listWriters,
  listSpaces,
  putMember,
  readRepoRecords,
} from "@/lib/spaces/client";
import { openRecordWithApp } from "@/lib/open-with";
import { homeSpaceUri } from "@/lib/spaces/home";
import { COMMAND_NAMES, complete, locationLabel, promptLabel, type OutLine } from "@/lib/console/commands";
import { INITIAL_STATE, run, type ConsoleContext, type ConsoleState, type OpenTarget } from "@/lib/console/run";
import { dropPendingRemoval, sendInvite } from "@/lib/spaces/live";
import { removePerson } from "@/lib/spaces/shared";
import { invitationKindOf } from "@/lib/spaces/invitations";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl } from "./registry";
import { failure } from "./error-line";
import { TerminalIcon } from "./icons";

const MAX_LOG = 2000;
const MAX_HISTORY = 200;

/** Log lines, plus how many old lines were dropped to stay under MAX_LOG. */
interface Log {
  lines: OutLine[];
  dropped: number;
}
const EMPTY_LOG: Log = { lines: [], dropped: 0 };

/**
 * Opens a target with the same file associations as the folder window: the
 * app for the user's own records in their home space, otherwise the record
 * window.
 */
function openOnDesktop(target: OpenTarget, me: string): void {
  const w = useWindows.getState();
  if (target.kind === "space") return w.openSpace(target.uri);
  if (target.kind === "folder") return w.openFolder(target.space, target.collection);
  const { space, author, collection, rkey, value } = target;
  openRecordWithApp(space, { author, collection, rkey, value, cid: null, rev: "" }, me);
}

const URI_RE = /at:(?:\/\/|space\/)[^\s"',;)\]}]+/g;

/** A log line. Each at:// URI in it is a link that opens on the desktop. */
function Line({ line, onUri }: { line: OutLine; onUri: (uri: string) => void }) {
  const color =
    line.kind === "error"
      ? "text-red"
      : line.kind === "muted"
        ? "text-faint"
        : line.kind === "input"
          ? "text-ink"
          : "text-ink-2";
  const parts: React.ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const m of line.text.matchAll(URI_RE)) {
    const start = m.index ?? 0;
    const uri = m[0];
    if (start > last) parts.push(line.text.slice(last, start));
    const parsed = parseAtIdentifier(uri);
    if (parsed.kind === "space" || parsed.kind === "space-record") {
      parts.push(
        <button
          key={i++}
          type="button"
          className="os-link cursor-pointer normal-case tracking-normal text-[inherit] leading-[inherit]"
          title="Open on the desktop"
          onClick={() => onUri(uri)}
        >
          {uri}
        </button>,
      );
    } else {
      parts.push(uri);
    }
    last = start + uri.length;
  }
  if (last < line.text.length) parts.push(line.text.slice(last));
  return <div className={`whitespace-pre-wrap break-all ${color}`}>{parts.length ? parts : " "}</div>;
}

export function ConsoleWindow({ win, front }: { win: OsWin; front: boolean }) {
  const close = useWindows((s) => s.close);
  const ui = useUi();
  const session = useActiveSession();
  const spaces = useMySpaces();
  // Handles of the owners of spaces you belong to, so Tab can complete the
  // owner/type/key paths that ls prints.
  const ownerDids = useMemo(() => {
    const out: string[] = [];
    for (const s of spaces.data ?? []) {
      const p = parseAtIdentifier(s.uri);
      if (p.kind === "space" && p.authority.raw !== session?.did && p.authority.raw.startsWith("did:")) {
        out.push(p.authority.raw);
      }
    }
    return out;
  }, [spaces.data, session?.did]);
  const owners = useResolvedHandles(ownerDids);

  const [log, setLog] = useState<Log>(EMPTY_LOG);
  const [state, setState] = useState<ConsoleState>(INITIAL_STATE);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  /** Ref copy of busy, for clicks during a running command. */
  const busyRef = useRef(false);
  useLayoutEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  const [history, setHistory] = useState<string[]>([]);
  /** Position in history for up/down. history.length is the line being typed. */
  const [histIdx, setHistIdx] = useState(0);
  const [held, setHeld] = useState("");

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);

  const whose = useMemo(
    () => (session ? { did: session.did, home: homeSpaceUri(session.did) } : null),
    [session],
  );

  const ctx = useMemo<ConsoleContext | null>(() => {
    if (!session) return null;
    const did = session.did;
    const sessionFetch = async () => {
      const f = await getSessionFetch(did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      return f;
    };
    return {
      did,
      handle: session.handle,
      host: session.pds ?? null,
      home: homeSpaceUri(did),
      sessionFetch,
      credentialFor: async (space) => {
        const cred = await getSpaceCredential(did, await sessionFetch(), space);
        return { fetch: cred.fetch };
      },
      resolve: async (actor, opts) => {
        const id = await resolveIdentity(actor, opts);
        return id ? { did: id.did, handle: id.handle, pds: id.pds, spaceHost: id.spaceHost } : null;
      },
      api: {
        listSpaces,
        describeSpace,
        listWriters,
        readRepoRecords,
        getRecord,
        listMembers,
        // Re-adding a member cancels any removal the syncer hasn't processed yet.
        putMember: async (f, input) => {
          await putMember(f, input);
          dropPendingRemoval(did, input.space, input.did);
        },
        deleteSpaceRecord,
      },
      openOnDesktop: (target) => openOnDesktop(target, did),
      // Skip home spaces, which Invites doesn't show.
      invite: async (to, space) => {
        if (invitationKindOf(space)) await sendInvite(did, to, space);
      },
      removePerson: (member, space) => removePerson(did, space, member),
    };
  }, [session]);

  const append = useCallback((lines: OutLine[]) => {
    setLog((l) => {
      const next = [...l.lines, ...lines];
      if (next.length <= MAX_LOG) return { lines: next, dropped: l.dropped };
      const over = next.length - MAX_LOG;
      return { lines: next.slice(over), dropped: l.dropped + over };
    });
  }, []);

  const prompt = whose ? `${promptLabel(state.loc, whose, owners.data ?? {})} $` : "$";

  const submit = useCallback(
    async (line: string) => {
      if (!ctx || !whose || busyRef.current) return;
      const label = promptLabel(stateRef.current.loc, whose, owners.data ?? {});
      const echo = stateRef.current.pending ? line : `${label} $ ${line}`;
      append([{ text: echo, kind: "input" }]);
      if (line.trim()) {
        setHistory((h) => {
          const next = h[h.length - 1] === line ? h : [...h, line];
          return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
        });
        // Reset the cursor here rather than in an effect, because repeating
        // the last line doesn't change history and the effect wouldn't run.
        setHistIdx(-1);
      }
      setBusy(true);
      try {
        const result = await run(stateRef.current, line, ctx);
        if (result.clear) setLog(EMPTY_LOG);
        else append(result.lines);
        setState(result.state);
      } catch (e) {
        // Log the failure and the error message, and keep the prompt usable.
        const { text, detail } = failure("Command failed.", e);
        append([
          { text, kind: "error" },
          ...(detail?.trim() ? [{ text: detail.trim(), kind: "muted" as const }] : []),
        ]);
      } finally {
        setBusy(false);
      }
    },
    [append, ctx, whose, owners.data],
  );

  // -1 means past the end of the current history.
  useEffect(() => {
    setHistIdx((i) => (i < 0 ? history.length : i));
  }, [history]);

  // Keep the log scrolled to the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log]);

  // The input is disabled while a command runs, which drops focus.
  // Refocus it when the command finishes.
  useEffect(() => {
    if (front && !busy) inputRef.current?.focus();
  }, [front, busy]);

  // Initial hint line.
  useEffect(() => {
    if (session) setLog({ lines: [{ text: "Type help for a list of commands.", kind: "muted" }], dropped: 0 });
    else setLog(EMPTY_LOG);
    setState(INITIAL_STATE);
  }, [session]);

  const completions = useCallback(
    (text: string): { text: string; matches: string[] } => {
      const words = text.split(/\s+/);
      const partial = words[words.length - 1] ?? "";
      if (words.length <= 1) return complete(partial, [...COMMAND_NAMES]);
      const loc = stateRef.current.loc;
      const cmd = words[0];
      // Complete paths for cd/ls/open and record keys for cat/rm/open.
      const takesPaths = ["cd", "ls", "open"].includes(cmd);
      const takesRecords = ["cat", "rm", "open"].includes(cmd);
      const candidates: string[] = takesPaths ? ["..", "~", "/"] : [];
      if (cmd === "members" && words.length === 2) candidates.push("add", "remove");
      if (cmd === "members" && words.length === 4) candidates.push("read-only");
      if (cmd === "help") candidates.push(...COMMAND_NAMES);
      if (whose && takesPaths) {
        for (const s of spaces.data ?? []) {
          const p = parseAtIdentifier(s.uri);
          if (p.kind !== "space") continue;
          if (s.uri === whose.home) continue;
          if (p.authority.raw === whose.did) {
            candidates.push(`${p.spaceType}/${p.skey}`);
          } else {
            const owner = owners.data?.[p.authority.raw] ?? p.authority.raw;
            candidates.push(`${owner}/${p.spaceType}/${p.skey}`);
          }
        }
      }
      // Inside a space, folder matches take priority over space paths.
      if (loc.space) {
        // In a folder, record keys from the last ls take priority.
        if (loc.collection && takesRecords) {
          const keys = complete(partial, stateRef.current.records);
          if (keys.matches.length > 0) {
            return { text: [...words.slice(0, -1), keys.text].join(" "), matches: keys.matches };
          }
        }
        if (takesPaths) {
          const folders = complete(partial, stateRef.current.collections);
          if (folders.matches.length > 0) {
            return { text: [...words.slice(0, -1), folders.text].join(" "), matches: folders.matches };
          }
        }
      }
      const done = complete(partial, candidates);
      return { text: [...words.slice(0, -1), done.text].join(" "), matches: done.matches };
    },
    [spaces.data, whose, owners.data],
  );

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (busy) return;
      const line = input;
      setInput("");
      setHeld("");
      void submit(line);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      const at = histIdx < 0 ? history.length : histIdx;
      if (at === 0) return;
      if (at === history.length) setHeld(input);
      const next = at - 1;
      setHistIdx(next);
      setInput(history[next]);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (histIdx < 0 || histIdx >= history.length) return;
      const next = histIdx + 1;
      setHistIdx(next);
      setInput(next === history.length ? held : history[next]);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const done = completions(input);
      setInput(done.text);
      // Print multiple matches to the log like a shell does: the typed line,
      // then one match per line.
      if (done.matches.length > 1) {
        append([
          { text: `${prompt} ${done.text}`, kind: "input" },
          ...done.matches.slice(0, 40).map((m) => ({ text: `  ${m}` })),
          ...(done.matches.length > 40 ? [{ text: `  ... ${done.matches.length - 40} more`, kind: "muted" as const }] : []),
        ]);
      }
      return;
    }
    if (e.key === "l" && e.ctrlKey) {
      e.preventDefault();
      setLog(EMPTY_LOG);
    }
  };

  // Wrap the full path in a span. A bare string in the title bar can't
  // shrink and would be clipped.
  const title =
    whose && state.loc.space ? (
      <span className="identifier min-w-0 text-[12.5px] font-semibold text-ink">
        {locationLabel(state.loc, whose, owners.data ?? {})}
      </span>
    ) : (
      <span className="text-[12.5px] font-semibold text-ink">Console</span>
    );

  return (
    <OsWindowFrame
      id={win.id}
      x={win.x}
      y={win.y}
      z={win.z}
      front={front}
      width={win.w}
      height={win.h}
      max={win.max}
      label="Console"
      title={title}
      level="app"
      icon={<TerminalIcon size={13} />}
      uri={state.loc.space ? { value: state.loc.space, href: atprotoAtUrl(state.loc.space) } : undefined}
      onClose={() => close(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to use the console.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <div
          className="flex min-h-0 flex-1 flex-col font-mono text-[11.5px] leading-[1.55]"
          onClick={(e) => {
            // Clicking the log refocuses the input, unless text is selected.
            if (e.target === e.currentTarget || (e.target as HTMLElement).closest("[data-log]")) {
              if (!window.getSelection()?.toString()) inputRef.current?.focus();
            }
          }}
        >
          <div ref={scrollRef} data-log className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
            {log.dropped > 0 && (
              <div className="text-faint">
                {log.dropped} earlier {log.dropped === 1 ? "line" : "lines"} removed
              </div>
            )}
            {log.lines.map((line, i) => (
              <Line key={i} line={line} onUri={(uri) => void submit(`open ${uri}`)} />
            ))}
            {/* The input is the last line of the log, unboxed, like a
                terminal. A long prompt wraps and the input moves below it. */}
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 break-all text-accent">{prompt}</span>
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={onKey}
                className="os-line-bare min-w-[16ch] flex-1 p-0 text-[inherit] leading-[inherit]"
                style={{ caretColor: "var(--c)" }}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                aria-label="Command"
                placeholder={busy ? "" : state.pending ? "y to confirm" : ""}
                disabled={busy}
              />
              {busy && <span className="shrink-0 text-[10px] text-faint">working</span>}
            </div>

          </div>
        </div>
      )}
    </OsWindowFrame>
  );
}
