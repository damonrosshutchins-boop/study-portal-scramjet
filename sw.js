// Service-worker bootstrap. Scramjet's controller worker does the actual
// rewriting; this shell only loads it and routes what it claims.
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
      if (self.$scramjetController.shouldRoute(event)) {
        event.respondWith(self.$scramjetController.route(event));
      }
    } catch (error) {
      console.error("Worker routing error:", error);
    }
  });

  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
})();
