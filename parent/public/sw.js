/* BusBuzz Parent PWA — service worker
   Handles Web Push delivery + notification taps. Offline caching can be
   layered on later (e.g. Serwist); kept push-focused for now. */

const OFFLINE_CACHE = "busbuzz-offline-v1";
const OFFLINE_URL = "/offline";

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(OFFLINE_CACHE)
      .then((cache) => cache.addAll([OFFLINE_URL, "/icon-192.png"]))
      .catch(() => {
        // Offline fallback is additive — never block install on it.
      }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Network-first for page navigations; when the network is gone entirely,
// serve the cached offline screen instead of the browser error page.
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request).catch(() =>
      caches.match(OFFLINE_URL).then((cached) => cached || Response.error()),
    ),
  );
});

self.addEventListener("push", function (event) {
  if (!event.data) return;
  let data = {};
  try {
    data = event.data.json();
  } catch {
    data = { title: "BusBuzz", body: event.data.text() };
  }
  const type = (data.data && data.data.type) || data.tag;
  const urgent = type === "arrival" || type === "sos";
  // "In your zone — get ready": firmer than a routine update, short of the alarm.
  const getReady = type === "zone";
  const options = {
    body: data.body,
    icon: data.icon || "/icon-192.png",
    badge: "/icon-192.png",
    // A notification that REPLACES an earlier one with the same tag is shown
    // silently unless renotify is set — every "approach"/"arrival" on a trip
    // shares a tag, so without this only the first alert ever made a sound.
    tag: data.tag,
    renotify: Boolean(data.tag),
    silent: false,
    // Long enough to feel in a pocket; the arrival/SOS buzz is unmistakable.
    vibrate: urgent
      ? [500, 150, 500, 150, 800]
      : getReady
        ? [300, 120, 300, 120, 300]
        : [250, 120, 250],
    // "Your bus is here" stays on screen until the parent dismisses it.
    requireInteraction: urgent,
    data: { url: data.url || "/", ...data.data },
  };
  // Pickup-run arrival alarm: the server re-rings it every ~20s until a
  // parent taps "On the way" (or the driver marks the child). The button
  // acknowledges straight from the notification — no need to open the app.
  // (iPhone shows no action buttons; tapping opens the app, which has one.)
  if (type === "arrival" && data.data && data.data.ackToken) {
    options.actions = [{ action: "ack", title: "✅ On the way" }];
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "BusBuzz", options),
  );
});

function openApp(target) {
  return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const client of list) {
      if ("focus" in client) {
        client.navigate(target);
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  });
}

function acknowledgeArrival(nd) {
  // Only ever POST the token to our own Supabase functions endpoint.
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/functions\/v1\/ack-arrival$/.test(nd.ackUrl)) {
    return Promise.reject(new Error("unexpected ack url"));
  }
  return fetch(nd.ackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ackToken: nd.ackToken }),
  }).then((resp) => {
    if (!resp.ok) throw new Error("ack failed " + resp.status);
    return self.registration.showNotification("Got it — alarm off", {
      body: "The alarm is off. Please bring your child to the bus now.",
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: nd.tag || "arrival-ack",
      silent: true,
    });
  });
}

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  const nd = event.notification.data || {};
  const target = nd.url || "/";
  if (event.action === "ack" && nd.ackToken && nd.ackUrl) {
    // If the ack can't reach the server, open the app so the parent can
    // acknowledge there — never leave them thinking it worked.
    event.waitUntil(acknowledgeArrival(nd).catch(() => openApp(target)));
    return;
  }
  event.waitUntil(openApp(target));
});

