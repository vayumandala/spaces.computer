"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { blobKey, onBlobUrlRevoked } from "@/lib/spaces/blob-url";
import { watchStoredSessions } from "@/stores/auth";
import { useEffect, useState } from "react";

/**
 * Keep dev logins on one origin. The OAuth loopback flow redirects to
 * 127.0.0.1, so storage written on `localhost` would be missing after the
 * callback.
 */
function DevOriginNormalizer() {
  useEffect(() => {
    if (
      process.env.NODE_ENV === "development" &&
      window.location.hostname === "localhost"
    ) {
      window.location.replace(
        window.location.href.replace("//localhost", "//127.0.0.1"),
      );
    }
  }, []);
  return null;
}

/** Registers the push notification worker. Needs a secure context (https or localhost). */
function ServiceWorker() {
  useEffect(() => {
    if (!window.isSecureContext || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((e: unknown) => {
      console.warn("service worker not registered:", e);
    });
  }, []);
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60_000,
            gcTime: 5 * 60_000,
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );
  useEffect(() => watchStoredSessions(queryClient), [queryClient]);
  // When the cache revokes a blob URL, remove queries that still hold it so
  // the next view refetches. Blob queries are keyed ["blob", space, author,
  // cid], and only the matching author's query is removed, since another
  // writer's blob with the same CID has its own URL.
  useEffect(
    () =>
      onBlobUrlRevoked((key) => {
        queryClient.removeQueries({
          predicate: ({ queryKey: [kind, , author, cid] }) =>
            kind === "blob" &&
            typeof author === "string" &&
            typeof cid === "string" &&
            blobKey(author, cid) === key,
        });
      }),
    [queryClient],
  );
  return (
    <QueryClientProvider client={queryClient}>
      <DevOriginNormalizer />
      <ServiceWorker />
      {children}
    </QueryClientProvider>
  );
}
