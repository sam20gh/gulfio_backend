/**
 * In-process stale-while-revalidate memo.
 *
 * For values that are the same for every caller and cheap to rebuild from
 * Mongo, but expensive to fetch from Redis on each request (Redis is ~230 ms
 * away from Cloud Run; Mongo is ~2 ms). Each instance keeps its own copy:
 *
 *   fresh  (age < ttlMs)       -> returned with no I/O
 *   stale  (age < maxStaleMs)  -> returned immediately, reloaded in the background
 *   miss   (none, or too old)  -> loaded inline; concurrent callers share one load
 *
 * A failed load is never stored: a miss rejects, and a failed background
 * reload leaves the stale copy in place so the next call tries again.
 *
 * Values are shared between callers — treat them as read-only.
 */
function createSwrMemo({ load, ttlMs, maxStaleMs = Infinity, maxEntries = 50, now = Date.now }) {
  if (typeof load !== 'function') throw new TypeError('createSwrMemo: load must be a function');

  const entries = new Map(); // key -> { value, at }
  const inFlight = new Map(); // key -> Promise<value>

  function store(key, value) {
    entries.delete(key); // re-insert so Map order tracks recency of loading
    entries.set(key, { value, at: now() });
    // Keys can come from request input; never let the memo grow without bound.
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  }

  /** Start a load for `key`, or join the one already running. */
  function refresh(key) {
    let p = inFlight.get(key);
    if (!p) {
      p = Promise.resolve()
        .then(() => load(key))
        .then((value) => {
          store(key, value);
          return value;
        })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, p);
    }
    return p;
  }

  /** @returns {Promise<{ value: any, state: 'fresh' | 'stale' | 'miss' }>} */
  async function get(key) {
    const entry = entries.get(key);
    if (entry) {
      const age = now() - entry.at;
      if (age < ttlMs) return { value: entry.value, state: 'fresh' };
      if (age < maxStaleMs) {
        refresh(key).catch(() => {}); // keep serving the stale copy on failure
        return { value: entry.value, state: 'stale' };
      }
    }
    return { value: await refresh(key), state: 'miss' };
  }

  return {
    get,
    refresh,
    size: () => entries.size,
    clear: () => entries.clear(),
  };
}

module.exports = { createSwrMemo };
