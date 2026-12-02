"use client";

/**
 * The desktop: menu bar on top, dot-grid surface, volumes on the right and
 * windows in the middle. Deep links and at.new compose intents open their
 * windows on mount. ⌘K opens the mount dialog.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { endSession, wallpaperKey } from "@/lib/auth/end-session";
import { identifierFromHash, parseAtIdentifier } from "@/lib/spaces/uri";
import { parseComposeIntent } from "@/lib/spaces/compose-intent";
import { checkLinkJoin, permittedLinkKind, prefillTarget } from "@/lib/spaces/link-join";
import { DiscardPrompt } from "./discard-prompt";
import { closeAllSaved, useWindows } from "@/stores/windows";
import { EMPTY_REGISTRY, LOADING_REGISTRY, RegistryProvider, breakAtDots, type OsRegistry } from "./registry";
import { UiProvider, type UiActions } from "./ui-context";
import { MenuBar } from "./menu-bar";
import { Dock } from "./dock";
import { CHOOSE_FILES_EVENT, DesktopFiles } from "./desktop-files";
import { FileWindow } from "./file-window";
import { SharedFolderWindow } from "./shared-folder-window";
import { DriveWindow } from "./drive-window";
import { Volumes } from "./volumes";
import { SpaceWindow } from "./space-window";
import { FolderWindow } from "./folder-window";
import { DomainWindow } from "./domain-window";
import { RecordWindow } from "./record-window";
import { InfoWindow } from "./info-window";
import { LexiconsWindow } from "./lexicons-window";
import { NotesWindow } from "./notes-window";
import { ContactsWindow } from "./contacts-window";
import { ChatWindow } from "./chat-window";
import { ChatsWindow } from "./chats-window";
import { InvitesWindow, useWaitingInvites } from "./invites-window";
import { TasksWindow } from "./tasks-window";
import { JournalWindow } from "./journal-window";
import { CalendarWindow } from "./calendar-window";
import { ConsoleWindow } from "./console-window";
import { BookmarksWindow } from "./bookmarks-window";
import { FeedbackWindow } from "./feedback-window";
import { SettingsWindow } from "./settings-window";
import { PreviewWindow } from "./preview-window";
import { MountDialog } from "./mount-dialog";
import { ErrorLine } from "./error-line";
import { browseSpaceLink, resolveRecordAuthor } from "@/lib/spaces/record-link";
import { JoinLinkDialog } from "./join-link-dialog";
import { NewSpaceWindow } from "./new-space-window";
import { LoginWindow } from "./login-window";
import { useCtxMenu } from "./context-menu";
import {
  clearSpaceWallpaper,
  fetchSpaceWallpaper,
  homeSpaceUri,
  saveSpaceWallpaper,
  WALLPAPER_TYPES,
} from "@/lib/wallpaper";
import { ensureProfileMarker } from "@/lib/profile-marker";
import { canUploadBlobs, sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { useLiveSpaces } from "@/lib/hooks/use-live";
import { usePassiveNoteProcessing } from "@/lib/hooks/use-note-automation";
import { useInviteHandler } from "@/lib/hooks/use-invites";
import { useUnreadCount, useUnreadSignals } from "@/lib/hooks/use-unread";
import { isMuted, pushMutedChats, usePreferences } from "@/lib/spaces/preferences";
import { readLocalPush, setPushFilter, syncerHasPushDevices } from "@/lib/push-state";
import { reconnectLive } from "@/lib/spaces/live";
import { useAttention } from "@/lib/hooks/use-attention";
import { useAdoptChats } from "@/lib/hooks/use-adopt-chats";
import { useStillWallpaper } from "@/lib/hooks/use-still-wallpaper";
import { acceptChatSpace, authorityOf, CHAT_TYPE, useConversations } from "@/lib/spaces/chat";
import { acceptShared, sharedSpaceOf, useMounts } from "@/lib/spaces/shared";
import { useSessionWatchdog } from "@/lib/hooks/use-session-watchdog";
import { CloseIcon, ComputerMark } from "./icons";
import { VayuLogo } from "./vayu-logo";
import { WindowErrorBoundary } from "./window-error-boundary";
import { SITE_NAME } from "@/lib/site";
import { STARTED_FLAG } from "@/lib/stale-build";

/** Alert shown when the account's host doesn't support spaces. */
function HostNotice({ host, onSwitch }: { host: string; onSwitch: () => void }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <div className="absolute left-1/2 top-8 z-10 w-full max-w-sm -translate-x-1/2 px-4">
      <div className="os-window" data-front="true">
        <div className="os-titlebar !cursor-default">
          <button
            type="button"
            className="os-wbtn"
            aria-label="Dismiss"
            onClick={() => setDismissed(true)}
          >
            <CloseIcon size={7} strokeWidth={3} />
          </button>
          <span className="text-[12px] font-semibold text-ink">No spaces here</span>
        </div>
        <div className="flex flex-col gap-3 p-4">
          <p className="text-[12.5px] leading-relaxed text-ink-2">
            <span className="identifier text-ink">{breakAtDots(host)}</span>{" "}
            doesn&apos;t have spaces yet.
          </p>
          <button type="button" className="os-btn self-start" onClick={onSwitch}>
            switch account
          </button>
        </div>
      </div>
    </div>
  );
}

/** Short splash screen while the desktop hydrates. */
function BootSplash() {
  const [phase, setPhase] = useState<"boot" | "fade" | "done">("boot");
  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const t1 = setTimeout(() => setPhase("fade"), reduced ? 150 : 950);
    const t2 = setTimeout(() => setPhase("done"), reduced ? 200 : 1300);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, []);
  if (phase === "done") return null;
  return (
    <div
      aria-hidden
      className={`fixed inset-0 z-[200] flex flex-col items-center justify-center gap-5 bg-canvas transition-opacity duration-300 ${
        phase === "fade" ? "opacity-0" : "opacity-100"
      }`}
    >
      <ComputerMark size={64} />
      <div className="os-display text-[19px] text-ink">{SITE_NAME}</div>
      <div className="h-px w-44 overflow-hidden bg-line">
        <div className="os-bootbar h-full w-full bg-accent" />
      </div>
      <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-faint">
        mounting volumes
      </div>
      <div className="absolute bottom-6 flex items-center gap-2.5 text-faint/85">
        <span className="text-[11px]">powered by</span>
        <VayuLogo size={17} label />
      </div>
    </div>
  );
}

export function Desktop() {
  // Loaded after the page renders. Until then the pickers accept free text.
  const { data, isError } = useQuery({
    queryKey: ["registry"],
    queryFn: async (): Promise<OsRegistry> => {
      // Longer than the route's own 8 s timeout for lexicon.store.
      const res = await fetch("/api/registry", { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`registry responded ${res.status}`);
      const body = (await res.json()) as OsRegistry;
      if (!body.ok) throw new Error("registry unavailable");
      return body;
    },
    staleTime: Infinity,
    retry: 1,
  });
  const registry = data ?? (isError ? EMPTY_REGISTRY : LOADING_REGISTRY);
  const session = useActiveSession();
  const wins = useWindows((s) => s.wins);
  const openSpace = useWindows((s) => s.openSpace);
  const openFolder = useWindows((s) => s.openFolder);
  const openChat = useWindows((s) => s.openChat);
  const openCalendar = useWindows((s) => s.openCalendar);
  const openTasks = useWindows((s) => s.openTasks);
  const openSharedFolder = useWindows((s) => s.openSharedFolder);
  const openRecord = useWindows((s) => s.openRecord);
  const openInvites = useWindows((s) => s.openInvites);

  const [mounted, setMounted] = useState(false);
  const [dialog, setDialog] = useState<"mount" | "new-space" | null>(null);
  const [newSpacePreset, setNewSpacePreset] = useState<string | null>(null);
  const desktopCtx = useCtxMenu();
  const [loginDismissed, setLoginDismissed] = useState(false);
  const [loginRequested, setLoginRequested] = useState(false);
  /** The sign-in card sits above windows until a window is opened. */
  const [loginOnTop, setLoginOnTop] = useState(true);
  /** Error for a deep link that couldn't be opened, shown until dismissed. */
  const [linkError, setLinkError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const bootRan = useRef(false);
  /**
   * A deep link held until there's a session to check it with. Either a
   * chat, calendar, list or folder to join, or a space to open, plus what
   * to open inside it afterwards.
   */
  const [pendingLink, setPendingLink] = useState<{
    kind: "chat" | "shared" | "open";
    uri: string;
    onOpen?: (space: string) => void;
    forDid?: string;
  } | null>(null);
  /** A link to join or open, waiting for the user to confirm. */
  const [joinAsk, setJoinAsk] = useState<{
    kind: "chat" | "shared" | "open";
    uri: string;
    owner: string;
    forDid: string;
    onOpen?: (space: string) => void;
  } | null>(null);

  const queryClient = useQueryClient();

  // Subscribe to the syncer's event stream for every open window's space,
  // plus home and all your chats. The browser registers the syncer with
  // each space host using its own credential, so the syncer gets change
  // notifications without being able to read the space.
  const liveHome = session ? homeSpaceUri(session.did) : null;
  const liveNotes = usePassiveNoteProcessing();
  useInviteHandler(session?.did ?? null);
  useAdoptChats(session && sessionCanWrite(session) ? session.did : null);
  const { conversations, refresh: refreshConversations } = useConversations();
  // Shared calendars, lists and folders are subscribed too, so new events
  // and tasks show up without a reload.
  const { mounts } = useMounts();
  const conversationsRef = useRef(conversations);
  useLayoutEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);
  const mountsRef = useRef(mounts);
  useLayoutEffect(() => {
    mountsRef.current = mounts;
  }, [mounts]);
  // Pending items, also shown in the tab title and favicon.
  const unreadChats = useUnreadCount(session?.did ?? null, conversations);
  const waitingInvites = useWaitingInvites().requests.length;
  useAttention(unreadChats + waitingInvites);
  // A message from the other person opens its chat, like an IM app. Muted
  // chats record the write but don't open or count.
  const { prefs, isLoading: prefsLoading, error: prefsError } = usePreferences();
  // The syncer applies these preferences to the invite notifications it sends.
  const sessionDidForPush = session?.did ?? null;
  useEffect(() => {
    // Only use a successful read. Defaults after a failed read could allow what the person blocked.
    if (!sessionDidForPush || prefsLoading || prefsError != null) return;
    // Send to the syncer even if this device has push off, because the
    // account's other devices use it too.
    const filter = { reach: prefs.inviteReach, blocked: prefs.ignored, muted: pushMutedChats(prefs), rev: prefs.updatedAt };
    if (
      setPushFilter(sessionDidForPush, filter) &&
      (readLocalPush(sessionDidForPush) || syncerHasPushDevices(sessionDidForPush))
    ) {
      reconnectLive(sessionDidForPush);
    }
  }, [sessionDidForPush, prefsLoading, prefsError, prefs.inviteReach, prefs.ignored, prefs.mutedChats, prefs.removedChats, prefs.updatedAt]);
  const prefsRef = useRef(prefs);
  useLayoutEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);
  const onLiveWrite = useCallback(
    (space: string, repo: string | null, repoRev: string | null) => {
      const did = useAuthStore.getState().activeSessionDid;
      if (!did || !repo || repo === did) return;
      const chat = conversationsRef.current.find((c) => c.space === space);
      if (!chat) return;
      if (repoRev) useUnreadSignals.getState().bump(space, repoRev);
      if (isMuted(prefsRef.current, space)) return;
      const id = `chat:${space}`;
      if (useWindows.getState().wins.some((w) => w.id === id)) return;
      openChat(space, chat.peer);
    },
    [openChat],
  );
  useLiveSpaces(
    session?.did ?? null,
    [
      ...wins.map((w) => w.spaceUri),
      ...liveNotes,
      liveHome ?? "",
      ...conversations.map((c) => c.space),
      ...mounts.map((m) => m.space),
    ].filter((u) => u),
    onLiveWrite,
  );

  /**
   * After a wallpaper write or delete, invalidate every view of the home
   * space: the volume list, the repo revs and any open folder's records.
   */
  const refreshHomeQueries = () => {
    if (!session) return;
    const home = homeSpaceUri(session.did);
    void queryClient.invalidateQueries({ queryKey: ["my-spaces", session.did] });
    void queryClient.invalidateQueries({ queryKey: ["space-access", session.did, home] });
    void queryClient.invalidateQueries({ queryKey: ["space-contents", home] });
  };

  const closeAllWins = useWindows((s) => s.closeAll);

  // The session can't be restored. Close windows and ask the user to sign in again.
  const onSessionExpired = useCallback(() => {
    closeAllWins();
    setLoginNotice("Your sign-in expired.");
    setLoginRequested(true);
  }, [closeAllWins]);
  useSessionWatchdog(session?.did ?? null, onSessionExpired);

  const switchAccount = async () => {
    if (!session) return;
    // Clear that account's data so the next account doesn't see it.
    if (!(await endSession(session.did, { onLocalCleared: () => queryClient.clear() }))) return;
    setLoginRequested(true);
  };

  /**
   * The wallpaper. It's stored in the user's home space
   * (computer.spaces.home/self on their PDS), created on first use.
   * localStorage is only a local cache so it paints right away.
   */
  const [wallpaper, setWallpaper] = useState<string | null>(null);
  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  // Freeze animated GIFs for users who prefer reduced motion.
  const painted = useStillWallpaper(wallpaper);
  const canSyncWallpaper =
    !!session && session.spacesCapable !== false;
  // The wallpaper is per account, so each account on this browser uses its
  // own cache.
  const sessionDid = session?.did ?? null;
  useEffect(() => {
    let cached: string | null = null;
    try {
      cached = sessionDid ? localStorage.getItem(wallpaperKey(sessionDid)) : null;
    } catch {
      // storage unavailable
    }
    setWallpaper(cached);
  }, [sessionDid]);
  useEffect(() => {
    if (!canSyncWallpaper) return;
    let cancelled = false;
    fetchSpaceWallpaper(session!.did)
      .then((url) => {
        if (url && !cancelled) setWallpaper(url);
      })
      .catch(() => {
        // Offline or the space host is down. Keep the cached wallpaper.
      });
    return () => {
      cancelled = true;
    };
  }, [canSyncWallpaper, session]);
  const pickWallpaper = (file: File) => {
    // The file picker's type filter can be bypassed, so check the type again.
    if (!WALLPAPER_TYPES.includes(file.type)) return;
    const forDid = session?.did ?? null;
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : null;
      if (!url) return;
      // Skip if a different account became active while the file was read.
      if (useAuthStore.getState().activeSessionDid !== forDid) return;
      try {
        if (forDid) localStorage.setItem(wallpaperKey(forDid), url);
      } catch {
        // Over the storage quota. Cache for this session only.
      }
      setWallpaper(url);
    };
    reader.readAsDataURL(file);
    // Save to the home space on the user's PDS.
    if (canSyncWallpaper) {
      saveSpaceWallpaper(session!.did, file)
        .then(() => refreshHomeQueries())
        .catch((e) => {
          console.warn("wallpaper: kept locally, space save failed:", e);
        });
    }
  };
  const clearWallpaper = () => {
    try {
      if (session) localStorage.removeItem(wallpaperKey(session.did));
    } catch {
      // storage unavailable
    }
    setWallpaper(null);
    if (canSyncWallpaper) {
      clearSpaceWallpaper(session!.did)
        .then(() => refreshHomeQueries())
        .catch((e) => {
          console.warn("wallpaper: space clear failed:", e);
        });
    }
  };

  useEffect(() => {
    setMounted(true);
    // From here on, a script that fails to load is handled by the app, not by the guard in <head>.
    document.documentElement.dataset[STARTED_FLAG] = "1";
  }, []);

  // Below the dock's breakpoint there's no way to restore minimized
  // windows, so restore them all when crossing it.
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const restore = () => {
      if (mq.matches) return;
      const { wins, focus } = useWindows.getState();
      for (const w of wins) if (w.min) focus(w.id);
    };
    restore();
    mq.addEventListener("change", restore);
    return () => mq.removeEventListener("change", restore);
  }, []);

  // On the first full-access sign-in, write the profile marker to the
  // user's repo. This is the only public record. Best-effort, once per account.
  useEffect(() => {
    if (!session) return;
    ensureProfileMarker(session).catch(() => {
      // Offline or scope not granted. Don't block the desktop.
    });
  }, [session]);

  const joinChat = useCallback(
    (uri: string, forDid: string) => {
      void acceptChatSpace(forDid, uri)
        .then(({ peer, space }) => {
          if (useAuthStore.getState().activeSessionDid !== forDid) return;
          refreshConversations();
          openChat(space, peer);
        })
        .catch(() => {
          if (useAuthStore.getState().activeSessionDid === forDid) openSpace(uri);
        });
    },
    [openChat, openSpace, refreshConversations],
  );

  const joinShared = useCallback(
    (uri: string, forDid: string) => {
      void acceptShared(forDid, uri)
        .then((accepted) => {
          const home = homeSpaceUri(forDid);
          void queryClient.invalidateQueries({
            predicate: (q) =>
              (q.queryKey[0] === "space-access" && q.queryKey[2] === home) ||
              (q.queryKey[0] === "space-contents" && q.queryKey[1] === home),
          });
          // Skip opening if a different account signed in meanwhile.
          if (useAuthStore.getState().activeSessionDid !== forDid) return;
          const kind = sharedSpaceOf(uri)?.kind;
          if (kind === "list") openTasks(undefined, { space: accepted });
          else if (kind === "folder") openSharedFolder(accepted);
          else openCalendar(undefined, { space: accepted });
        })
        .catch(() => {
          if (useAuthStore.getState().activeSessionDid === forDid) openSpace(uri);
        });
    },
    [openCalendar, openTasks, openSharedFolder, openSpace, queryClient],
  );

  // Opening a chat, calendar, list or folder link joins it, which writes to
  // your home space. That happens right away only for your own or already
  // listed spaces, and otherwise after you confirm. Blocked or unreachable
  // spaces are never joined. Joining opens the app, and if that fails the
  // space window shows the error. Opening any other space also asks first,
  // because reading it reveals who is looking to the owner's host.
  useEffect(() => {
    const link = pendingLink;
    if (!link || !session) return;
    setPendingLink(null);
    const forDid = session.did;
    if (link.forDid && link.forDid !== forDid) return;
    // A space this desktop already lists or has open needs no lookup and no
    // second question, since its owner's host has already seen this account.
    const reading =
      conversationsRef.current.some((c) => c.space === link.uri) ||
      mountsRef.current.some((m) => m.space === link.uri) ||
      useWindows.getState().wins.some((w) => w.spaceUri === link.uri);
    if (link.kind === "open" && reading) {
      (link.onOpen ?? openSpace)(link.uri);
      return;
    }
    void checkLinkJoin(forDid, link.uri).then((join) => {
      const kind = permittedLinkKind(link.kind, forDid);
      if (!kind) return;
      // Use the checked DID-form URI. A read-only session can browse it.
      if (join.verdict === "open") {
        // Joining writes nothing for a chat already in the list, so a
        // read-only session opens it as a chat too.
        const listed = link.kind === "chat" ? conversationsRef.current.find((c) => c.space === join.uri) : undefined;
        if (kind === "chat") joinChat(join.uri, forDid);
        else if (kind === "shared") joinShared(join.uri, forDid);
        else if (listed) openChat(join.uri, listed.peer);
        else (link.onOpen ?? openSpace)(join.uri);
      } else if (join.verdict === "ask" && kind !== "open") {
        setJoinAsk({ kind, uri: join.uri, owner: join.owner, forDid });
      } else if (join.owner) {
        setJoinAsk({ kind: "open", uri: join.uri, owner: join.owner, forDid, onOpen: link.onOpen });
      } else {
        // The owner couldn't be resolved.
        setLinkError(`No account found for ${authorityOf(join.uri)}.`);
      }
    });
  }, [pendingLink, session, openSpace, openChat, joinChat, joinShared]);

  // On phones, Safari slides the page up under the keyboard and pushes
  // window titles and messages off screen. Size the screen to the visible
  // area above the keyboard and offset it by how far Safari scrolled.
  // Pinch zoom is unaffected.
  const screenRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    const el = screenRef.current;
    if (!vv || !el) return;
    const fit = () => {
      // Phones only. Wider screens use fixed window sizes, which a shorter
      // screen would clip.
      const phone = !window.matchMedia("(min-width: 768px)").matches;
      const keyboard = phone && Math.abs(vv.scale - 1) < 0.01 && window.innerHeight - vv.height > 80;
      el.style.height = keyboard ? `${vv.height}px` : "";
      el.style.transform = keyboard && vv.offsetTop > 0 ? `translateY(${vv.offsetTop}px)` : "";
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
      el.style.height = "";
      el.style.transform = "";
    };
  }, []);

  // Content links browse the target. Opening a chat or shared-space link
  // from the address bar or Mount can also join it after the same checks.
  const browseLink = useCallback(
    (identifier: string, recordOnly = false): boolean => {
      const link = browseSpaceLink(identifier, (space, record) => {
        if (!record || !recordOnly) openSpace(space);
        if (!record) return;
        if (!recordOnly) openFolder(space, record.collection);
        const did = useAuthStore.getState().activeSessionDid;
        void resolveRecordAuthor(record.author.raw).then((r) => {
          if (useAuthStore.getState().activeSessionDid !== did) return;
          if (r.ok) openRecord(space, r.did, record.collection, record.rkey);
          else setLinkError(r.message);
        });
      });
      if (!link) return false;
      setPendingLink({ ...link, forDid: useAuthStore.getState().activeSessionDid ?? undefined });
      return true;
    },
    [openSpace, openFolder, openRecord],
  );

  const openLink = useCallback(
    (identifier: string): boolean => {
      const parsed = parseAtIdentifier(identifier);
      if (parsed.kind === "space" && parsed.spaceType === CHAT_TYPE) {
        setPendingLink({ kind: "chat", uri: parsed.uri });
      } else if (parsed.kind === "space" && sharedSpaceOf(parsed.uri)) {
        setPendingLink({ kind: "shared", uri: parsed.uri });
      } else {
        return browseLink(identifier);
      }
      return true;
    },
    [browseLink],
  );

  // Handle a link to a space or record (/#at:space/…) and at.new compose intents once.
  useEffect(() => {
    if (bootRan.current) return;
    bootRan.current = true;

    const linked = identifierFromHash(window.location.hash);
    if (linked) openLink(linked);

    // Compose intent: ?space=at://…&collection=…(&record=… | #record=…)
    void (async () => {
      const params = new URLSearchParams(window.location.search);
      const spaceParam = params.get("space");
      if (!spaceParam) return;
      const parsedSpace = parseAtIdentifier(spaceParam);
      if (parsedSpace.kind !== "space") return;
      // Signed out. Leave the URL as is so sign-in can return to it.
      if (!useAuthStore.getState().activeSessionDid) return;
      const intent = await parseComposeIntent(
        window.location.search,
        window.location.hash,
      );
      // Handle like any space link, so spaces that aren't yours or listed
      // ask first.
      setPendingLink({
        kind: "open",
        uri: parsedSpace.uri,
        onOpen: (space) => {
          openSpace(space);
          // Intent handled. Clean up the address bar.
          window.history.replaceState(null, "", window.location.pathname);
          const collection = intent?.collection;
          if (!collection) return;
          // Only prefill into someone else's space, never your own.
          const did = useAuthStore.getState().activeSessionDid;
          void prefillTarget(did, space).then((target) => {
            // Skip if the account changed during the lookup.
            if (target && useAuthStore.getState().activeSessionDid === did) {
              openFolder(target, collection, intent.record ?? null);
            }
          });
        },
      });
    })().catch((e: unknown) => {
      // Ignore a compose intent that can't be parsed.
      console.warn("compose intent ignored:", e);
    });
  }, [openLink, openFolder, openSpace]);

  // A link followed while the desktop is already open only changes the part
  // after the #, and the page does not load again.
  useEffect(() => {
    const onHashChange = () => {
      const linked = identifierFromHash(window.location.hash);
      if (linked) openLink(linked);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [openLink]);

  // Invite notifications link to /?open=invites. Open the Invites window
  // once there's a session.
  useEffect(() => {
    if (!session || new URLSearchParams(window.location.search).get("open") !== "invites") return;
    openInvites();
    window.history.replaceState(null, "", window.location.pathname);
  }, [session, openInvites]);

  // ⌘K opens the mount dialog. Requires a session.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!session) return;
        setDialog((d) => (d === "mount" ? null : "mount"));
      }
      if (e.key === "Escape") setDialog(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session]);

  // The wallpaper actions read session state, so call them through a ref.
  // That way the context value only changes when the wallpaper does.
  const clearWallpaperRef = useRef(clearWallpaper);
  useLayoutEffect(() => {
    clearWallpaperRef.current = clearWallpaper;
  });
  const ui: UiActions = useMemo(
    () => ({
      openLogin: () => {
        setLoginDismissed(false);
        setLoginRequested(true);
        setLoginOnTop(true);
      },
      openMount: () => setDialog("mount"),
      browseLink,
      openNewSpace: (presetType?: string) => {
        setNewSpacePreset(presetType ?? null);
        setDialog("new-space");
      },
      wallpaper: painted,
      chooseWallpaper: () => wallpaperInputRef.current?.click(),
      clearWallpaper: () => clearWallpaperRef.current(),
    }),
    [painted, browseLink],
  );

  const shown = wins.filter((w) => !w.min);
  const frontId =
    shown.length > 0 ? shown.reduce((a, b) => (a.z > b.z ? a : b)).id : null;
  const showLogin =
    mounted && !session && (loginRequested || !loginDismissed);
  // A window opened while the sign-in card is up goes in front of it.
  const winCount = useRef(wins.length);
  useEffect(() => {
    if (wins.length > winCount.current) setLoginOnTop(false);
    winCount.current = wins.length;
  }, [wins.length]);

  return (
    <RegistryProvider value={registry}>
      <UiProvider value={ui}>
        <BootSplash />
        <div ref={screenRef} data-shell className="relative flex h-dvh flex-col overflow-hidden">
          {/* Wallpaper, dimmed for legibility, behind everything including
              the menu bar, which blurs it. The default is the site's mark,
              an app asset. */}
          {painted ? (
            <>
              <div
                aria-hidden
                className="absolute inset-0 bg-cover bg-center"
                style={{ backgroundImage: `url("${painted.replace(/"/g, "%22")}")` }}
              />
              <div
                aria-hidden
                className="absolute inset-0"
                style={{ background: "var(--wallpaper-scrim)" }}
              />
            </>
          ) : (
            <div
              aria-hidden
              className="os-default-wall absolute inset-0"
              data-aside={showLogin || undefined}
            />
          )}
          <MenuBar />
          <div
            className="os-desktop relative min-h-0 flex-1 overflow-hidden"
            onContextMenu={(e) => {
              // Only the empty desktop, not windows or icons.
              if ((e.target as HTMLElement).closest(".os-window, button, a")) return;
              desktopCtx.open(e, [
                {
                  // Access can change remotely (someone adds you as a member),
                  // so refetch.
                  label: "Refresh",
                  onSelect: () => void queryClient.invalidateQueries(),
                  disabled: !session,
                },
                { label: "New space…", sep: true, onSelect: ui.openNewSpace, disabled: !sessionCanManage(session) },
                { label: "Mount a space…", onSelect: ui.openMount, disabled: !session },
                {
                  label: "Add files…",
                  onSelect: () => window.dispatchEvent(new CustomEvent(CHOOSE_FILES_EVENT)),
                  disabled: !session || !canUploadBlobs(session.grantedScopes),
                },
                {
                  label: "Clean up icons",
                  sep: true,
                  onSelect: () => window.dispatchEvent(new CustomEvent("os:cleanup-icons")),
                },
                {
                  label: "Close all windows",
                  onSelect: () => void closeAllSaved(),
                  disabled: wins.length === 0,
                },
                {
                  label: "Change wallpaper…",
                  sep: true,
                  // Signed out, this would only save to localStorage. Remove
                  // stays available to clear a wallpaper from an earlier session.
                  disabled: !session,
                  onSelect: () => wallpaperInputRef.current?.click(),
                },
                ...(wallpaper
                  ? [{ label: "Remove wallpaper", onSelect: clearWallpaper }]
                  : []),
              ]);
            }}
          >
            <input
              ref={wallpaperInputRef}
              type="file"
              accept={WALLPAPER_TYPES.join(",")}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) pickWallpaper(f);
                e.target.value = "";
              }}
            />

            {/* App icons, the drive and files. On a phone they scroll
                together, so a short screen can reach the last row. */}
            <div className="pointer-events-none absolute inset-0 max-sm:pointer-events-auto max-sm:overflow-y-auto">
              <Volumes />
              {/* Keyed by account so errors and uploads don't carry over to the next account. */}
              <DesktopFiles key={session?.did ?? ""} />
            </div>

            {/* Alert when the host doesn't support spaces */}
            {mounted && session?.spacesCapable === false && (
              <HostNotice
                host={(() => {
                  try {
                    return session.pds ? new URL(session.pds).hostname : "this host";
                  } catch {
                    return session.pds ?? "this host";
                  }
                })()}
                onSwitch={switchAccount}
              />
            )}

            {/* Windows. Minimized windows stay mounted but hidden, so drafts
                and pending autosaves survive. */}
            {wins.map((w) => {
              const front = w.id === frontId;
              const window =
                w.kind === "space" ? (
                  <SpaceWindow win={w} front={front} />
                ) : w.kind === "domain" ? (
                  <DomainWindow win={w} front={front} />
                ) : w.kind === "record" ? (
                  <RecordWindow win={w} front={front} />
                ) : w.kind === "info" ? (
                  <InfoWindow win={w} front={front} />
                ) : w.kind === "lexicons" ? (
                  <LexiconsWindow win={w} front={front} />
                ) : w.kind === "drive" ? (
                  <DriveWindow win={w} front={front} />
                ) : w.kind === "preview" ? (
                  <PreviewWindow win={w} front={front} />
                ) : w.kind === "shared-folder" ? (
                  <SharedFolderWindow win={w} front={front} />
                ) : w.kind === "file" ? (
                  <FileWindow win={w} front={front} />
                ) : w.kind === "notes" ? (
                  <NotesWindow win={w} front={front} />
                ) : w.kind === "contacts" ? (
                  <ContactsWindow win={w} front={front} />
                ) : w.kind === "tasks" ? (
                  <TasksWindow win={w} front={front} />
                ) : w.kind === "journal" ? (
                  <JournalWindow win={w} front={front} />
                ) : w.kind === "calendar" ? (
                  <CalendarWindow win={w} front={front} />
                ) : w.kind === "console" ? (
                  <ConsoleWindow win={w} front={front} />
                ) : w.kind === "bookmarks" ? (
                  <BookmarksWindow win={w} front={front} />
                ) : w.kind === "chats" ? (
                  <ChatsWindow win={w} front={front} />
                ) : w.kind === "invites" ? (
                  <InvitesWindow win={w} front={front} />
                ) : w.kind === "chat" ? (
                  <ChatWindow win={w} front={front} />
                ) : w.kind === "feedback" ? (
                  <FeedbackWindow win={w} front={front} />
                ) : w.kind === "settings" ? (
                  <SettingsWindow win={w} front={front} />
                ) : (
                  <FolderWindow win={w} front={front} />
                );
              return (
                <div key={w.id} className="contents" hidden={!!w.min}>
                  <WindowErrorBoundary win={w} front={front}>
                    {window}
                  </WindowErrorBoundary>
                </div>
              );
            })}

            {/* Signed-out greeting */}
            {showLogin && (
              <div
                className={`pointer-events-none absolute inset-0 flex items-start justify-center overflow-y-auto p-4 pt-[12vh] *:pointer-events-auto ${
                  loginOnTop ? "z-[46]" : "z-0"
                }`}
              >
                <LoginWindow
                  notice={loginNotice}
                  closable={wins.length > 0 || loginRequested}
                  onClose={() => {
                    setLoginDismissed(true);
                    setLoginRequested(false);
                    setLoginNotice(null);
                  }}
                />
              </div>
            )}

            {linkError && (
              <div className="absolute inset-x-0 bottom-16 z-[60] flex justify-center px-4">
                <div className="flex items-center gap-3 rounded-md border border-line bg-panel px-3 py-2">
                  <ErrorLine text={linkError} />
                  <button type="button" className="os-link cursor-pointer font-mono text-[10.5px]" onClick={() => setLinkError(null)}>
                    dismiss
                  </button>
                </div>
              </div>
            )}

            <Dock />
            {desktopCtx.element}
          </div>
        </div>

        {joinAsk && (
          <JoinLinkDialog
            kind={sessionCanWrite(session) ? joinAsk.kind : "open"}
            space={joinAsk.uri}
            owner={joinAsk.owner}
            onCancel={() => setJoinAsk(null)}
            onJoin={() => {
              const ask = joinAsk;
              setJoinAsk(null);
              const kind = permittedLinkKind(ask.kind, ask.forDid);
              if (!kind) return;
              if (kind === "chat") joinChat(ask.uri, ask.forDid);
              else if (kind === "shared") joinShared(ask.uri, ask.forDid);
              else (ask.onOpen ?? openSpace)(ask.uri);
            }}
          />
        )}
        <DiscardPrompt />
        <MountDialog open={dialog === "mount"} onClose={() => setDialog(null)} onOpen={openLink} />
        <NewSpaceWindow
          open={dialog === "new-space"}
          presetType={newSpacePreset}
          onClose={() => {
            setDialog(null);
            setNewSpacePreset(null);
          }}
        />
      </UiProvider>
    </RegistryProvider>
  );
}
