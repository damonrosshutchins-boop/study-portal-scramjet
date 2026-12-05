// Single-purpose Scramjet host.
//
// GitHub Pages is static, so the page itself cannot proxy anything. Scramjet
// rewrites the destination in the browser and sends every request through a
// Wisp tunnel; that tunnel lives on Cloudflare (see README). The page owns three
// moving parts: the service worker that intercepts the proxied traffic, the
// controller that tells it how to rewrite, and a transport that carries bytes.
import { browserLikeTransport } from "./proxy-headers.js";
import { politeTransport } from "./proxy-politeness.js?v=10";

const TARGET = "https://hv-51-81-224-132.duckdns.org/";
const WISP = "wss://seuss-arcade-relay.damonrosshutchins.workers.dev/wisp/";
const KEEPALIVE_MS = 15000;
const MAX_STARTUP_MS = 20000;
const RESTART_KEY = "study-portal-sw-restart";

const base = new URL("./", import.meta.url).pathname;
const asset = path => base + path;
const iframe = document.getElementById("app");
const splash = document.getElementById("splash");
const statusLine = document.getElementById("status");
const detailLine = document.getElementById("detail");
const retryButton = document.getElementById("retry");
const ring = document.getElementById("ring");

let controller;
let frame;
let registration;
let keepalive;
let revealed = false;

function say(text, detail) {
  statusLine.textContent = text;
  if (detail) {
    detailLine.textContent = detail;
    detailLine.hidden = false;
  } else {
    detailLine.hidden = true;
  }
  console.info("[Study Portal]", text, detail || "");
}

function fail(error) {
  const message = error?.message || String(error);
  console.error("[Study Portal] failed:", error);
  ring.style.display = "none";
  statusLine.textContent = "The portal could not be loaded.";
  detailLine.textContent = message;
  detailLine.hidden = false;
  retryButton.hidden = false;
}

function timeout(promise, name, ms = MAX_STARTUP_MS) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(name + " timed out after " + Math.round(ms / 1000) + "s")), ms))
  ]);
}

function loadScript(src) {
  return timeout(new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load " + src));
    document.head.append(script);
  }), "Loading " + src);
}

function waitActivated(worker, ms = 10000) {
  if (worker.state === "activated") return Promise.resolve();
  return timeout(new Promise(resolve => {
    const onChange = () => {
      if (worker.state !== "activated") return;
      worker.removeEventListener("statechange", onChange);
      resolve();
    };
    worker.addEventListener("statechange", onChange);
  }), "Service-worker activation", ms);
}

// A worker that swallowed an importScripts error installs fine but cannot
// handshake, so ask it directly instead of guessing from registration state.
// A freshly registered worker drops messages until it is activated, so keep
// asking rather than sending once.
function checkWorker(worker) {
  return new Promise((resolve, reject) => {
    let interval, deadline;
    const finish = (settle, value) => {
      clearInterval(interval);
      clearTimeout(deadline);
      navigator.serviceWorker.removeEventListener("message", onMessage);
      settle(value);
    };
    const onMessage = event => {
      if (event.data?.type !== "study-portal-sw-diagnostics") return;
      if (event.data.loaded) finish(resolve);
      else finish(reject, new Error("Service worker could not load its controller: " +
        (event.data.error || "unknown error")));
    };
    const ask = () => {
      try { worker.postMessage("study-portal-sw-diagnostics"); }
      catch (error) { finish(reject, error); }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    interval = setInterval(ask, 400);
    deadline = setTimeout(() =>
      finish(reject, new Error("Service-worker handshake timed out")), 12000);
    ask();
  });
}

// An update installs a new worker while an older one is still driving the page,
// and the registration reports the new one as active before it serves anything.
// Handing the routes to the wrong worker leaves them in a worker that never sees
// a request, so the page routes through whichever worker controls it; if that
// worker is then replaced, the page restarts instead of 404ing every asset.
function watchForTakeover() {
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (revealed) return;
    const last = Number(sessionStorage.getItem(RESTART_KEY) || 0);
    if (Date.now() - last < 15000) return;
    sessionStorage.setItem(RESTART_KEY, String(Date.now()));
    document.getElementById("app")?.remove();
    location.reload();
  });
}

// libcurl keeps one tunnel per relay URL in a module-level registry, so a socket
// that stopped answering is handed to every later request. Removing the entry
// and closing the socket is what lets the retry dial a fresh connection; without
// it the retry only queues behind the same dead tunnel.
function forgetRelay(api) {
  const registry = api?.wisp?.wisp_connections;
  if (!registry) return;
  for (const key of Object.keys(registry)) {
    const connection = registry[key];
    delete registry[key];
    try { connection?.ws?.close(); } catch { /* socket already gone */ }
  }
}

// Dropping the tunnel is not enough on its own. libcurl caches the origin's TCP
// connection inside its session and never hears that the socket under it died,
// so the retry would keep writing into the same dead connection. A fresh session
// starts with an empty connection cache and dials again through the new tunnel.
// The old session is abandoned rather than closed: its close() runs on a timer,
// empties the session pointer, and leaves the 0 ms event loop calling into wasm
// with nothing, which faults the whole runtime. Its loop is stopped here and its
// requests are settled by their own watchdogs. A burst of requests that all
// notice the same dead relay shares one eviction instead of stacking sessions.
let lastEviction = 0;
function evictRelay(api, client) {
  forgetRelay(api);
  const session = client?.session;
  if (!session || Date.now() - lastEviction < 2000) return;
  lastEviction = Date.now();
  try { clearInterval(session.event_loop); session.event_loop = null; } catch { /* already stopped */ }
  try { client.session = new session.constructor({ proxy: client.proxy }); }
  catch { /* transport is shutting down */ }
}

// The retry above is the repair; this is the reset. Once a request has been
// abandoned mid-flight, libcurl's socket layer stops serving the replacement
// session, so the only thing that reliably clears the relay is starting the page
// over. One automatic restart a minute, then the page stays put and reports the
// failure instead of reloading in a loop.
const STALL_KEY = "study-portal-stall";
function restartAfterStall() {
  const last = Number(sessionStorage.getItem(STALL_KEY) || 0);
  if (Date.now() - last < 60000) return;
  sessionStorage.setItem(STALL_KEY, String(Date.now()));
  say("Reconnecting the relay…", "The tunnel stopped answering; restarting the portal.");
  document.getElementById("app")?.remove();
  setTimeout(() => location.reload(), 50);
}

function pingWorker() {
  try {
    const worker = navigator.serviceWorker.controller || registration?.active;
    worker?.postMessage({ type: "study-portal-sw-keepalive" });
  } catch { /* worker asleep */ }
}

// Browsers stop an idle worker after ~30s and Scramjet keeps its frame routing
// table in memory, so a restarted worker has forgotten this page's prefix and
// the next navigation would land on Pages' 404 instead of the proxy. Sending
// the controller handshake again restores the prefix.
function reestablish() {
  try {
    if (typeof controller.setupMessagePort === "function") controller.setupMessagePort();
    else pingWorker();
  } catch (error) {
    console.warn("[Study Portal] route handshake failed:", error);
  }
}

async function start() {
  if (!window.isSecureContext || !navigator.serviceWorker) {
    throw new Error("This browser cannot run the proxy here (service workers need HTTPS).");
  }

  say("Registering the service worker…");
  registration = await timeout(
    navigator.serviceWorker.register(asset("sw.js"), { scope: base, updateViaCache: "none" }),
    "Service-worker registration");
  // Registering only starts the update check; awaiting it makes a new worker
  // visible as `installing` here instead of landing mid-load.
  await registration.update().catch(() => {});
  // A worker installed by an update cannot replace the page that is still open,
  // so it stays waiting and controlling the load through it here would only
  // stall: give it a moment, then use whatever worker already controls the page.
  const pending = registration.installing || registration.waiting;
  if (pending) await waitActivated(pending, 4000).catch(() => {});
  await timeout(navigator.serviceWorker.ready, "Service-worker activation");
  const worker = navigator.serviceWorker.controller || registration.active;
  if (!worker) throw new Error("The service worker is not active. Reload and try again.");
  await checkWorker(worker);
  watchForTakeover();

  say("Loading the proxy…");
  for (const src of [
    asset("scram/scramjet.js"),
    asset("controller/controller.api.js"),
    asset("utils/scramjet-utils.js")
  ]) await loadScript(src);
  if (typeof window.$scramjetController?.Controller !== "function") {
    throw new Error("The Scramjet controller did not initialize.");
  }

  say("Connecting to the relay…");
  const transportModule = await timeout(import(asset("libcurl/index.js") + "?v=2"), "Loading the transport");
  const LibcurlClient = transportModule.default;
  if (typeof LibcurlClient !== "function") throw new Error("The transport module did not export a client.");
  const Transport = politeTransport(browserLikeTransport(LibcurlClient), {
    evictRelay: client => evictRelay(transportModule.libcurl, client),
    onStall: restartAfterStall
  });
  const transport = new Transport({ wisp: WISP });

  say("Starting Scramjet…");
  controller = new window.$scramjetController.Controller({
    serviceworker: worker,
    transport,
    config: {
      scramjetPath: asset("scram/scramjet.js"),
      wasmPath: asset("scram/scramjet.wasm"),
      injectPath: asset("controller/controller.inject.js"),
      prefix: base + "scramjet/"
    }
  });
  if (typeof controller.wait === "function") {
    await timeout(controller.wait(), "Scramjet initialization (worker handshake, WebAssembly, storage)", 30000);
  }
  keepalive = setInterval(pingWorker, KEEPALIVE_MS);

  say("Opening the portal…");
  // One handle per iframe, for the life of the page: Scramjet stamps the
  // routing prefix when the handle is made, and a second handle leaves requests
  // matching no frame ("No frame found for request").
  frame = controller.createFrame(iframe);
  await timeout(Promise.resolve(frame.go(TARGET)), "Opening the portal");
  if (await waitForContent(30000)) { reveal(); return; }

  // One recovery attempt, for a route lost while the worker idled.
  say("Reconnecting the proxy route…");
  reestablish();
  await new Promise(resolve => setTimeout(resolve, 500));
  await timeout(Promise.resolve(frame.go(TARGET)), "Reopening the portal");
  if (await waitForContent(25000)) { reveal(); return; }
  throw new Error("The portal did not finish loading through the proxy.");
}

function frameState() {
  try {
    const doc = iframe.contentDocument;
    if (!doc) return "loading";
    const title = (doc.title || "").trim();
    const text = (doc.body?.textContent || "").slice(0, 400);
    if (/Page not found|GitHub Pages/i.test(title) || /Internal Service Worker Error/i.test(text)) return "failed";
    if (doc.readyState !== "complete") return "loading";
    return title || text.trim() ? "loaded" : "loading";
  } catch {
    return "loading";
  }
}

async function waitForContent(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const state = frameState();
    if (state === "loaded") return true;
    if (state === "failed") return false;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

function reveal() {
  revealed = true;
  say("Ready");
  splash.classList.add("fade");
  setTimeout(() => { splash.hidden = true; }, 250);
  iframe.focus();
}

retryButton.addEventListener("click", () => location.reload());

start().catch(fail);
