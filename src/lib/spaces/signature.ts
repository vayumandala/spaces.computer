/** Browser keys for the upstream RFC 9421 spaces signature helper. */
import { formatDidKey, type Keypair } from "@atproto/crypto";
import { createSpaceSigHeaders } from "@atproto/space";
import { decodeJwt } from "jose";

export type SpaceSigningKey = Keypair;

/** Generate a P-256 key pair. The private key is nonextractable and kept only in this browser session. */
export async function generateSpaceKey(): Promise<SpaceSigningKey> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"],
  );
  const publicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const did = formatDidKey("ES256", publicBytes);
  return {
    jwtAlg: "ES256",
    did: () => did,
    sign: async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new Uint8Array(bytes),
    )),
  };
}

/** Decode a JWT payload without verifying it. Used to read cache lifetime. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try { return decodeJwt(token); } catch { return null; }
}

export { createSpaceSigHeaders };
