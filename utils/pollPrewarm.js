/**
 * Background queue that writes polls for feed stories before anyone opens
 * them. A poll is written by the LLM (~2 s); done inline, that is what a
 * reader waits for on the first open of every article.
 *
 * The queue only decides WHAT to generate and HOW MUCH. It knows nothing
 * about Mongo or the LLM — both are passed in — so the limits can be tested
 * on their own:
 *
 *   perPage      only the first N stories of a page are considered
 *   perHour      generations started per rolling hour (per instance)
 *   concurrency  generations running at once
 *   maxQueue     stories waiting; beyond this, the oldest are dropped
 *   failureLimit consecutive failures before pausing for `pauseMs`
 *                (the LLM account running out of credit must not turn into
 *                a stream of failing calls)
 *
 * The newest page goes to the front of the queue, in feed order: its stories
 * are the ones on a reader's screen right now, while an older page may
 * already have been replaced by a refresh.
 *
 * `enqueue` never throws and never waits: it is called on the way out of a
 * feed response.
 */

const HOUR_MS = 60 * 60 * 1000;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const NEVER_AGAIN = Infinity;

function createPollPrewarmer({
  findExisting, // async (ids: string[]) => iterable of the ids that already have a poll
  generate, // async (id: string) => true when nothing is left to do for the story, false when generation failed
  perPage = 12,
  perHour = 200,
  concurrency = 6,
  maxQueue = 40,
  rememberMax = 5000,
  retryAfterMs = 10 * 60 * 1000,
  failureLimit = 3,
  pauseMs = 10 * 60 * 1000,
  now = Date.now,
  onEvent = () => {},
} = {}) {
  if (typeof findExisting !== 'function' || typeof generate !== 'function') {
    throw new TypeError('createPollPrewarmer needs findExisting and generate');
  }

  // id → time after which the story may be looked at again (NEVER_AGAIN once
  // it has a poll). Insertion-ordered, so the oldest entries are evicted first.
  const settled = new Map();
  const reserved = new Set(); // being looked up, waiting, or generating
  const queue = [];
  let active = 0;
  let lookups = 0;
  let starts = [];
  let failures = 0;
  let pausedUntil = 0;
  let idleWaiters = [];

  const emit = (name, detail) => {
    try {
      onEvent(name, detail);
    } catch {
      /* reporting must never break the queue */
    }
  };

  function remember(id, until) {
    settled.delete(id);
    settled.set(id, until);
    while (settled.size > rememberMax) settled.delete(settled.keys().next().value);
  }

  function startedLastHour() {
    const since = now() - HOUR_MS;
    if (starts.length && starts[0] <= since) starts = starts.filter((t) => t > since);
    return starts.length;
  }

  function dropQueue(reason) {
    if (!queue.length) return;
    const dropped = queue.splice(0, queue.length);
    dropped.forEach((id) => reserved.delete(id));
    emit('dropped', { reason, count: dropped.length });
  }

  function settleIdle() {
    if (active || lookups || queue.length || !idleWaiters.length) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  function finish(id, ok) {
    active--;
    reserved.delete(id);
    if (ok) {
      failures = 0;
      remember(id, NEVER_AGAIN);
    } else {
      remember(id, now() + retryAfterMs);
      failures++;
      if (failures >= failureLimit) {
        failures = 0;
        pausedUntil = now() + pauseMs;
        emit('paused', { until: pausedUntil });
        dropQueue('paused');
      }
    }
    pump();
    settleIdle();
  }

  function pump() {
    while (active < concurrency && queue.length) {
      if (now() < pausedUntil) return dropQueue('paused');
      if (startedLastHour() >= perHour) {
        emit('budget', { perHour });
        return dropQueue('budget');
      }
      const id = queue.shift();
      active++;
      starts.push(now());
      Promise.resolve()
        .then(() => generate(id))
        .then(
          (ok) => finish(id, !!ok),
          () => finish(id, false)
        );
    }
  }

  /**
   * Offer a page of story ids, in feed order. Returns how many were taken
   * for a closer look (0 when there is nothing new, or while paused).
   */
  function enqueue(ids) {
    try {
      if (!Array.isArray(ids) || now() < pausedUntil) return 0;
      const fresh = [];
      for (const raw of ids.slice(0, perPage)) {
        const id = raw == null ? '' : String(raw);
        if (!OBJECT_ID.test(id) || reserved.has(id)) continue;
        const until = settled.get(id);
        if (until !== undefined && now() < until) continue;
        reserved.add(id);
        fresh.push(id);
      }
      if (!fresh.length) return 0;

      lookups++;
      Promise.resolve()
        .then(() => findExisting(fresh))
        .then((existing) => {
          const have = new Set([...(existing || [])].map(String));
          const missing = [];
          for (const id of fresh) {
            if (have.has(id)) {
              reserved.delete(id);
              remember(id, NEVER_AGAIN);
            } else {
              missing.push(id);
            }
          }
          // Newest page first; what no longer fits falls off the old end.
          queue.unshift(...missing);
          if (queue.length > maxQueue) {
            const dropped = queue.splice(maxQueue);
            dropped.forEach((id) => reserved.delete(id));
            emit('dropped', { reason: 'full', count: dropped.length });
          }
        })
        .catch((err) => {
          fresh.forEach((id) => reserved.delete(id));
          emit('error', { message: err && err.message });
        })
        .then(() => {
          lookups--;
          pump();
          settleIdle();
        });
      return fresh.length;
    } catch (err) {
      emit('error', { message: err && err.message });
      return 0;
    }
  }

  /** Resolves once nothing is being looked up, waiting or generating. */
  function idle() {
    if (!active && !lookups && !queue.length) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  function stats() {
    return {
      waiting: queue.length,
      active,
      startedLastHour: startedLastHour(),
      remembered: settled.size,
      pausedUntil: now() < pausedUntil ? pausedUntil : 0,
    };
  }

  return { enqueue, idle, stats };
}

module.exports = { createPollPrewarmer };
