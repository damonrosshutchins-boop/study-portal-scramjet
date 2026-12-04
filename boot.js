// Single-purpose Scramjet host.
//
// GitHub Pages is static, so the page itself cannot proxy anything. Scramjet
// rewrites the destination in the browser and sends every request through a
// Wisp tunnel; that tunnel lives on Cloudflare (see README). The page owns three
// moving parts: the service worker that intercepts the proxied traffic, the
// controller that tells it how to rewrite, and a transport that carries bytes.
import { browserLikeTransport } from "./proxy-headers.js";
import { politeTransport } from "./proxy-politeness.js";

const TARGET = "https://hv-51-81-224-132.duckdns.org/";
const WISP = "wss://seuss-arcade-relay.damonrosshutchins.workers.dev/wisp/";
const KEEPALIVE_MS = 15000;
const MAX_STARTUP_MS = 20000;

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
let keepalive;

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

function waitActivated(worker) {
  if (worker.state === "activated") return Promise.resolve();
  return timeout(new Promise(resolve => {
    const onChange = () => {
      if (worker.state !== "activated") return;
      worker.removeEventListener("statechange", onChange);
      resolve();
    };
    worker.addEventListener("statechange", onChange);
  }), "Service-worker activation", 10000);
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

function pingWorker() {
  try {
    const worker = navigator.serviceWorker.controller || registration?.active;
    worker?.postMessage({ type: "study-portal-sw-keepalive" });
  } catch { /* worker asleep */ }
}

let registration;
let proxyPrefix;

// Browsers stop an idle worker after ~30s and Scramjet keeps its frame routing
// table in memory, so a restarted worker answers proxied navigations with the
// static host's 404. A routed request is answered by the worker; a 404 comes
// from Pages itself.
async function probeRouting(prefix) {
  try {
    const response = await fetch(new URL(prefix + "route-check", location.href).href, {
      cache: "no-store",
      signal: AbortSignal.timeout(2500)
    });
    return response.status !== 404;
  } catch {
    return false;
  }
}

async function ensureRouting(prefix) {
  if (await probeRouting(prefix)) return true;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      if (typeof controller.setupMessagePort === "function") controller.setupMessagePort();
      else pingWorker();
    } catch (error) {
      console.warn("[Study Portal] route handshake failed:", error);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    if (await probeRouting(prefix)) return true;
  }
  return false;
}

async function start() {
  if (!window.isSecureContext || !navigator.serviceWorker) {
    throw new Error("This browser cannot run the proxy here (service workers need HTTPS).");
  }

  say("Registering the service worker…");
  registration = await timeout(
    navigator.serviceWorker.register(asset("sw.js"), { scope: base, updateViaCache: "none" }),
    "Service-worker registration");
  const pending = registration.installing || registration.waiting;
  if (pending) await waitActivated(pending);
  await timeout(navigator.serviceWorker.ready, "Service-worker activation");
  const worker = registration.active || (await navigator.serviceWorker.getRegistration(base))?.active;
  if (!worker) throw new Error("The service worker is not active. Reload and try again.");
  await checkWorker(worker);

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
  const transportModule = await timeout(import(asset("libcurl/index.js")), "Loading the transport");
  const LibcurlClient = transportModule.default;
  if (typeof LibcurlClient !== "function") throw new Error("The transport module did not export a client.");
  const Transport = politeTransport(browserLikeTransport(LibcurlClient));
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
  proxyPrefix = controller.prefix || base + "scramjet/";
  keepalive = setInterval(pingWorker, KEEPALIVE_MS);

  say("Opening the portal…");
  if (!await ensureRouting(proxyPrefix)) {
    throw new Error("The proxy route is not active. Reload the page and try again.");
  }
  // One handle per iframe, for the life of the page: Scramjet stamps the
  // routing prefix when the handle is made, and a second handle leaves requests
  // matching no frame ("No frame found for request").
  frame = controller.createFrame(iframe);
  await timeout(Promise.resolve(frame.go(TARGET)), "Opening the portal");
  if (await waitForContent(30000)) { reveal(); return; }

  // One recovery attempt: a route lost between the probe and the navigation
  // shows up as the host's 404 page.
  say("Reconnecting the proxy route…");
  if (await ensureRouting(proxyPrefix)) {
    await timeout(Promise.resolve(frame.go(TARGET)), "Reopening the portal");
    if (await waitForContent(25000)) { reveal(); return; }
  }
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
  say("Ready");
  splash.classList.add("fade");
  setTimeout(() => { splash.hidden = true; }, 250);
  iframe.focus();
}

retryButton.addEventListener("click", () => location.reload());

start().catch(fail);
