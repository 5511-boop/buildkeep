// BuildKeep always loads fresh from the server. This worker only lets phones and computers install BuildKeep like an app.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
