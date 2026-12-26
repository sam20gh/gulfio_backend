/**
 * Per-request step timer, for log lines only.
 *
 * The feed handlers used to log one total ("fresh cache hit in 490ms"), which
 * says nothing about where the time went: the Redis round trip (~230 ms away),
 * the Mongo lookups (~2 ms away), or the auth middlewares before the handler.
 * A timer is created per request, passed to the loaders, and its summary is
 * appended to the existing log line:
 *
 *   ⚡ pers-v2 light fresh cache hit in 490ms [pre 12ms | stats 0ms, ctx-redis 351ms, served 350ms, page 352ms, unpack 9ms]
 *
 * Steps that run concurrently each report their own wall time, so they do not
 * add up to the total — the slowest of a concurrent group is what the request
 * actually waited for.
 *
 * Timing must never change behaviour: `time()` returns or throws exactly what
 * the wrapped function does.
 */
function createStepTimer(now = Date.now) {
  const steps = []; // { name, ms, note } in completion order; note is 'failed' or null
  let pre = null;

  return {
    /** Run `fn`, record how long it took under `name`, and pass its result (or error) through. */
    async time(name, fn) {
      const start = now();
      const step = { name, ms: 0, note: null };
      try {
        return await fn();
      } catch (err) {
        step.note = 'failed';
        throw err;
      } finally {
        step.ms = now() - start;
        steps.push(step);
      }
    },

    /** Time spent before the handler ran (auth + user lookup), given the request's arrival time. */
    setPre(receivedAt, handlerStart) {
      if (typeof receivedAt === 'number' && typeof handlerStart === 'number') {
        pre = Math.max(0, handlerStart - receivedAt);
      }
    },

    /** e.g. "pre 12ms | ctx-redis 351ms, page 352ms". Empty string when nothing was recorded. */
    summary() {
      const body = steps
        .map((s) => `${s.name} ${s.ms}ms${s.note ? ` ${s.note}` : ''}`)
        .join(', ');
      if (pre === null) return body;
      return body ? `pre ${pre}ms | ${body}` : `pre ${pre}ms`;
    },
  };
}

/** Stand-in for callers that don't want timing: same interface, records nothing. */
const NO_TIMER = Object.freeze({
  time: (name, fn) => fn(),
  setPre: () => {},
  summary: () => '',
});

/** " [summary]" for appending to a log line, or "" when there is nothing to show. */
function formatSteps(timer) {
  const s = timer ? timer.summary() : '';
  return s ? ` [${s}]` : '';
}

module.exports = { createStepTimer, NO_TIMER, formatSteps };
