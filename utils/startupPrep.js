/**
 * What a new instance finishes before it opens its port.
 *
 * Cloud Run gives an instance full CPU while it starts, then only while a
 * request is in flight. Anything still in progress when the port opens is
 * frozen until traffic arrives — and the first request then waits for it.
 *
 * The Redis connection was the costly case: Redis is ~235ms away and a TLS
 * connection takes several round trips, so it was never ready by the time
 * the routes had loaded. Over 26 instance starts it became ready 7–485s
 * AFTER the port opened (i.e. whenever the first request showed up), often
 * after a connect timeout. That first request paid for the handshake plus
 * every command queued behind it, including the feed warm-ups: a 1.2s feed
 * open where a warm instance takes 0.3s.
 *
 * So: wait for Redis, then for the feed warm-ups, before listening. Both
 * waits are capped — a Redis outage must not stop instances from starting;
 * past the cap the instance starts anyway and behaves as it did before.
 */

/** Resolves true if `promise` settles within `ms`, false otherwise. Never rejects. */
function settledWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    Promise.resolve(promise).then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      }
    );
  });
}

/**
 * Wait for an ioredis-style client (`status`, `once`, `removeListener`) to be
 * ready. Resolves true once it is, false after `timeoutMs`. Never rejects,
 * and leaves no listener behind.
 */
function waitForReady(client, timeoutMs) {
  if (!client) return Promise.resolve(false);
  if (client.status === 'ready') return Promise.resolve(true);
  return new Promise((resolve) => {
    const onReady = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      client.removeListener('ready', onReady);
      resolve(false);
    }, timeoutMs);
    client.once('ready', onReady);
  });
}

const REDIS_WAIT_MS = 8000;
const WARM_WAIT_MS = 8000;

/**
 * @param {object} deps
 * @param {(ms: number) => Promise<boolean>} deps.redisReady - e.g. redis.whenReady
 * @param {() => Promise<any>} [deps.warm] - starts (or returns) the feed warm-up
 * @returns {Promise<{redisReady: boolean, warmed: boolean, ms: number}>} never rejects
 */
async function prepareBeforeListening({
  redisReady,
  warm,
  redisWaitMs = REDIS_WAIT_MS,
  warmWaitMs = WARM_WAIT_MS,
  log = console.log,
  now = Date.now,
} = {}) {
  const started = now();
  let ready = false;
  let warmed = false;

  try {
    ready = Boolean(await redisReady(redisWaitMs));
  } catch (err) {
    ready = false;
  }

  if (typeof warm === 'function') {
    try {
      const warming = warm();
      // Nothing to wait for (e.g. the feed routes failed to load) is not "warm".
      warmed = warming ? await settledWithin(warming, warmWaitMs) : false;
    } catch (err) {
      warmed = false;
    }
  }

  const ms = now() - started;
  log(
    `🚦 Startup prep done in ${ms}ms: Redis ${ready ? 'ready' : 'NOT ready (continuing)'}, ` +
      `feed caches ${warmed ? 'warm' : 'NOT warm (continuing)'}`
  );
  return { redisReady: ready, warmed, ms };
}

module.exports = { prepareBeforeListening, waitForReady, settledWithin, REDIS_WAIT_MS, WARM_WAIT_MS };
