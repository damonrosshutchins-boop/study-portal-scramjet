// Rate-limit manners for the proxy transport.
//
// A destination that answers 429, or a 503 carrying Retry-After, is telling the
// request how to behave. The tunnel has no way to pass that back to the page:
// Scramjet renders the response and the browser keeps firing asset requests at
// the same host, so one "slow down" turns into a burst the host reads as abuse.
// Waiting the asked-for time and retrying the same idempotent request is what
// any well-behaved client does, and it is the difference between a soft rate
// limit and a host that starts challenging everything from this relay.
//
// What this deliberately does not do: forge clearance cookies, solve or dodge a
// challenge, rotate identities, or retry a 401/403 refusal the host meant. A
// refusal is answered by the destination and shown as such.
//
// It also recovers from one dead relay. The failure this page actually meets is
// not a clean connect error: a relay socket that stopped answering leaves the
// request in flight for minutes, and libcurl only reports it when the page is
// torn down. So the trigger is time, not an error code: every attempt runs under
// a watchdog, and an attempt that overruns it is abandoned, the relay's tunnel
// and the session that cached connections through it are evicted, and the
// request is asked once more on the new session. Dropping both is what matters.
// libcurl keeps one tunnel per relay URL in a module-level table and reuses the
// origin's TCP connection from its session, so a retry on its own just writes
// into the same dead socket. The overrunning attempt is left to settle rather
// than aborted: aborting it was seen to leave the replacement session unable to
// serve requests at all. If the retry dies too, the page is told, because at that
// point the only thing that reliably clears the tunnel is rebuilding the page.
const RETRY_STATUS = new Set([429, 503]);
const SAFE_METHODS = new Set(["GET", "HEAD"]);
const DEFAULT_ATTEMPTS = 3; // the first try plus two retries
const DEFAULT_BUDGET_MS = 8000; // longer than this and the page has moved on
const DEFAULT_WATCHDOG_MS = 8000; // headers by now, or the relay is presumed dead
const FLOOR_MS = 500;
const JITTER_MS = 400;
// A dead socket sometimes reports early instead of going quiet: 7 is a refused
// connect, 55 a send to a peer that is gone, 56 a read from one. Same death.
const RELAY_FAILURES = new Set([7, 55, 56]);
const RELAY_PAUSE_MS = 300; // let the closed socket finish tearing down
const ERROR_CODE = /failed with error code (\d+)/i;

// `request()` resolves with libcurl's raw header pairs, not a Headers object, so
// read both shapes rather than assuming one.
function headerValue(headers, name) {
  if (!headers) return "";
  const wanted = name.toLowerCase();
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value == null ? "" : String(value);
  }
  let pairs;
  try { pairs = [...headers]; } catch { return ""; }
  for (const entry of pairs) {
    if (Array.isArray(entry) && String(entry[0]).toLowerCase() === wanted) return String(entry[1] ?? "");
  }
  return "";
}

// Retry-After is either a number of seconds or an HTTP date.
function retryAfterMs(headers) {
  const value = headerValue(headers, "retry-after").trim();
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

// libcurl rejects with a TypeError carrying the numeric code ("Request failed
// with error code 7: Could not connect to server") and with a DOMException on
// abort. An abort the caller asked for is never retried.
function isRelayFailure(error) {
  const match = ERROR_CODE.exec(String((error && error.message) || ""));
  return Boolean(match) && RELAY_FAILURES.has(Number(match[1]));
}

function abortError() {
  return typeof DOMException === "function"
    ? new DOMException("The operation was aborted.", "AbortError")
    : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

function timeoutError(remote, ms) {
  const href = (remote && remote.href) || String(remote);
  return new TypeError("Request \"" + href + "\" timed out after " + ms + " ms");
}

// Rejection used only to stop waiting for an attempt, not to cancel it.
function stalledError() {
  return new Error("attempt watchdog expired");
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// `evictRelay` is supplied by the page: it drops the relay's tunnel and the
// session that cached connections through it, so the retry dials a new socket.
export function politeTransport(Base, {
  attempts = DEFAULT_ATTEMPTS,
  budgetMs = DEFAULT_BUDGET_MS,
  watchdogMs = DEFAULT_WATCHDOG_MS,
  evictRelay = () => {},
  onStall = () => {}
} = {}) {
  return class PoliteTransport extends Base {
    async request(remote, method, body, headers, signal) {
      const safe = SAFE_METHODS.has(String(method || "GET").toUpperCase());
      // One counter for every extra attempt, so a watchdog expiry spends the
      // same budget as a rate-limit pause instead of adding its own.
      let tried = 1;
      for (;;) {
        // Each attempt gets its own controller so a caller's abort still reaches
        // libcurl. The watchdog deliberately does not use it: it only stops the
        // wait, because aborting the attempt was what wedged the retry.
        const attempt = new AbortController();
        const forwardAbort = () => attempt.abort();
        let timedOut = false;
        let watchdog;
        const expiry = new Promise((_, reject) => {
          watchdog = setTimeout(() => { timedOut = true; reject(stalledError()); }, watchdogMs);
        });
        let response;
        try {
          signal?.addEventListener?.("abort", forwardAbort, { once: true });
          const pending = super.request(remote, method, body, headers, attempt.signal);
          // An abandoned attempt still settles (or does not) on its own; its
          // rejection is not this request's business any more.
          pending.catch(() => {});
          response = await Promise.race([pending, expiry]);
        } catch (error) {
          const aborted = Boolean(signal && signal.aborted);
          const dead = timedOut || isRelayFailure(error);
          // A POST may already have reached the destination and an abort was
          // asked for, so only a first-try safe method is asked again.
          const retryable = safe && tried === 1 && !aborted && dead;
          if (!retryable) {
            // A relay that stopped answering is evicted whatever happens next:
            // leaving it in place wedges every later request too.
            if (dead) evictRelay(this);
            // The retry died as well, so the tunnel cannot be repaired from
            // here. The page decides what a fresh start means; the error still
            // goes to the caller in case it does nothing.
            if (dead && !aborted) onStall();
            // The watchdog only stopped our wait; report it as the timeout it
            // was rather than as the internal rejection that ended the race.
            throw timedOut && !aborted ? timeoutError(remote, watchdogMs) : error;
          }
          tried++;
          // Give the relay socket a moment to finish closing before the new
          // session dials, then evict: dropping the tunnel alone leaves the dead
          // TCP connection cached in the session and the retry reuses it.
          await sleep(RELAY_PAUSE_MS, signal);
          evictRelay(this);
          continue;
        } finally {
          clearTimeout(watchdog);
          signal?.removeEventListener?.("abort", forwardAbort);
        }
        if (!safe || tried >= attempts || !RETRY_STATUS.has(response.status)) return response;
        const asked = retryAfterMs(response.headers);
        // A host asking for longer than the page can wait is answering, not
        // stalling: show its answer rather than waiting and asking again.
        if (asked > budgetMs) return response;
        // Honour the asked-for pause; without one, back off exponentially. The
        // 250 ms floor stops a "Retry-After: 0" from becoming a tight loop.
        const wait = Math.min(budgetMs, Math.max(250, asked || FLOOR_MS * 2 ** (tried - 1)) + Math.random() * JITTER_MS);
        // The discarded response holds a tunnel connection until its body is
        // dropped, so release it before waiting.
        try { await response.body?.cancel?.(); } catch { /* body already consumed */ }
        await sleep(wait, signal);
        tried++;
      }
    }
  };
}
