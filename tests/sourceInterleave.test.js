/**
 * Source interleaving tests (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/sourceInterleave.test.js
 */

const { interleaveBySourceGroup } = require('../utils/sourceInterleave');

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

let nextId = 0;
const make = (group, n) => Array.from({ length: n }, () => ({ _id: `a${nextId++}`, sourceGroupName: group }));
const seq = (list) => list.map((a) => a.sourceGroupName).join('');

/** Smallest distance between two articles of the same group, minus one (= articles in between). */
function smallestGap(list) {
  const last = new Map();
  let min = Infinity;
  list.forEach((a, i) => {
    const g = a.sourceGroupName;
    if (last.has(g)) min = Math.min(min, i - last.get(g) - 1);
    last.set(g, i);
  });
  return min;
}
function largestGroup(list) {
  const count = new Map();
  for (const a of list) count.set(a.sourceGroupName, (count.get(a.sourceGroupName) || 0) + 1);
  return Math.max(0, ...count.values());
}

/** The two-pass version this replaced, kept here as the reference for "nothing that used to be placed moves". */
function twoPassReference(scored, { minGap = 2, perGroupCap = 8 } = {}) {
  const groupCount = new Map();
  const lastIdx = new Map();
  const out = [];
  const deferred = [];
  const place = (a) => {
    out.push(a);
    groupCount.set(a.sourceGroupName, (groupCount.get(a.sourceGroupName) || 0) + 1);
    lastIdx.set(a.sourceGroupName, out.length - 1);
  };
  for (const a of scored) {
    if ((groupCount.get(a.sourceGroupName) || 0) >= perGroupCap) continue;
    const last = lastIdx.get(a.sourceGroupName);
    if (last !== undefined && out.length - 1 - last < minGap) deferred.push(a);
    else place(a);
  }
  for (const a of deferred) {
    if ((groupCount.get(a.sourceGroupName) || 0) >= perGroupCap) continue;
    const last = lastIdx.get(a.sourceGroupName);
    if (last === undefined || out.length - 1 - last >= minGap) place(a);
  }
  return out;
}

// Small deterministic PRNG so the randomized checks are repeatable.
function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

console.log('a pool ranked in source-sized blocks (the deep-scroll case)');
{
  // What production looked like: one source on top, two more below it.
  const pool = [...make('K', 150), ...make('V', 150), ...make('M', 150)];
  const out = interleaveBySourceGroup(pool, { minGap: 2, perGroupCap: 8 });
  assert(twoPassReference(pool).length === 6, 'the old two-pass version returned 6 of 450');
  assert(out.length === 24, `every source is placed up to its cap (${out.length} = 3 sources × 8)`);
  assert(seq(out.slice(0, 20)) === 'KVMKVMKVMKVMKVMKVMKV', 'a 20-article page alternates the three sources');
  assert(smallestGap(out) >= 2, 'the gap between same-source articles is respected');
  assert(largestGroup(out) === 8, 'no source exceeds its cap');
}
{
  const pool = [...make('K', 100), ...make('V', 100), ...make('M', 100), ...make('G', 4), ...make('F', 3), ...make('E', 1)];
  const out = interleaveBySourceGroup(pool, { minGap: 2, perGroupCap: 8 });
  assert(out.length >= 20, `a few small sources below three big ones still fill a page (${out.length})`);
  assert(smallestGap(out) >= 2 && largestGroup(out) <= 8, '…within the gap and the cap');
}

console.log('what cannot be placed');
{
  const one = interleaveBySourceGroup(make('A', 30), { minGap: 2, perGroupCap: 8 });
  assert(one.length === 1, 'a single-source pool yields one article (nothing can separate two)');
  const two = interleaveBySourceGroup([...make('A', 30), ...make('B', 30)], { minGap: 2, perGroupCap: 8 });
  assert(seq(two) === 'AB', 'two sources cannot satisfy a gap of two: one each');
  const twoGap1 = interleaveBySourceGroup([...make('A', 30), ...make('B', 30)], { minGap: 1, perGroupCap: 8 });
  assert(seq(twoGap1) === 'ABABABABABABABAB', 'two sources with a gap of one alternate up to the cap');
  const lopsided = interleaveBySourceGroup([...make('A', 50), ...make('B', 2), ...make('C', 1)], { minGap: 2, perGroupCap: 8 });
  assert(seq(lopsided) === 'ABCAB', `a dominant source is limited by what can separate it (${seq(lopsided)})`);
}

console.log('order');
{
  const varied = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'E', 'A'].flatMap((g) => make(g, 1));
  const out = interleaveBySourceGroup(varied, { minGap: 2, perGroupCap: 8 });
  assert(out.length === varied.length && out.every((a, i) => a === varied[i]), 'an already-spaced list comes back unchanged');
  const bunched = [...make('A', 3), ...make('B', 1), ...make('C', 1), ...make('D', 1)];
  const spaced = interleaveBySourceGroup(bunched, { minGap: 2, perGroupCap: 8 });
  assert(spaced[0] === bunched[0] && seq(spaced) === 'ABCDA', `the top article stays on top and bunched ones move behind the others (${seq(spaced)})`);
  const before = bunched.slice();
  interleaveBySourceGroup(bunched, { minGap: 2, perGroupCap: 8, fill: true });
  assert(bunched.every((a, i) => a === before[i]), 'the input array is not modified');
}

console.log('fill');
{
  const pool = [...make('A', 30), ...make('B', 2)];
  const out = interleaveBySourceGroup(pool, { minGap: 2, perGroupCap: 8, fill: true });
  assert(out.length === pool.length && new Set(out).size === pool.length, 'every article comes back exactly once');
  assert(seq(out.slice(0, 2)) === 'AB', 'the spaced part still leads');
  const tail = out.slice(2);
  const order = new Map(pool.map((a, i) => [a, i]));
  assert(tail.every((a, i) => i === 0 || order.get(tail[i - 1]) < order.get(a)), 'the tail keeps the incoming order');
  const capped = interleaveBySourceGroup([...make('A', 5), ...make('B', 5), ...make('C', 5), ...make('D', 5)], { minGap: 3, perGroupCap: 3, fill: true });
  assert(capped.length === 20 && smallestGap(capped.slice(0, 12)) >= 3 && largestGroup(capped.slice(0, 12)) === 3, 'page-1 settings (gap 3, cap 3): 12 spaced articles, the rest appended');
}

console.log('edge cases');
{
  assert(interleaveBySourceGroup([]).length === 0, 'an empty list stays empty');
  assert(interleaveBySourceGroup(null) === null && interleaveBySourceGroup(undefined) === undefined, 'a missing list is returned as-is');
  const bySourceId = [{ _id: 1, sourceId: { toString: () => 's1' } }, { _id: 2, sourceId: { toString: () => 's1' } }, { _id: 3, sourceId: { toString: () => 's2' } }];
  assert(interleaveBySourceGroup(bySourceId, { minGap: 1 }).map((a) => a._id).join() === '1,3,2', 'falls back to sourceId when there is no group name');
  const unknown = [{ _id: 1 }, { _id: 2 }];
  assert(interleaveBySourceGroup(unknown, { minGap: 1 }).length === 1, 'articles with no source at all share one group');
  const defaults = interleaveBySourceGroup([...make('A', 20), ...make('B', 20), ...make('C', 20)]);
  assert(defaults.length === 24 && smallestGap(defaults) >= 2, 'defaults are gap 2, cap 8, no fill');
}

console.log('randomized pools (400 pools, 1–12 sources, gap 1–3, cap 2–8)');
{
  const rand = rng(20261226);
  let gapOk = true;
  let capOk = true;
  let prefixOk = true;
  let noDupes = true;
  let maximal = true;
  let fillOk = true;
  let longer = 0;
  for (let t = 0; t < 400; t++) {
    const groups = 1 + Math.floor(rand() * 12);
    const n = 1 + Math.floor(rand() * 300);
    const skew = rand() < 0.5; // half the pools are dominated by a few sources
    const blocky = rand() < 0.5; // half are ranked in source-sized blocks
    let pool = Array.from({ length: n }, () => {
      const g = skew ? Math.floor(Math.pow(rand(), 3) * groups) : Math.floor(rand() * groups);
      return { _id: `r${nextId++}`, sourceGroupName: `g${g}` };
    });
    if (blocky) pool = pool.slice().sort((a, b) => a.sourceGroupName.localeCompare(b.sourceGroupName));
    const opts = { minGap: 1 + Math.floor(rand() * 3), perGroupCap: 2 + Math.floor(rand() * 7) };

    const out = interleaveBySourceGroup(pool, opts);
    const ref = twoPassReference(pool, opts);
    if (out.length > 1 && smallestGap(out) < opts.minGap) gapOk = false;
    if (largestGroup(out) > opts.perGroupCap) capOk = false;
    if (new Set(out).size !== out.length) noDupes = false;
    if (!ref.every((a, i) => out[i] === a)) prefixOk = false;
    if (out.length > ref.length) longer++;

    // Maximal: no left-over article could be appended without breaking a rule.
    const count = new Map();
    const last = new Map();
    out.forEach((a, i) => {
      count.set(a.sourceGroupName, (count.get(a.sourceGroupName) || 0) + 1);
      last.set(a.sourceGroupName, i);
    });
    const placed = new Set(out);
    for (const a of pool) {
      if (placed.has(a)) continue;
      const g = a.sourceGroupName;
      const underCap = (count.get(g) || 0) < opts.perGroupCap;
      const gapFree = !last.has(g) || out.length - 1 - last.get(g) >= opts.minGap;
      if (underCap && gapFree) maximal = false;
    }

    const filled = interleaveBySourceGroup(pool, { ...opts, fill: true });
    if (filled.length !== pool.length || new Set(filled).size !== pool.length || !out.every((a, i) => filled[i] === a)) fillOk = false;
  }
  assert(gapOk, 'the gap is never broken');
  assert(capOk, 'the cap is never exceeded');
  assert(noDupes, 'no article appears twice');
  assert(prefixOk, 'everything the two-pass version placed is still there, in the same positions');
  assert(longer > 0, `…and ${longer} of 400 pools now place more articles`);
  assert(maximal, 'it stops only when no remaining article can be appended');
  assert(fillOk, 'fill returns every article once, with the spaced part first');
}

console.log('speed');
{
  const big = [...make('A', 2000), ...make('B', 2000), ...make('C', 2000), ...make('D', 20)];
  const started = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) interleaveBySourceGroup(big, { minGap: 2, perGroupCap: 8, fill: true });
  const ms = Number(process.hrtime.bigint() - started) / 1e6 / 20;
  assert(ms < 25, `a 6,020-article block-ranked pool takes ${ms.toFixed(2)} ms`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
