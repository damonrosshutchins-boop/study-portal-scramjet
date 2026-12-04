# Study Portal — Scramjet host

A single-purpose GitHub Pages site that opens `https://hv-51-81-224-132.duckdns.org/`
through a [Scramjet](https://github.com/MercuryWorkshop/scramjet) proxy, so the page
itself is served from `github.io` and never requests that hostname directly.

The target is fixed in `boot.js` (`TARGET`). There is no address bar, no library and
no navigation UI: the page is the portal.

## How it works

GitHub Pages only serves static files, so the proxy is split in two:

| Piece | Where it runs |
| --- | --- |
| `index.html`, `boot.js`, `sw.js`, `scram/`, `controller/`, `utils/`, `libcurl/` | GitHub Pages (static) |
| Wisp tunnel (`wss://…/wisp/`) | Cloudflare Worker, already deployed at `wss://seuss-arcade-relay.damonrosshutchins.workers.dev/wisp/` |

`sw.js` loads Scramjet's controller worker and routes the requests it claims.
`boot.js` registers that worker, hands the controller the libcurl transport pointed at
the Cloudflare relay, then opens `TARGET` in a full-window iframe. Because browsers
stop an idle service worker after ~30 s and Scramjet keeps its frame routing table in
memory, the page pings the worker every 15 s; if the portal does not appear it re-sends
the controller handshake to restore the route and tries once more.

`proxy-headers.js` gives outbound requests a consistent browser-shaped header set and
drops proxy headers; `proxy-politeness.js` honours a `429`/`Retry-After` instead of
retrying straight away.

## Deploy

Everything is committed as static files, so Pages needs no build:

1. Repo settings → **Pages** → Source **Deploy from a branch**, branch `main`, folder `/`.
2. The site appears at `https://<user>.github.io/study-portal-scramjet/`.

Paths are derived from `import.meta.url` at runtime, so it works from a project page
as well as from a user page.

## Requirements and limits

- **The relay must allow this origin.** The Worker's `ALLOWED_ORIGINS` currently lists
  `https://damonrosshutchins-boop.github.io`, which covers every project page under it.
  A custom domain would have to be added to that list.
- **HTTPS is mandatory** — service workers do not run on plain HTTP, other than on
  `localhost`.
- Cloudflare Workers bill per request and per CPU-ms, and one browsing tab holds one
  long-lived WebSocket. This is fine for a single portal; it is not free hosting for a
  public proxy.
- Proxied pages get a fresh browser origin, so the portal starts signed out and its
  own service worker / PWA install will not work as it does on the real hostname.
- If the relay is down, the page shows the failure and a **Try again** button instead
  of a blank frame.

## Changing the target

Edit `TARGET` in `boot.js`. Nothing else refers to the destination.
