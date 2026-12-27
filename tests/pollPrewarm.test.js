/**
 * Poll pre-generation queue + poll content parsing (pure logic — no Mongo, no LLM, no network).
 * Run: node tests/pollPrewarm.test.js
 */

const { createPollPrewarmer } = require('../utils/pollPrewarm');
const {
  parsePollContent,
  buildPollMessages,
  skipBeforeAsking,
  cleanTitle,
  fallbackFor,
  excerpt,
  EXCERPT_CHARS,
} = require('../services/pollService');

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
    const json = (question, options) => JSON.stringify({ question, options });
    const labels = (poll) => poll.options.map((o) => o.id + ':' + o.label).join();

    const ok = parsePollContent(json('  Who wins   the derby?  ', ['Al Hilal', ' Al Nassr ', 'A draw']));
    assert(ok.question === 'Who wins the derby?' && labels(ok) === 'a:Al Hilal,b:Al Nassr,c:A draw', 'question and options are trimmed and lettered');
    const objects = parsePollContent(json('Q', [{ label: 'One' }, { text: 'Two' }, null, '', { other: 1 }]));
    assert(objects.options.map((o) => o.label).join() === 'One,Two', 'object options are read, empty ones dropped');
    const many = parsePollContent(json('Q', ['1', '2', '3', '4', '5', '6']));
    assert(many.options.length === 4 && many.options[3].id === 'd', 'at most four options');
    const long = parsePollContent(json('Q', ['x'.repeat(200), 'y']));
    assert(long.options[0].label.length === 60, 'labels are capped at 60 characters');
    const bad = [
      '{"question":"Q","options":["only one"]}',
      '{"options":["a","b"]}',
      '{"question":"Q","options":"a,b"}',
      '{"question":"Q"}',
      'null',
      'not json',
    ];
    assert(bad.every((raw) => { try { parsePollContent(raw); return false; } catch (e) { return true; } }), 'unusable answers are rejected');

    // Answers that say nothing are removed; a poll left with fewer than two is dropped.
    const trimmed = parsePollContent(json('Should the fee be scrapped?', ['Yes, long overdue', 'No, it funds roads', 'Not sure', "Don't know", 'It depends']));
    assert(labels(trimmed) === 'a:Yes, long overdue,b:No, it funds roads', 'English filler answers are removed');
    const farsi = parsePollContent(json('استقلال چند امتیاز می‌گیرد؟', ['سه امتیاز', 'یک امتیاز', 'نمی‌دانم', 'نامشخص است', 'بستگی به شرایط دارد', 'هنوز زود است']), 'farsi');
    assert(labels(farsi) === 'a:سه امتیاز,b:یک امتیاز', 'Persian filler answers are removed');
    const arabic = parsePollContent(json('من يحسم الديربي؟', ['الهلال', 'النصر', 'لا أعرف', 'غير متأكد', 'ربما']), 'arabic');
    assert(labels(arabic) === 'a:الهلال,b:النصر', 'Arabic filler answers are removed');
    const hollow = parsePollContent(json('آیا ادامه دارد؟', ['بله', 'نمی‌دانم', 'نامشخص']), 'farsi');
    assert(hollow.skip === true && hollow.reason === 'fewer than two real answers', 'a poll with one real answer left is dropped');
    const dupes = parsePollContent(json('Q', ['Al Hilal', 'al hilal ', 'Al Hilal.', 'Al Nassr']));
    assert(labels(dupes) === 'a:Al Hilal,b:Al Nassr', 'repeated answers are kept once');
    assert(parsePollContent(json('Q', ['Same', 'same', 'SAME'])).skip === true, 'a poll whose answers are all the same is dropped');
    assert(labels(parsePollContent(json('Which matters more?', ['Other teams', 'Unknown players', 'Maybe next year']))) === 'a:Other teams,b:Unknown players,c:Maybe next year', 'real answers that merely contain a filler word are kept');

    const hedged = parsePollContent(json('انتقال سردار را چطور می‌بینید؟', ['حرکت خوبی است', 'به نفع استقلال است', 'باید منتظر ماند', 'بسته به نوع قرارداد']), 'farsi');
    assert(labels(hedged) === 'a:حرکت خوبی است,b:به نفع استقلال است', 'Persian "depends on" and "wait and see" answers are removed');

    // Stand-in answers mean the LLM had no real names: the whole poll is dropped.
    const standIn = (raw, language) => { const r = parsePollContent(raw, language); return r.skip === true && r.reason === 'placeholder answers'; };
    assert(standIn(json('کدام تیم به لیگ برتر صعود می‌کند؟', ['تیم الف', 'تیم ب', 'تیم ج']), 'farsi'), 'a Persian poll with stand-in answers is dropped');
    assert(standIn(json('Who wins the final?', ['Team A', 'Team B'])), 'an English poll with stand-in answers is dropped');
    assert(standIn(json('من يفوز؟', ['الفريق أ', 'الفريق ب', 'الهلال']), 'arabic'), 'an Arabic poll with any stand-in answer is dropped');
    assert(labels(parsePollContent(json('کدام را می‌خواهید؟', ['تیم ملی', 'تیم باشگاهی', 'بازیکن جوان ایرانی']), 'farsi')) === 'a:تیم ملی,b:تیم باشگاهی,c:بازیکن جوان ایرانی', 'real answers that start with "team" or "player" are kept');
    assert(labels(parsePollContent(json('Which?', ['Team America', 'Option 12 seats']))) === 'a:Team America,b:Option 12 seats', 'English answers that merely start with a stand-in word are kept');

    // The LLM may decline, and its poll must be in the article's language.
    const declined = parsePollContent('{"skip":true}', 'farsi');
    assert(declined.skip === true && declined.reason === 'no natural question', 'the LLM can decline to write a poll');
    assert(parsePollContent(json('Who wins?', ['Home side', 'Away side']), 'farsi').reason === 'wrong language', 'an English poll for a Persian story is dropped');
    assert(parsePollContent(json('من يفوز؟', ['الهلال', 'النصر']), 'english').reason === 'wrong language', 'an Arabic poll for an English story is dropped');
    assert(!parsePollContent(json('Will iPhone 20 sell?', ['Yes, easily', 'No, too dear']), 'urdu-roman').skip, 'a language with no script rule is left alone');
    assert(parsePollContent(json('Q'.repeat(111), ['a', 'b'])).reason === 'question too long', 'an over-long question is dropped');
    assert(parsePollContent(json('نظر شما درباره علي كريمي چیست؟', ['عالي', 'ضعيف']), 'farsi').question === 'نظر شما درباره علی کریمی چیست؟', 'Arabic-keyboard letters in Persian text are corrected');

    assert(fallbackFor('farsi').options.length === 3 && fallbackFor('klingon') === fallbackFor('english'), 'unknown languages fall back to English');
    assert(excerpt('<p>Hello   <b>world</b></p>\n\n next') === 'Hello world next' && excerpt('x'.repeat(5000)).length === EXCERPT_CHARS && excerpt(null) === '', 'the prompt excerpt strips markup and is capped');
    assert(cleanTitle('صفحه نخست » عنوان خبر') === 'عنوان خبر' && cleanTitle('Home » Story') === 'Story', 'a site breadcrumb is removed from the title');
    assert(cleanTitle('A long headline that happens to contain » later on') === 'A long headline that happens to contain » later on' && cleanTitle(null) === '', 'a headline with a later » is left alone');
  }

  console.log('poll prompt');
  {
    const story = { language: 'farsi', title: 'صفحه نخست » خبر آزمایشی', content: '<p>' + 'متن خبر '.repeat(300) + '</p>' };
    const [system, user] = buildPollMessages(story);
    assert(system.role === 'system' && user.role === 'user', 'one system and one user message');
    assert(/json/i.test(system.content), 'the prompt says JSON (the API rejects a JSON-mode request without the word)');
    assert(system.content.includes('Persian') && system.content.includes('استقلال'), 'instructions and samples are in the story language');
    assert(!system.content.includes('Riyadh derby') && !system.content.includes('ديربي'), "other languages' samples are left out");
    assert(buildPollMessages({ language: 'arabic', title: 't', content: 'c' })[0].content.includes('ديربي'), 'Arabic stories get Arabic samples');
    assert(buildPollMessages({ title: 't', content: 'c' })[0].content.includes('Riyadh derby'), 'a story with no language gets English');
    assert(buildPollMessages({ language: 'Urdu', title: 't', content: 'c' })[0].content.includes('everyday Urdu'), 'the language name is matched whatever its case');
    assert(user.content.startsWith('خبر آزمایشی\n\n') && !user.content.includes('<p>'), 'the story is sent with a clean title and no markup');
    assert(user.content.length <= EXCERPT_CHARS + 20, 'the story text is capped');
    assert(system.content.length < 2400, 'the instructions stay short (they are paid for on every poll)');

    const longBody = 'x'.repeat(500);
    assert(skipBeforeAsking({ title: 'فال ابجد هفتگی ۵ تا ۱۱ دی', content: longBody }) !== '', 'a Persian horoscope is decided without the LLM');
    assert(skipBeforeAsking({ title: 'Your daily horoscope', content: longBody }) !== '' && skipBeforeAsking({ title: 'حظك اليوم مع الأبراج', content: longBody }) !== '', 'so are English and Arabic ones');
    assert(skipBeforeAsking({ title: 'Short note', content: '<p>Too thin.</p>' }) === 'too little text', 'a story with almost no text is decided without the LLM');
    assert(skipBeforeAsking({ title: 'Al Hilal beat Al Nassr', content: longBody }) === '', 'an ordinary story goes to the LLM');
    assert(skipBeforeAsking({ title: 'استقبال از طرح تازه', content: longBody }) === '', 'a Persian word that merely contains the letters of "fal" is not a horoscope');
    assert(skipBeforeAsking({ content: longBody }) === '' && skipBeforeAsking({ title: 't' }) === 'too little text', 'missing fields are handled');
  }

  finished = true;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('FATAL', err);
  process.exit(2);
});
