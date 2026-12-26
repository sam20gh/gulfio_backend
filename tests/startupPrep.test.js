/**
 * Startup preparation tests (pure logic — fake Redis client, no Mongo, no network).
 * Run: node tests/startupPrep.test.js
 */

const { EventEmitter } = require('events');
const { prepareBeforeListening, waitForReady, settledWithin } = require('../utils/startupPrep');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) {
    passed++;
    console.log('  ✓', msg);
  } else {
    failed++;
    console.error('  ✗', msg);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timed = async (fn) => {
  const t = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t };
};
function fakeClient(status = 'connecting') {
  const c = new EventEmitter();
  c.status = status;
  c.becomeReady = () => {
    c.status = 'ready';
    c.emit('ready');
  };
  return c;
}

(async () => {
  console.log('waitForReady');
  {
    const r = await timed(() => waitForReady(fakeClient('ready'), 1000));
    assert(r.value === true && r.ms < 20, 'an already-ready client resolves true at once');
  }
  {
    const c = fakeClient();
    setTimeout(c.becomeReady, 40);
    const r = await timed(() => waitForReady(c, 1000));
    assert(r.value === true && r.ms >= 30 && r.ms < 300, `resolves true when the client becomes ready (${r.ms} ms)`);
    assert(c.listenerCount('ready') === 0, '…and leaves no listener behind');
  }
  {
    const c = fakeClient();
    const r = await timed(() => waitForReady(c, 60));
    assert(r.value === false && r.ms >= 50 && r.ms < 300, `resolves false at the timeout when it never connects (${r.ms} ms)`);
    assert(c.listenerCount('ready') === 0, '…and leaves no listener behind');
    c.becomeReady();
    assert(true, '…a late "ready" after the timeout is harmless');
  }
  {
    const c = fakeClient();
    setTimeout(() => c.emit('error', new Error('connect ETIMEDOUT')), 10);
    c.on('error', () => {});
    setTimeout(c.becomeReady, 60);
    const r = await waitForReady(c, 1000);
    assert(r === true, 'a failed first attempt followed by a reconnect still resolves true');
  }
  {
    assert((await waitForReady(null, 1000)) === false, 'no client (Redis not configured) resolves false at once');
  }

  console.log('settledWithin');
  {
    assert((await settledWithin(sleep(20), 500)) === true, 'true when the work finishes in time');
    assert((await settledWithin(sleep(300), 30)) === false, 'false when it does not');
    assert((await settledWithin(Promise.reject(new Error('x')), 500)) === true, 'a rejection counts as finished and does not throw');
    assert((await settledWithin(undefined, 500)) === true, 'a non-promise counts as finished');
  }

  console.log('prepareBeforeListening');
  {
    const order = [];
    const logs = [];
    const r = await prepareBeforeListening({
      redisReady: async (ms) => {
        order.push(`redis(${ms})`);
        await sleep(30);
        order.push('redis ready');
        return true;
      },
      warm: async () => {
        order.push('warm start');
        await sleep(30);
        order.push('warm done');
      },
      redisWaitMs: 500,
      warmWaitMs: 500,
      log: (m) => logs.push(m),
    });
    assert(r.redisReady === true && r.warmed === true, 'reports Redis ready and caches warm');
    assert(order.join(' > ') === 'redis(500) > redis ready > warm start > warm done', 'waits for Redis first, then for the warm-up');
    assert(r.ms >= 50, `takes as long as both steps (${r.ms} ms)`);
    assert(logs.length === 1 && /Redis ready, feed caches warm/.test(logs[0]), 'logs one summary line');
  }
  {
    const logs = [];
    const r = await timed(() =>
      prepareBeforeListening({
        redisReady: (ms) => sleep(ms).then(() => false), // Redis is down
        warm: () => sleep(10_000), // warm-up stuck behind it
        redisWaitMs: 60,
        warmWaitMs: 60,
        log: (m) => logs.push(m),
      })
    );
    assert(r.value.redisReady === false && r.value.warmed === false, 'a Redis outage is reported, not thrown');
    assert(r.ms < 400, `…and startup continues after the caps (${r.ms} ms, caps 60 + 60)`);
    assert(/Redis NOT ready \(continuing\), feed caches NOT warm \(continuing\)/.test(logs[0]), '…with a log line that says so');
  }
  {
    const r = await prepareBeforeListening({
      redisReady: () => {
        throw new Error('boom');
      },
      warm: () => {
        throw new Error('routes failed to load');
      },
      log: () => {},
    });
    assert(r.redisReady === false && r.warmed === false, 'throwing dependencies never reject the startup step');
  }
  {
    const r = await prepareBeforeListening({ redisReady: async () => true, warm: () => Promise.reject(new Error('x')), log: () => {} });
    assert(r.redisReady === true && r.warmed === true, 'a warm-up that rejects still lets startup proceed');
  }
  {
    const r = await prepareBeforeListening({ redisReady: async () => true, warm: () => null, log: () => {} });
    assert(r.warmed === false, 'nothing to warm is reported as not warm');
    const none = await prepareBeforeListening({ redisReady: async () => true, log: () => {} });
    assert(none.redisReady === true && none.warmed === false, 'the warm-up is optional');
  }
  {
    let clock = 1000;
    const r = await prepareBeforeListening({ redisReady: async () => { clock += 1234; return true; }, log: () => {}, now: () => clock });
    assert(r.ms === 1234, 'elapsed time comes from the injected clock');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
