// Shows a notification for every push from the syncer, and brings the app to
// the thing it was about when clicked. The syncer only pushes to an account
// with no stream open on that space; a push left unshown counts against the
// subscription (Safari ends it, Chrome shows its own notice instead).
// It caches nothing: this is not an offline app.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const TITLE = "spaces.computer";

// A chat push is a hint that something changed in the space, which any
// reader can cause; it is not proof of a new message.
function target(data) {
  if (data.kind === "invite") return { body: "New invite", tag: "invites", url: "/?open=invites" };
  if (data.kind === "chat" && typeof data.space === "string" && data.space.startsWith("at:space/")) {
    // The space goes after the #, which the browser does not send, so opening
    // a notification does not tell the server which chat it was about.
    return { body: "New activity", tag: data.space, url: `/#${encodeURI(data.space)}` };
  }
  return null;
}

async function windows() {
  return self.clients.matchAll({ type: "window", includeUncontrolled: true });
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // not JSON: nothing to show
  }
  const shown = target(data);
  if (!shown) return;
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(TITLE, {
        body: shown.body,
        tag: shown.tag,
        renotify: true,
        icon: "/icon-192.png",
        data: { url: shown.url },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url ?? "/";
  event.waitUntil(
    (async () => {
      const open = (await windows()).find((client) => new URL(client.url).origin === self.location.origin);
      if (!open) return self.clients.openWindow(url);
      await open.focus();
      // A window this worker does not control cannot be navigated.
      await open.navigate(url).catch(() => self.clients.openWindow(url));
    })(),
  );
});
