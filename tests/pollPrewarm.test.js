/**
 * Poll pre-generation queue + poll content parsing (pure logic — no Mongo, no LLM, no network).
 * Run: node tests/pollPrewarm.test.js
 */

const { createPollPrewarmer } = require('../utils/pollPrewarm');
const { parsePollContent, fallbackFor, excerpt } = require('../services/pollService');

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
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Let held generations through until the queue is empty. */
async function drain(w, q) {
  for (;;) {
    await tick();
    await tick();
    const { active, waiting } = q.stats();
    if (!w.waiting.length && !active && !waiting) break;
    w.release();
  }
  await q.idle();
}
// A promise that never settles ends the process quietly; make that a failure.
let finished = false;
process.on('exit', () => {
  if (!finished) {
    console.error('  ✗ the test run ended before the summary (a step never completed)');
    process.exitCode = 1;
  }
});
const id = (n) => n.toString(16).padStart(24, '0');
const ids = (from, count) => Array.from({ length: count }, (_, i) => id(from + i));

/** A fake world: which stories have polls, and an LLM that can be held open or made to fail. */
function makeWorld({ existing = [], fail = () => false, hold = false, lookupFails = false } = {}) {
  const world = {
    existing: new Set(existing),
    generated: [],
    lookups: [],
    running: 0,
    peak: 0,
    waiting: [],
    events: [],
    clock: 1_000_000,
    release() {
      const pending = world.waiting;
      world.waiting = [];
      pending.forEach((go) => go());
    },
  };
  world.deps = {
    now: () => world.clock,
    onEvent: (name, detail) => world.events.push({ name, ...detail }),
    findExisting: async (list) => {
      world.lookups.push(list);
      if (lookupFails) throw new Error('mongo down');
      return list.filter((x) => world.existing.has(x));
    },
    generate: async (storyId) => {
      world.running++;
      world.peak = Math.max(world.peak, world.running);
      if (hold) await new Promise((go) => world.waiting.push(go));
      else await tick();
      world.running--;
      if (fail(storyId)) return false;
      world.generated.push(storyId);
      world.existing.add(storyId);
      return true;
    },
  };
  return world;
}

(async () => {
  console.log('what gets generated');
  {
    const w = makeWorld({ existing: [id(2), id(5)] });
    const q = createPollPrewarmer({ ...w.deps, perPage: 12 });
    const taken = q.enqueue(ids(1, 20));
    await q.idle();
    assert(taken === 12, 'only the first 12 stories of a page are considered');
    assert(w.generated.length === 10 && !w.generated.includes(id(2)) && !w.generated.includes(id(5)), 'stories that already have a poll are skipped');
    assert(w.generated.every((x) => ids(1, 12).includes(x)), 'nothing beyond the first 12 is generated');
    assert(w.generated[0] === id(1) && w.generated[1] === id(3), 'the top of the feed goes first');
    assert(w.lookups.length === 1 && w.lookups[0].length === 12, 'one lookup for the whole page');
  }
  {
    const w = makeWorld();
    const q = createPollPrewarmer({ ...w.deps });
    q.enqueue(ids(1, 12));
    await q.idle();
    const again = q.enqueue(ids(1, 12));
    await q.idle();
    assert(again === 0 && w.lookups.length === 1 && w.generated.length === 12, 'the same page offered again costs nothing (no lookup, no generation)');
    const partly = q.enqueue([...ids(1, 6), ...ids(50, 6)]);
    await q.idle();
    assert(partly === 6 && w.generated.length === 18, 'a refreshed page only adds its new stories');
  }
  {
    const w = makeWorld();
    const q = createPollPrewarmer({ ...w.deps });
    const taken = q.enqueue([null, undefined, '', 'not-an-id', 42, {}, id(7), { toString: () => id(8) }, id(7)]);
    await q.idle();
    assert(taken === 2 && w.generated.join() === [id(7), id(8)].join(), 'invalid ids are ignored, ObjectId-like values accepted, repeats collapsed');
    assert(q.enqueue(null) === 0 && q.enqueue('abc') === 0 && q.enqueue(undefined) === 0 && q.enqueue([]) === 0, 'a non-list or empty page is a no-op');
  }

  console.log('limits');
  {
    const w = makeWorld({ hold: true });
    const q = createPollPrewarmer({ ...w.deps, concurrency: 2 });
    q.enqueue(ids(1, 12));
    await tick();
    await tick();
    assert(w.running === 2 && q.stats().active === 2 && q.stats().waiting === 10, 'two generations run at once, the rest wait');
    const dup = q.enqueue(ids(1, 12));
    assert(dup === 0, 'stories already waiting or generating are not taken twice');
    await drain(w, q);
    assert(w.peak === 2 && w.generated.length === 12, 'concurrency never exceeds the limit');
  }
  {
    const w = makeWorld();
    const q = createPollPrewarmer({ ...w.deps, perHour: 5 });
    q.enqueue(ids(1, 12));
    await q.idle();
    assert(w.generated.length === 5, 'the hourly limit stops generation');
    assert(w.events.some((e) => e.name === 'budget') && q.stats().waiting === 0, 'the rest of the queue is dropped and the limit is reported');
    q.enqueue(ids(1, 12));
    await q.idle();
    assert(w.generated.length === 5, 'still nothing while the hour is used up');
    w.clock += 61 * 60 * 1000;
    q.enqueue(ids(1, 12));
    await q.idle();
    assert(w.generated.length === 10, 'an hour later the dropped stories are picked up again');
    assert(q.stats().startedLastHour === 5, 'the hour is a rolling window');
  }
  {
    const w = makeWorld({ hold: true });
    const q = createPollPrewarmer({ ...w.deps, perPage: 12, maxQueue: 15, concurrency: 1 });
    q.enqueue(ids(1, 12));
    await tick();
    await tick();
    q.enqueue(ids(100, 12));
    await tick();
    await tick();
    assert(q.stats().waiting === 15, 'the queue is bounded');
    const full = w.events.filter((e) => e.name === 'dropped' && e.reason === 'full');
    assert(full.length === 1 && full[0].count === 8, 'what does not fit is dropped in one go');
    await drain(w, q);
    assert(ids(100, 12).every((x) => w.generated.includes(x)), 'the newest page is kept in full');
    assert(w.generated.length === 16 && ids(5, 8).every((x) => !w.generated.includes(x)), 'the oldest waiting stories are the ones dropped');
    const later = q.enqueue(ids(1, 12));
    await drain(w, q);
    assert(later === 8 && w.generated.length === 24, 'dropped stories are taken when their page is offered again');
  }

  console.log('order');
  {
    const w = makeWorld({ hold: true });
    const q = createPollPrewarmer({ ...w.deps, concurrency: 1 });
    q.enqueue(ids(1, 4)); // an older page…
    await tick();
    await tick();
    q.enqueue(ids(100, 4)); // …replaced by a refresh while its first story is generating
    await drain(w, q);
    assert(w.generated.join() === [id(1), ...ids(100, 4), ...ids(2, 3)].join(), 'the newest page jumps the queue, in feed order, without interrupting what is running');
  }
  {
    const w = makeWorld({ hold: true, existing: [id(101)] });
    const q = createPollPrewarmer({ ...w.deps, concurrency: 1 });
    q.enqueue(ids(1, 3));
    await tick();
    await tick();
    q.enqueue(ids(100, 3));
    await tick();
    await tick();
    q.enqueue(ids(200, 2));
    await drain(w, q);
    assert(w.generated.join() === [id(1), id(200), id(201), id(100), id(102), id(2), id(3)].join(), 'three pages: latest first, then the one before, then the oldest');
  }
  {
    const w = makeWorld({ hold: true });
    const q = createPollPrewarmer({ ...w.deps });
    q.enqueue(ids(1, 12));
    await tick();
    await tick();
    assert(q.stats().active === 6 && q.stats().waiting === 6, 'six generations run at once by default');
    await drain(w, q);
    assert(w.peak === 6 && w.generated.length === 12, 'and never more than six');
  }

  console.log('failures');
  {
    const w = makeWorld({ fail: (x) => x === id(3) });
    const q = createPollPrewarmer({ ...w.deps, retryAfterMs: 600000 });
    q.enqueue(ids(1, 6));
    await q.idle();
    assert(w.generated.length === 5 && !w.generated.includes(id(3)), 'one failed story does not stop the others');
    assert(q.enqueue(ids(1, 6)) === 0, 'a failed story is not retried straight away');
    w.clock += 600001;
    const retried = q.enqueue(ids(1, 6));
    await q.idle();
    assert(retried === 1, 'it is retried after the retry delay');
  }
  {
    const w = makeWorld({ fail: () => true });
    const q = createPollPrewarmer({ ...w.deps, concurrency: 1, failureLimit: 3, pauseMs: 600000 });
    let calls = 0;
    const generate = w.deps.generate;
    const counted = createPollPrewarmer({ ...w.deps, generate: (x) => { calls++; return generate(x); }, concurrency: 1, failureLimit: 3, pauseMs: 600000, retryAfterMs: 1000 });
    counted.enqueue(ids(1, 12));
    await counted.idle();
    assert(calls === 3, 'three failures in a row stop the queue (LLM down or out of credit)');
    assert(w.events.some((e) => e.name === 'paused') && counted.stats().pausedUntil > 0, 'the pause is reported');
    assert(counted.enqueue(ids(20, 12)) === 0 && w.lookups.length === 1, 'nothing is taken, or even looked up, while paused');
    w.clock += 600001;
    assert(counted.enqueue(ids(20, 12)) === 12, 'pre-generation resumes after the pause');
    await counted.idle();
    void q;
  }
  {
    const w = makeWorld({ fail: (x) => x !== id(3) });
    let calls = 0;
    const generate = w.deps.generate;
    const q = createPollPrewarmer({ ...w.deps, generate: (x) => { calls++; return generate(x); }, concurrency: 1, failureLimit: 3 });
    q.enqueue(ids(1, 5)); // fail, fail, success, fail, fail
    await q.idle();
    assert(calls === 5 && !w.events.some((e) => e.name === 'paused'), 'a success in between resets the failure count');
  }
  {
    const w = makeWorld();
    let calls = 0;
    const q = createPollPrewarmer({ ...w.deps, generate: async () => { calls++; throw new Error('boom'); }, failureLimit: 50 });
    q.enqueue(ids(1, 4));
    await q.idle();
    assert(calls === 4 && q.stats().active === 0, 'a generation that throws counts as a failure and frees its slot');
  }
  {
    const w = makeWorld({ lookupFails: true });
    const q = createPollPrewarmer({ ...w.deps });
    const taken = q.enqueue(ids(1, 12));
    await q.idle();
    assert(taken === 12 && w.generated.length === 0 && w.events.some((e) => e.name === 'error'), 'a failed lookup generates nothing and is reported');
    assert(q.enqueue(ids(1, 12)) === 12, 'and the stories can be offered again');
    await q.idle();
  }
  {
    const q = createPollPrewarmer({ findExisting: () => { throw new Error('sync boom'); }, generate: async () => true, onEvent: () => { throw new Error('reporter boom'); } });
    let threw = false;
    try {
      q.enqueue(ids(1, 3));
      await q.idle();
    } catch (e) {
      threw = true;
    }
    assert(!threw, 'enqueue never throws, even when a dependency or the reporter does');
    let ctorThrew = false;
    try {
      createPollPrewarmer({});
    } catch (e) {
      ctorThrew = true;
    }
    assert(ctorThrew, 'missing dependencies are rejected up front');
  }
  {
    const w = makeWorld();
    const q = createPollPrewarmer({ ...w.deps, rememberMax: 10, perPage: 12, perHour: 1000 });
    for (let page = 0; page < 5; page++) {
      q.enqueue(ids(1 + page * 12, 12));
      await q.idle();
    }
    assert(q.stats().remembered === 10, 'memory of handled stories is bounded');
  }

  console.log('poll content');
  {
    const ok = parsePollContent(JSON.stringify({ question: '  Will prices rise?  ', options: ['Yes', ' No ', 'Unsure'] }));
    assert(ok.question === 'Will prices rise?' && ok.options.map((o) => o.id + ':' + o.label).join() === 'a:Yes,b:No,c:Unsure', 'question and options are trimmed and lettered');
    const objects = parsePollContent(JSON.stringify({ question: 'Q', options: [{ label: 'One' }, { text: 'Two' }, null, '', { other: 1 }] }));
    assert(objects.options.map((o) => o.label).join() === 'One,Two', 'object options are read, empty ones dropped');
    const many = parsePollContent(JSON.stringify({ question: 'Q', options: ['1', '2', '3', '4', '5', '6'] }));
    assert(many.options.length === 4 && many.options[3].id === 'd', 'at most four options');
    const long = parsePollContent(JSON.stringify({ question: 'Q', options: ['x'.repeat(200), 'y'] }));
    assert(long.options[0].label.length === 60, 'labels are capped at 60 characters');
    const bad = [
      '{"question":"Q","options":["only one"]}',
      '{"options":["a","b"]}',
      '{"question":"Q","options":"a,b"}',
      '{"question":"Q"}',
      'not json',
    ];
    assert(bad.every((raw) => { try { parsePollContent(raw); return false; } catch (e) { return true; } }), 'unusable answers are rejected');
    assert(fallbackFor('farsi').options.length === 3 && fallbackFor('klingon') === fallbackFor('english'), 'unknown languages fall back to English');
    assert(excerpt('<p>Hello   <b>world</b></p>\n\n next') === 'Hello world next' && excerpt('x'.repeat(5000)).length === 1500 && excerpt(null) === '', 'the prompt excerpt strips markup and is capped');
  }

  finished = true;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('FATAL', err);
  process.exit(2);
});
