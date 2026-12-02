/**
 * Clean up a space that was only partly created, such as a shared calendar
 * or list whose name, members or mount failed to write, or a chat where the
 * other person couldn't be added.
 */

import { deleteSpace, interpretMintFailure } from "./client";
import { getSpaceCredential, type SessionFetch } from "./credential";

/**
 * Delays before each delete retry. The alpha host sometimes fails requests
 * during a burst of writes.
 */
const DELETE_WAITS_MS = [500, 1500];

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Whether a space is gone. True if the host reports it absent, false if
 * access is granted, null if unknown. Always checks with a fresh credential.
 */
export async function spaceGone(did: string, f: SessionFetch, space: string): Promise<boolean | null> {
  try {
    await getSpaceCredential(did, f, space, { maxAgeMs: 0 });
    return false;
  } catch (e) {
    return interpretMintFailure(e) === "absent" ? true : null;
  }
}

/**
 * Delete a partly created space, retrying twice on failure. Returns true
 * once it's gone. A failed delete may have succeeded with the response
 * lost, so the space is checked before each retry.
 */
export async function deleteHalfMade(did: string, f: SessionFetch, space: string): Promise<boolean> {
  for (let i = 0; ; i++) {
    try {
      await deleteSpace(f, space);
      return true;
    } catch {
      if ((await spaceGone(did, f, space)) === true) return true;
      if (i >= DELETE_WAITS_MS.length) return false;
      await pause(DELETE_WAITS_MS[i]);
    }
  }
}
