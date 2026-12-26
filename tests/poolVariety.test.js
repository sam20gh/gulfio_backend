/**
 * Pool variety top-up tests (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/poolVariety.test.js
 */

const {
  topUpForVariety,
  measureVariety,
  lacksVariety,
  varietyWindows,
  MAX_TOP_UP_STEPS,
} = require('../utils/poolVariety');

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

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
let nextId = 0;
/** n articles of one source row; `group` defaults to the source id. */
const make = (sourceId, n, group = sourceId) =>
  Array.from({ length: n }, () => ({ _id: `a${nextId++}`, sourceId, sourceGroupName: group }));
const sorted = (list) => [...list].sort();

(async () => {
  console.log('measureVariety');
  {
    const pool = [...make('v', 110), ...make('m1', 60, 'Mehr'), ...make('m2', 65, 'Mehr'), ...make('g', 1), ...make('e', 3)];
    const muted = new Set(['m1', 'm2', 'e']);
    const v = measureVariety(pool, { perGroupCap: 3, mutedSourceIds: muted });
    assert(v.groups === 2, 'muted sources are not counted as groups');
    assert(v.capacity === 4, 'capacity is capped per group (3 + 1)');
    assert(sorted([...v.saturated]).join() === 'v', 'only the group at its cap is saturated');

    const rows = [...make('k1', 2, 'Khabar'), ...make('k2', 2, 'Khabar'), ...make('x', 1)];
    const r = measureVariety(rows, { perGroupCap: 3, mutedSourceIds: new Set() });
    assert(r.groups === 2 && r.capacity === 4, 'source rows of one group are counted together');
    assert(sorted([...r.saturated]).join() === 'k1,k2', 'every source row of a saturated group is listed');

    const noGroup = [{ _id: 'n1', sourceId: 's1' }, { _id: 'n2', sourceId: 's2' }, { _id: 'n3' }];
    assert(measureVariety(noGroup, { perGroupCap: 3 }).groups === 3, 'articles without a group name fall back to the source id, then "unknown"');
    const empty = measureVariety(null, { perGroupCap: 3 });
    assert(empty.groups === 0 && empty.capacity === 0 && empty.saturated.size === 0, 'a missing pool measures as empty');
  }

  console.log('lacksVariety');
  {
    assert(lacksVariety({ groups: 3, capacity: 40 }, { limit: 20, minGap: 3 }), 'three groups cannot keep a gap of 3');
    assert(lacksVariety({ groups: 6, capacity: 18 }, { limit: 20, minGap: 3 }), 'six groups capped at 3 cannot fill 20');
    assert(!lacksVariety({ groups: 7, capacity: 20 }, { limit: 20, minGap: 3 }), 'seven groups at 20 is enough');
    assert(!lacksVariety({ groups: 3, capacity: 24 }, { limit: 20, minGap: 2 }), 'three groups capped at 8 is enough for gap 2');
  }

  console.log('varietyWindows');
  {
    const light = [24 * HOUR, 48 * HOUR, 7 * DAY, 30 * DAY];
    assert(varietyWindows(light, 24 * HOUR).join() === [48 * HOUR, 7 * DAY].join(), 'from 24h: 48h, then 7 days');
    assert(varietyWindows(light, 48 * HOUR).join() === String(7 * DAY), 'from 48h: 7 days');
    assert(varietyWindows(light, 7 * DAY).length === 0, 'a pool already widened to 7 days is not topped up');
    assert(varietyWindows(light, 30 * DAY).length === 0, '…nor one widened to 30 days');
    assert(varietyWindows([48 * HOUR, 72 * HOUR, 7 * DAY, 30 * DAY], 48 * HOUR).join() === [72 * HOUR, 7 * DAY].join(), 'later pages: 72h, then 7 days');
    assert(varietyWindows(undefined, DAY).length === 0, 'missing windows give none');
  }

  console.log('topUpForVariety — a varied pool');
  {
    const pool = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].flatMap((s) => make(s, 30));
    let calls = 0;
    const r = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, mutedSourceIds: new Set(['zz']),
      windows: [2 * DAY, 7 * DAY], fetchMore: async () => { calls++; return make('x', 5); },
    });
    assert(calls === 0 && r.queries === 0, 'no query is made');
    assert(r.candidates === pool && r.added === 0 && r.windowMs === null, 'the pool is returned untouched');
    assert(r.before.groups === 8 && r.before.capacity === 24, 'and measured (8 groups, 24 slots)');
  }

  console.log('topUpForVariety — the real case (one followed source, three muted)');
  {
    const pool = [...make('v', 110), ...make('m1', 125), ...make('e', 3), ...make('g', 1), ...make('k', 1)];
    const muted = new Set(['m1', 'e', 'k']);
    const older = ['f', 'd', 'w', 'p', 'r', 'x'].flatMap((s) => make(s, 12));
    const asked = [];
    const r = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, mutedSourceIds: muted,
      windows: [2 * DAY, 7 * DAY],
      fetchMore: async (sinceMs, exclude, max) => { asked.push({ sinceMs, exclude, max }); return [...older, pool[0]]; },
    });
    assert(r.before.groups === 2 && r.before.capacity === 4, 'before: 2 unmuted groups, 4 of 20 slots');
    assert(asked.length === 1 && asked[0].sinceMs === 2 * DAY, 'one query, in the next wider window');
    assert(sorted(asked[0].exclude).join() === 'e,k,m1,v', 'it leaves out the muted sources and the source already at its cap');
    assert(asked[0].max === 80, 'and asks for four pages worth');
    assert(r.added === 72 && r.candidates.length === pool.length + 72, 'new stories are merged, the duplicate is dropped');
    assert(r.candidates.slice(0, pool.length).every((a, i) => a === pool[i]), 'the original pool keeps its order at the front');
    assert(pool.length === 240, 'the original array is not modified');
    assert(r.after.groups === 8 && r.after.capacity === 22 && r.windowMs === 2 * DAY, 'after: 8 groups, 22 slots — the page can be filled');
  }

  console.log('topUpForVariety — stepping through windows');
  {
    const pool = [...make('v', 100), ...make('g', 1)];
    const asked = [];
    const supply = {
      [2 * DAY]: [...make('f', 9), ...make('d', 2)],
      [7 * DAY]: ['p', 'q', 'r', 's'].flatMap((s) => make(s, 4)),
    };
    const r = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, mutedSourceIds: new Set(),
      windows: [2 * DAY, 7 * DAY, 30 * DAY],
      fetchMore: async (sinceMs, exclude) => { asked.push({ sinceMs, exclude }); return supply[sinceMs]; },
    });
    assert(asked.length === 2 && asked[1].sinceMs === 7 * DAY, 'a second, wider query runs when the first was not enough');
    assert(sorted(asked[1].exclude).join() === 'f,v', 'the second query also leaves out the source the first one saturated');
    assert(r.queries === 2 && r.added === 27 && r.windowMs === 7 * DAY, 'both top-ups are merged');
    assert(r.after.groups === 8 && r.after.capacity === 21, 'after: 8 groups, 21 slots');
    assert(MAX_TOP_UP_STEPS === 2, 'at most two queries by default');

    const calls = [];
    await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3,
      windows: [2 * DAY, 3 * DAY, 7 * DAY, 30 * DAY], fetchMore: async (ms) => { calls.push(ms); return []; },
    });
    assert(calls.length === 2, 'it never makes a third query, however many windows are offered');

    const one = [];
    const stop = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3,
      windows: [2 * DAY, 7 * DAY], fetchMore: async (ms) => { one.push(ms); return ['a', 'b', 'c', 'd', 'e', 'f'].flatMap((s) => make(s, 3)); },
    });
    assert(one.length === 1 && stop.after.capacity === 22, 'it stops as soon as the page can be filled');
  }

  console.log('topUpForVariety — failures and odd input');
  {
    const pool = [...make('v', 100), ...make('g', 1)];
    const warned = [];
    const r = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, windows: [2 * DAY, 7 * DAY],
      fetchMore: async () => { throw new Error('timed out'); }, warn: (e) => warned.push(e.message),
    });
    assert(r.candidates === pool && r.added === 0, 'a failed query leaves the pool as it was');
    assert(warned.join() === 'timed out' && r.queries === 1, 'it is reported once and not retried on a wider window');

    let n = 0;
    const partial = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, windows: [2 * DAY, 7 * DAY],
      fetchMore: async () => { if (n++ === 0) return make('f', 5); throw new Error('boom'); },
    });
    assert(partial.added === 5 && partial.candidates.length === pool.length + 5, 'what an earlier query added is kept when a later one fails');

    const nothing = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, windows: [2 * DAY], fetchMore: async () => null,
    });
    assert(nothing.candidates === pool && nothing.added === 0 && nothing.windowMs === null, 'a query that returns nothing changes nothing');

    const dupes = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, windows: [2 * DAY],
      fetchMore: async () => [pool[3], pool[100], { sourceId: 'x' }, null],
    });
    assert(dupes.added === 0 && dupes.candidates === pool, 'stories already in the pool, and rows without an id, are ignored');

    const twice = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, windows: [2 * DAY],
      fetchMore: async () => { const a = make('f', 1)[0]; return [a, a, { ...a }]; },
    });
    assert(twice.added === 1, 'a story returned twice is added once');

    let called = 0;
    const noWindows = await topUpForVariety({
      candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, windows: [], fetchMore: async () => { called++; return []; },
    });
    assert(called === 0 && noWindows.candidates === pool, 'no windows, no query');

    const noFetch = await topUpForVariety({ candidates: pool, limit: 20, minGap: 3, perGroupCap: 3, windows: [2 * DAY] });
    assert(noFetch.candidates === pool && noFetch.queries === 0, 'without a query function the pool is returned as is');

    const missing = await topUpForVariety({
      candidates: undefined, limit: 20, minGap: 3, perGroupCap: 3, windows: [2 * DAY], fetchMore: async () => make('f', 2),
    });
    assert(Array.isArray(missing.candidates) && missing.candidates.length === 2, 'a missing pool is treated as empty and topped up');

    let asked = null;
    const objectIds = [{ _id: { toString: () => 'x1' }, sourceId: { toString: () => 's9' }, sourceGroupName: 'Nine' }];
    const oid = await topUpForVariety({
      candidates: objectIds, limit: 20, minGap: 3, perGroupCap: 1, mutedSourceIds: new Set(['m']), windows: [2 * DAY],
      fetchMore: async (ms, exclude) => { asked = exclude; return [{ _id: { toString: () => 'x1' }, sourceId: 's9' }]; },
    });
    assert(sorted(asked).join() === 'm,s9' && oid.added === 0, 'ids are compared as strings (ObjectId-like values work)');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('test run crashed:', err);
  process.exit(1);
});
