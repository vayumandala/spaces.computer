/**
 * Display info for a space's managing app. A managing app is a service
 * identifier (DID plus fragment). For did:web we show and link the
 * hostname. Other methods show the DID.
 */

export interface ManagingAppInfo {
  /** The full service identifier as configured. */
  service: string;
  /** The DID without the service fragment. */
  did: string;
  /** Display label: the did:web hostname, or the bare DID. */
  label: string;
  /** https URL for did:web hosts, otherwise null. */
  url: string | null;
}

export function managingAppInfo(service: string): ManagingAppInfo {
  const did = service.split("#")[0];
  if (did.startsWith("did:web:")) {
    // did:web segments are colon-separated. The first is the host (with any
    // port percent-encoded), the rest are the path. Malformed escapes are
    // shown as written instead of throwing during render.
    const decode = (seg: string) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    };
    const [host, ...segments] = did.slice("did:web:".length).split(":").map(decode);
    const path = segments.length > 0 ? `/${segments.join("/")}` : "";
    return {
      service,
      did,
      label: `${host}${path}`,
      url: `https://${host}${path}`,
    };
  }
  return { service, did, label: did, url: null };
}
