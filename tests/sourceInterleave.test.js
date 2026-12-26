/**
 * Source interleaving tests (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/sourceInterleave.test.js
 */

const { interleaveBySourceGroup, interleaveForPage } = require('../utils/sourceInterleave');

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
/**
 * With fill: true when no group goes over its cap while an ordinary (not muted)
 * article from a group still under its cap is waiting further down.
 */
function capBrokenLast(filled, cap) {
  const count = new Map();
  let firstOver = -1;
  for (let i = 0; i < filled.length; i++) {
    const g = filled[i].sourceGroupName;
    count.set(g, (count.get(g) || 0) + 1);
    if (count.get(g) > cap) { firstOver = i; count.set(g, cap); break; }
  }
  if (firstOver < 0) return true;
  return filled.slice(firstOver + 1).every((a) => a.muted || (count.get(a.sourceGroupName) || 0) >= cap);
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
  assert(seq(out.slice(0, 10)) === 'ABAB' + 'A'.repeat(6), 'then the articles still under the cap, least recently placed source first');
  const tail = out.slice(10);
  const order = new Map(pool.map((a, i) => [a, i]));
  assert(tail.every((a, i) => i === 0 || order.get(tail[i - 1]) < order.get(a)), 'the over-cap remainder keeps the incoming order');

  // The real case: seven sources that can supply exactly 20 at three each, the small ones ranked low.
  // Spacing places 18 (the third E and third X are too close to their second); the last two slots
  // used to go to the leading source's fourth and fifth articles.
  const order7 = 'VVFVDFGVVFDGVDG'.split('').map((g) => make(g, 1)[0]);
  const exact = [...order7, ...make('V', 30), ...make('E', 3), ...make('R', 2), ...make('X', 11)];
  const page = interleaveBySourceGroup(exact, { minGap: 3, perGroupCap: 3, fill: true }).slice(0, 20);
  assert(largestGroup(page) === 3 && new Set(page.map((a) => a.sourceGroupName)).size === 7, `a pool that can fill the page within the cap does so (${seq(page)})`);
  assert(seq(page) === 'VFDGVFDGVERXFDGERX' + 'EX' && smallestGap(page.slice(0, 18)) >= 3, '…and the gap is only bent for the last two slots');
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
  let capLastOk = true;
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
    if (!capBrokenLast(filled, opts.perGroupCap)) capLastOk = false;
  }
  assert(gapOk, 'the gap is never broken');
  assert(capOk, 'the cap is never exceeded');
  assert(noDupes, 'no article appears twice');
  assert(prefixOk, 'everything the two-pass version placed is still there, in the same positions');
  assert(longer > 0, `…and ${longer} of 400 pools now place more articles`);
  assert(maximal, 'it stops only when no remaining article can be appended');
  assert(fillOk, 'fill returns every article once, with the spaced part first');
  assert(capLastOk, 'fill goes over a cap only once no article under its cap is left');
}

console.log('muted sources (isDemoted)');
{
  const muted = (group, n) => make(group, n).map((a) => ({ ...a, muted: true }));
  const isDemoted = (a) => !!a.muted;
  const tag = (list) => list.map((a) => (a.muted ? a.sourceGroupName.toLowerCase() : a.sourceGroupName)).join('');

  // The real case: one followed source on top, one small source, three muted sources at the bottom.
  const thin = [...make('V', 30), ...make('G', 1), ...muted('M', 30), ...muted('K', 5), ...muted('E', 3)];
  const pageOne = { minGap: 3, perGroupCap: 3, fill: true };
  assert(tag(interleaveBySourceGroup(thin, pageOne).slice(0, 8)) === 'VGmkeVmk', 'without the option, spacing lifts muted sources into slots 3-5');
  const fixed = interleaveBySourceGroup(thin, { ...pageOne, isDemoted });
  assert(tag(fixed.slice(0, 20)) === 'VG' + 'V'.repeat(18), 'with it and fill, the page is padded by rank instead: no muted story in the first 20');
  assert(fixed.length === thin.length && new Set(fixed).size === thin.length, '…and every article is still returned once');

  // Without fill the page needs the muted sources to keep the gap: it must not get shorter.
  const later = { minGap: 2, perGroupCap: 8 };
  const before = interleaveBySourceGroup(thin, later);
  const after = interleaveBySourceGroup(thin, { ...later, isDemoted });
  assert(Math.min(after.length, 20) >= Math.min(before.length, 20), `without fill the page of 20 is not shorter here (${before.length} → ${after.length} placed)`);
  assert(tag(after.slice(0, 7)) === 'VGmVkmV', 'muted stories are let through one at a time, only when nothing else fits');
  assert(smallestGap(after) >= 2 && largestGroup(after) <= 8, '…and gap and cap still hold');

  // A varied pool: muted sources wait until the ordinary ones are done.
  const rich = [...make('V', 30), ...make('G', 8), ...make('F', 8), ...muted('M', 30), ...muted('K', 5)];
  const richOut = interleaveBySourceGroup(rich, { ...later, isDemoted });
  assert(tag(richOut.slice(0, 24)) === 'VGF'.repeat(8), 'in a varied pool the first 24 slots are all ordinary sources');
  assert(richOut.slice(24).some((a) => a.muted), '…and muted sources follow once the others reach their cap');

  // A strong story from a muted source keeps its place.
  const strong = [...muted('M', 1), ...make('V', 10), ...make('G', 10), ...make('F', 10), ...muted('M', 10)];
  assert(tag(interleaveBySourceGroup(strong, { ...later, isDemoted }).slice(0, 4)) === 'mVGF', 'a muted story ranked first is still placed first');

  assert(seq(interleaveBySourceGroup(thin, { ...pageOne, isDemoted: () => false })) === seq(interleaveBySourceGroup(thin, pageOne)), 'an isDemoted that matches nothing changes nothing');
  assert(interleaveBySourceGroup([], { isDemoted }).length === 0, 'empty input with the option is returned as is');

  // Randomized pools: invariants.
  let seed = 4242;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let sameWhenNone = true, gapOk = true, capOk = true, noDupes = true, orderOk = true, fillOrderOk = true, pageNotShorter = true, pageValid = true, maximal = true, fillAll = true, fillCapLast = true;
  let changed = 0, shorterTotal = 0, fellBack = 0;
  for (let t = 0; t < 400; t++) {
    const groups = 2 + Math.floor(rand() * 7);
    const mutedGroups = new Set();
    for (let g = 0; g < groups; g++) if (rand() < 0.35) mutedGroups.add(String.fromCharCode(65 + g));
    const blocky = rand() < 0.5;
    let pool = [];
    for (let g = 0; g < groups; g++) {
      const name = String.fromCharCode(65 + g);
      const n = 1 + Math.floor(rand() * 40);
      pool.push(...make(name, n).map((a) => ({ ...a, muted: mutedGroups.has(name), key: rand() - (mutedGroups.has(name) ? 0.6 : 0) })));
    }
    if (!blocky) pool.sort((x, y) => y.key - x.key);
    const opts = { minGap: 1 + Math.floor(rand() * 3), perGroupCap: 2 + Math.floor(rand() * 8) };
    const rank = new Map(pool.map((a, i) => [a, i]));

    const plain = interleaveBySourceGroup(pool, opts);
    const out = interleaveBySourceGroup(pool, { ...opts, isDemoted });
    if (mutedGroups.size === 0 && !plain.every((a, i) => out[i] === a)) sameWhenNone = false;
    if (seq(out) !== seq(plain)) changed++;
    if (out.length > 1 && smallestGap(out) < opts.minGap) gapOk = false;
    if (largestGroup(out) > opts.perGroupCap) capOk = false;
    if (new Set(out).size !== out.length) noDupes = false;
    if (out.length < plain.length) shorterTotal++;
    // interleaveForPage: a page of 20 is never shorter than plain spacing gives.
    const paged = interleaveForPage(pool, 20, { ...opts, isDemoted });
    if (Math.min(paged.length, 20) < Math.min(plain.length, 20)) pageNotShorter = false;
    if (paged !== out && seq(paged) !== seq(out)) {
      fellBack++;
      if (!paged.every((a, i) => plain[i] === a) || out.length >= 20) pageValid = false;
    }

    // Stops only when nothing more can be appended.
    const count = new Map(); const lastAt = new Map();
    out.forEach((a, i) => { count.set(a.sourceGroupName, (count.get(a.sourceGroupName) || 0) + 1); lastAt.set(a.sourceGroupName, i); });
    const placed = new Set(out);
    for (const a of pool) {
      if (placed.has(a)) continue;
      const g = a.sourceGroupName;
      if ((count.get(g) || 0) >= opts.perGroupCap) continue;
      if (lastAt.has(g) && out.length - 1 - lastAt.get(g) < opts.minGap) continue;
      maximal = false;
    }

    // With fill: a muted article never comes out ahead of a better-ranked ordinary one.
    const filled = interleaveBySourceGroup(pool, { ...opts, fill: true, isDemoted });
    if (filled.length !== pool.length || new Set(filled).size !== pool.length) fillAll = false;
    if (!capBrokenLast(filled, opts.perGroupCap)) fillCapLast = false;
    let bestOrdinaryStillToCome = Infinity;
    for (let i = filled.length - 1; i >= 0; i--) {
      const a = filled[i];
      if (a.muted) { if (bestOrdinaryStillToCome < rank.get(a)) fillOrderOk = false; }
      else bestOrdinaryStillToCome = Math.min(bestOrdinaryStillToCome, rank.get(a));
    }
    // Without fill: the same holds among the articles that were placed, unless the muted one
    // was needed to keep the gap (then the ordinary one behind it is from a blocked group).
    for (let i = 0; i < out.length; i++) {
      if (!out[i].muted) continue;
      for (let j = i + 1; j < out.length; j++) {
        if (out[j].muted || rank.get(out[j]) > rank.get(out[i])) continue;
        const g = out[j].sourceGroupName;
        const prev = out.slice(0, i).map((a) => a.sourceGroupName).lastIndexOf(g);
        if (prev === -1 || i - 1 - prev >= opts.minGap) { orderOk = false; }
      }
    }
  }
  assert(sameWhenNone, 'pools with no muted source come out exactly as before');
  assert(changed > 0, `${changed} of 400 pools are ordered differently because of muted sources`);
  assert(gapOk, 'the gap is never broken');
  assert(capOk, 'the cap is never exceeded');
  assert(noDupes, 'no article appears twice');
  assert(shorterTotal > 0, `holding muted sources back places fewer articles in ${shorterTotal} of 400 pools…`);
  assert(pageNotShorter, '…but interleaveForPage never returns a shorter page of 20 than plain spacing');
  assert(fellBack > 0 && pageValid, `it falls back to plain spacing only when the page would be short (${fellBack} pools)`);
  assert(maximal, 'it still stops only when no remaining article can be appended');
  assert(fillAll, 'fill still returns every article once');
  assert(fillOrderOk, 'with fill, no muted article comes out ahead of a better-ranked ordinary one');
  assert(fillCapLast, 'with fill, an ordinary source goes over its cap only once no ordinary article under its cap is left');
  assert(orderOk, 'without fill, a muted article goes ahead of a better-ranked ordinary one only when that one was blocked by its gap');
}

console.log('interleaveForPage');
{
  const isDemoted = (a) => !!a.muted;
  const tag = (list) => list.map((a) => (a.muted ? a.sourceGroupName.toLowerCase() : a.sourceGroupName)).join('');
  const m = make('M', 30).map((a) => ({ ...a, muted: true }));
  const small = [...make('A', 3), ...make('B', 3), ...make('C', 3), ...m];
  const opts = { minGap: 2, perGroupCap: 8 };
  assert(tag(interleaveBySourceGroup(small, { ...opts, isDemoted })) === 'ABCABCABCm', 'held back, the muted source is placed once after three small sources (10 placed)');
  assert(tag(interleaveForPage(small, 20, { ...opts, isDemoted })) === 'ABCmABCmABCm', 'for a page of 20 the plain spacing is used instead (12 placed)');
  const full = [...make('A', 8), ...make('B', 8), ...make('C', 8), ...m];
  assert(tag(interleaveForPage(full, 20, { ...opts, isDemoted }).slice(0, 20)) === 'ABC'.repeat(6) + 'AB', 'when the ordinary sources fill the page, muted sources stay out of it');
  assert(seq(interleaveForPage(full, 20, opts)) === seq(interleaveBySourceGroup(full, opts)), 'without isDemoted it is plain spacing');
  assert(interleaveForPage([], 20, { ...opts, isDemoted }).length === 0, 'empty input is returned as is');
  assert(interleaveForPage(null, 20, { ...opts, isDemoted }) === null, 'missing input is returned as is');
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
