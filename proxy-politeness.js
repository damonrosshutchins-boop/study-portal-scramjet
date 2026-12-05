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
// It also retries one connection failure. A tunnel that is suspended (a page
// coming back from sleep, a socket the browser parked) rejects the requests in
// flight with libcurl's connect error, which Scramjet turns into a 500 for
// whatever happened to be in flight. The socket is gone, not the destination, so
// asking once more over the transport's next connection is an ordinary answer.
const RETRY_STATUS = new Set([429, 503]);
const SAFE_METHODS = new Set(["GET", "HEAD"]);
const DEFAULT_ATTEMPTS = 3; // the first try plus two retries
const DEFAULT_BUDGET_MS = 8000; // longer than this and the page has moved on
const FLOOR_MS = 500;
const JITTER_MS = 400;
const CONNECT_FAILURES = new Set([7]); // CURLE_COULDNT_CONNECT
const CONNECT_PAUSE_MS = 300; // a wake-up hedge; libcurl dials only when asked again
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
// abort. An abort is what the caller asked for and is never retried.
function isAbort(error, signal) {
  return Boolean(signal && signal.aborted) || Boolean(error && error.name === "AbortError");
}

function isConnectFailure(error) {
  const match = ERROR_CODE.exec(String((error && error.message) || ""));
  return Boolean(match) && CONNECT_FAILURES.has(Number(match[1]));
}

function abortError() {
  return typeof DOMException === "function"
    ? new DOMException("The operation was aborted.", "AbortError")
    : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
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

export function politeTransport(Base, { attempts = DEFAULT_ATTEMPTS, budgetMs = DEFAULT_BUDGET_MS } = {}) {
  return class PoliteTransport extends Base {
    async request(remote, method, body, headers, signal) {
      const safe = SAFE_METHODS.has(String(method || "GET").toUpperCase());
      // One counter for every extra attempt, so a connect failure spends the
      // same budget as a rate-limit pause instead of adding its own.
      let tried = 1;
      for (;;) {
        let response;
        try {
          response = await super.request(remote, method, body, headers, signal);
        } catch (error) {
          // A POST may already have reached the destination and an abort was
          // asked for, so only a first-try safe method is asked again. No
          // reconnect is scheduled: libcurl dials lazily, so the retried
          // request opens the new socket, and the pause only gives a suspended
          // page a moment to wake before it is asked again.
          const retryable = safe && tried === 1 && isConnectFailure(error) && !isAbort(error, signal);
          if (!retryable) throw error;
          tried++;
          await sleep(CONNECT_PAUSE_MS, signal);
          continue;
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
