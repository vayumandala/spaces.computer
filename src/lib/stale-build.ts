/**
 * A tab can hold a page from a build that a deploy has since replaced. The
 * old build's scripts are gone, so the next one the page asks for fails to
 * load, and asking again asks for the same missing file. Only a fresh page
 * names the new ones.
 */

/** Whether an error is a script that failed to load. */
export function isMissingScript(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "ChunkLoadError" ||
    // The bundler's wording, then each browser's for a failed import().
    /Failed to load chunk|Loading (CSS )?chunk \S+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(
      error.message,
    )
  );
}

/** sessionStorage key for when this tab last reloaded itself over a missing script. */
export const STALE_RELOAD_KEY = "os-stale-reload";

/** One automatic reload a minute at most, so a page that keeps failing is left to the person. */
const STALE_RELOAD_GAP_MS = 60_000;

/**
 * Set on <html> (as data-started) once the desktop is running. A script
 * that fails after that is the app's to handle. Before that, nothing of the
 * app is running to handle it.
 */
export const STARTED_FLAG = "started";

/**
 * For <head>, ahead of the page's own scripts. If one of them fails to load
 * before the desktop has started, the page would sit on its first frame for
 * good, so the tab reloads itself, under the same key and the same
 * once-a-minute rule as staleReloadDue. It is written out in full because
 * it runs as plain text, before any module exists.
 */
export const staleGuardScript = `addEventListener("error",function(e){try{var t=e.target;if(!t||t.tagName!=="SCRIPT"||document.documentElement.dataset.${STARTED_FLAG})return;if((t.getAttribute("src")||"").indexOf("/_next/static/")<0)return;var n=Date.now(),l=Number(sessionStorage.getItem("${STALE_RELOAD_KEY}"));if(l&&l<=n&&n-l<${STALE_RELOAD_GAP_MS})return;sessionStorage.setItem("${STALE_RELOAD_KEY}",String(n));location.reload()}catch(_){}},true)`;

/**
 * Whether the tab may reload itself now. `last` is what STALE_RELOAD_KEY
 * holds: the time of the last automatic reload, or nothing.
 */
export function staleReloadDue(last: string | null, now: number): boolean {
  if (!last) return true;
  const at = Number(last);
  if (!Number.isFinite(at)) return true;
  // A time in the future is a clock that moved, not a recent reload.
  return at > now || now - at >= STALE_RELOAD_GAP_MS;
}
