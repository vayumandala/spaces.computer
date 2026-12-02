/**
 * Detect whether a PDS supports spaces. A PDS that sets `spacesAlpha: true`
 * in describeServer does. One without the flag is probed with a GET of
 * com.atproto.space.getSpace with no params and no auth. A 400 InvalidRequest
 * means spaces are supported, and a 401 means they are not.
 */
import { MAX_ERROR_BYTES, readJsonBounded } from "./errors";


export interface SpacesSupport {
  supported: boolean | null;
  evidence: string;
}

/** Whether describeServer sets the flag. False if it can't be read. */
async function describesSpaces(pdsUrl: string): Promise<boolean> {
  try {
    const res = await fetch(
      new URL("/xrpc/com.atproto.server.describeServer", pdsUrl).toString(),
      {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!res.ok) return false;
    const body = (await readJsonBounded(res, MAX_ERROR_BYTES)) as { spacesAlpha?: unknown } | null;
    return body?.spacesAlpha === true;
  } catch {
    return false;
  }
}

export async function detectSpacesSupport(
  pdsUrl: string,
): Promise<SpacesSupport> {
  const [flagged, probed] = await Promise.all([describesSpaces(pdsUrl), probeSpaces(pdsUrl)]);
  if (flagged) return { supported: true, evidence: "describeServer carries spacesAlpha: true" };
  return probed;
}

async function probeSpaces(pdsUrl: string): Promise<SpacesSupport> {
  let res: Response;
  try {
    res = await fetch(
      new URL("/xrpc/com.atproto.space.getSpace", pdsUrl).toString(),
      {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      },
    );
  } catch {
    return { supported: null, evidence: "PDS unreachable" };
  }

  let error = "";
  let message = "";
  try {
    const body = (await readJsonBounded(res, MAX_ERROR_BYTES)) as { error?: string; message?: string };
    error = body.error ?? "";
    message = body.message ?? "";
  } catch {
    // ignore
  }

  if (res.status === 400 && error === "InvalidRequest") {
    return {
      supported: true,
      evidence: `space.getSpace validated params before auth (400 ${error}: ${message})`,
    };
  }
  if (res.status === 401) {
    return {
      supported: false,
      evidence: `space.getSpace required auth (401 ${error}), so the method is not registered on this PDS`,
    };
  }
  return {
    supported: null,
    evidence: `unexpected response ${res.status} ${error}`,
  };
}
