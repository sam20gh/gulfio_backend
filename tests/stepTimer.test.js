/**
 * Step timer tests (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/stepTimer.test.js
 */

const { createStepTimer, NO_TIMER, formatSteps } = require('../utils/stepTimer');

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

/** A clock the test moves by hand. */
function fakeClock() {
  let t = 1000;
  return { now: () => t, advance: (ms) => (t += ms) };
}
const defer = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

(async () => {
  console.log('timing never changes behaviour');
  {
    const timer = createStepTimer();
    const value = { some: 'object' };
    assert((await timer.time('a', async () => value)) === value, 'returns exactly what the async function resolves to');
    assert((await timer.time('b', () => 42)) === 42, 'returns the value of a plain (non-async) function');
    assert((await timer.time('c', () => null)) === null, 'passes null through');
    const boom = new Error('redis down');
    let caught = null;
    try {
      await timer.time('d', async () => {
        throw boom;
      });
    } catch (e) {
      caught = e;
    }
    assert(caught === boom, 'rethrows the same error object');
    assert(timer.summary().includes('d ') && timer.summary().includes('failed'), 'a failed step is still recorded, marked failed');
  }

  console.log('durations');
  {
    const clock = fakeClock();
    const timer = createStepTimer(clock.now);
    await timer.time('page', async () => clock.advance(352));
    await timer.time('unpack', async () => clock.advance(9));
    assert(timer.summary() === 'page 352ms, unpack 9ms', `sequential steps, in order — "${timer.summary()}"`);
  }
  {
    const clock = fakeClock();
    const timer = createStepTimer(clock.now);
    const slow = defer();
    const fast = defer();
    const both = Promise.all([timer.time('ctx-redis', () => slow.promise), timer.time('stats', () => fast.promise)]);
    clock.advance(1);
    fast.resolve();
    await fast.promise;
    await Promise.resolve();
    clock.advance(350);
    slow.resolve();
    await both;
    assert(timer.summary() === 'stats 1ms, ctx-redis 351ms', `concurrent steps each report their own wall time — "${timer.summary()}"`);
  }

  console.log('time before the handler');
  {
    const timer = createStepTimer();
    timer.setPre(1000, 1012);
    assert(timer.summary() === 'pre 12ms', 'shown on its own when no step ran');
    await timer.time('page', () => 1);
    assert(/^pre 12ms \| page \d+ms$/.test(timer.summary()), `shown ahead of the steps — "${timer.summary()}"`);
  }
  {
    const timer = createStepTimer();
    timer.setPre(undefined, 1012);
    assert(timer.summary() === '', 'left out when the arrival time is unknown');
    timer.setPre(2000, 1012);
    assert(timer.summary() === 'pre 0ms', 'never negative');
  }

  console.log('formatting for log lines');
  {
    const timer = createStepTimer();
    assert(formatSteps(timer) === '', 'nothing recorded → nothing appended');
    assert(formatSteps(undefined) === '' && formatSteps(NO_TIMER) === '', 'no timer → nothing appended');
    await timer.time('page', () => 1);
    assert(/^ \[page \d+ms\]$/.test(formatSteps(timer)), `appended in brackets with a leading space — "${formatSteps(timer)}"`);
  }

  console.log('NO_TIMER');
  {
    const p = NO_TIMER.time('x', () => 7);
    assert(p === 7, 'runs the function and returns its result directly (no extra await)');
    let threw = false;
    try {
      NO_TIMER.time('x', () => {
        throw new Error('sync');
      });
    } catch (e) {
      threw = true;
    }
    assert(threw, 'lets errors through');
    NO_TIMER.setPre(1, 2);
    assert(NO_TIMER.summary() === '', 'records nothing');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
