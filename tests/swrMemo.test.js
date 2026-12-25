/**
 * In-process stale-while-revalidate memo tests (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/swrMemo.test.js
 */

const { createSwrMemo } = require('../utils/swrMemo');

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
async function rejects(fn) {
  try {
    await fn();
    return false;
  } catch (e) {
    return true;
  }
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A loader whose calls are counted and can be held open or made to fail. */
function makeLoader() {
  const state = { calls: 0, fail: false, gate: null };
  const load = async (key) => {
    const n = ++state.calls;
    if (state.gate) await state.gate;
    if (state.fail) throw new Error('mongo down');
    return `${key}#${n}`;
  };
  return { state, load };
}
function gate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

(async () => {
  console.log('fresh / stale / miss');
  {
    let clock = 0;
    const { state, load } = makeLoader();
    const memo = createSwrMemo({ load, ttlMs: 100, maxStaleMs: 1000, now: () => clock });

    let r = await memo.get('farsi');
    assert(r.state === 'miss' && r.value === 'farsi#1', 'first call loads inline');

    clock = 99;
    r = await memo.get('farsi');
    assert(r.state === 'fresh' && r.value === 'farsi#1' && state.calls === 1, 'inside the fresh window: served from memory, no load');

    clock = 100;
    r = await memo.get('farsi');
    assert(r.state === 'stale' && r.value === 'farsi#1', 'past the fresh window: the old copy is served immediately');
    await tick();
    assert(state.calls === 2, '…and reloaded in the background');
    r = await memo.get('farsi');
    assert(r.state === 'fresh' && r.value === 'farsi#2', 'the next call gets the reloaded copy');

    clock = 100 + 1000;
    r = await memo.get('farsi');
    assert(r.state === 'miss' && r.value === 'farsi#3', 'a copy older than maxStaleMs is not served; it is reloaded inline');
  }

  console.log('keys are independent');
  {
    const { state, load } = makeLoader();
    const memo = createSwrMemo({ load, ttlMs: 100 });
    const a = await memo.get('farsi');
    const b = await memo.get('urdu');
    assert(a.value === 'farsi#1' && b.value === 'urdu#2' && state.calls === 2, 'each key has its own copy');
    assert((await memo.get('farsi')).state === 'fresh' && state.calls === 2, 'loading one key does not disturb another');
  }

  console.log('concurrent callers share one load');
  {
    const { state, load } = makeLoader();
    const g = gate();
    state.gate = g.promise;
    const memo = createSwrMemo({ load, ttlMs: 100 });
    const all = Promise.all([memo.get('farsi'), memo.get('farsi'), memo.get('farsi')]);
    await tick();
    assert(state.calls === 1, 'three simultaneous misses start one load');
    g.open();
    const results = await all;
    assert(results.every((r) => r.value === 'farsi#1' && r.state === 'miss'), 'all three get its result');
  }
  {
    let clock = 0;
    const { state, load } = makeLoader();
    const memo = createSwrMemo({ load, ttlMs: 100, now: () => clock });
    await memo.get('farsi');
    clock = 500;
    const g = gate();
    state.gate = g.promise;
    const r1 = await memo.get('farsi');
    const r2 = await memo.get('farsi');
    await tick();
    assert(r1.state === 'stale' && r2.state === 'stale' && state.calls === 2, 'repeated stale reads start only one background reload');
    g.open();
    await tick();
    assert((await memo.get('farsi')).value === 'farsi#2', 'the reload lands once');
  }

  console.log('failures are never stored');
  {
    let clock = 0;
    const { state, load } = makeLoader();
    const memo = createSwrMemo({ load, ttlMs: 100, maxStaleMs: 1000, now: () => clock });

    state.fail = true;
    assert(await rejects(() => memo.get('farsi')), 'a failed first load rejects');
    assert(memo.size() === 0, '…and stores nothing');
    state.fail = false;
    assert((await memo.get('farsi')).state === 'miss', 'the next call loads again');

    clock = 200;
    state.fail = true;
    const callsBefore = state.calls;
    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.once('unhandledRejection', onUnhandled);
    const r = await memo.get('farsi');
    await tick();
    await tick();
    process.removeListener('unhandledRejection', onUnhandled);
    assert(r.state === 'stale' && r.value === 'farsi#2', 'a failed background reload still serves the stale copy');
    assert(state.calls === callsBefore + 1 && !unhandled, '…without an unhandled rejection');
    state.fail = false;
    await memo.get('farsi');
    await tick();
    assert((await memo.get('farsi')).state === 'fresh', '…and a later reload recovers');

    clock = 200 + 5000;
    state.fail = true;
    assert(await rejects(() => memo.get('farsi')), 'past maxStaleMs a failed reload rejects instead of serving the old copy');
  }

  console.log('refresh() for warmers');
  {
    let clock = 0;
    const { state, load } = makeLoader();
    const memo = createSwrMemo({ load, ttlMs: 100, now: () => clock });
    assert((await memo.refresh('farsi')) === 'farsi#1', 'refresh loads and returns the value');
    assert((await memo.get('farsi')).state === 'fresh' && state.calls === 1, 'a warmed key is served from memory');
    clock = 50;
    await memo.refresh('farsi');
    clock = 120;
    assert((await memo.get('farsi')).state === 'fresh', 'refresh restarts the fresh window');
  }

  console.log('bounded size');
  {
    const { load } = makeLoader();
    const memo = createSwrMemo({ load, ttlMs: 100, maxEntries: 3 });
    for (const k of ['a', 'b', 'c', 'd', 'e']) await memo.get(k);
    assert(memo.size() === 3, 'never holds more than maxEntries');
    assert((await memo.get('e')).state === 'fresh', 'the newest keys are kept');
    assert((await memo.get('a')).state === 'miss', 'the oldest were dropped');
  }

  console.log('misuse');
  {
    let threw = false;
    try {
      createSwrMemo({ ttlMs: 100 });
    } catch (e) {
      threw = e instanceof TypeError;
    }
    assert(threw, 'a missing loader is rejected up front');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
