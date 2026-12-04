// Service-worker bootstrap. Scramjet's controller worker does the actual
// rewriting; this shell only loads it and routes what it claims.
//
// This file's own bytes key the browser's update check: a change here is what
// makes a returning page install a newer worker, so it stays small and stable.
(() => {
  const root = new URL("./", self.location.href);
  const controllerUrl = new URL("controller/controller.sw.js", root).href;
  let controllerLoaded = false;
  let loadFailure = null;
  try {
    importScripts(controllerUrl);
    controllerLoaded =
      typeof self.$scramjetController !== "undefined" &&
      typeof self.$scramjetController.shouldRoute === "function" &&
      typeof self.$scramjetController.route === "function";
    if (!controllerLoaded) loadFailure = "Controller imported but did not initialize";
  } catch (error) {
    loadFailure = error ? `${error.name || "Error"}: ${error.message || String(error)}` : "Unknown import failure";
    console.error("Service worker dependency failed:", controllerUrl, error);
  }

  // The relay cannot reach Cloudflare-hosted destinations: Workers may not open
  // TCP sockets to Cloudflare's own edge IPs, so those streams are refused and
  // libcurl ends with error 7 ("Could not connect to server"). The portal's ad
  // loader asks for one such file and the real endpoint answers with an empty
  // 200 anyway, so answer it here instead of letting the failed tunnel print a
  // controller error on every load.
  const MUTED_HOSTS = new Set(["greatpuppydogs.com", "www.greatpuppydogs.com"]);

  function mutedHost(url) {
    // Scramjet route: /<base>scramjet/<frameId>/<tabId>/<encoded target URL>
    const marker = "/scramjet/";
    const at = url.pathname.lastIndexOf(marker);
    if (at === -1) return null;
    const rest = url.pathname.slice(at + marker.length).split("/");
    if (rest.length < 3) return null;
    let target;
    try {
      target = new URL(decodeURIComponent(rest.slice(2).join("/")));
    } catch {
      return null;
    }
    return MUTED_HOSTS.has(target.hostname.toLowerCase()) ? target : null;
  }

  function emptyScript() {
    return new Response("", {
      status: 200,
      headers: {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  }

  self.addEventListener("message", event => {
    if (event.data !== "study-portal-sw-diagnostics") return;
    event.source?.postMessage({
      type: "study-portal-sw-diagnostics",
      loaded: controllerLoaded,
      error: loadFailure,
      controllerUrl
    });
  });

  self.addEventListener("fetch", event => {
    if (!controllerLoaded) return;
    try {
      if (mutedHost(new URL(event.request.url))) {
        event.respondWith(emptyScript());
        return;
      }
      if (self.$scramjetController.shouldRoute(event)) {
        event.respondWith(self.$scramjetController.route(event));
      }
    } catch (error) {
      console.error("Worker routing error:", error);
    }
  });

  self.addEventListener("install", () => self.skipWaiting());
  // Claiming moves this worker in front of pages the previous one was serving.
  // The page follows the takeover: it routes through whichever worker controls
  // it, and restarts once if this claim lands after its handshake. Without that
  // the routes stay with the replaced worker and every proxied asset 404s.
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
})();
