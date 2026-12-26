/**
 * Videos feed page builder (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/reelFeedMix.test.js
 */

const {
  buildVideoPage,
  nextServedIds,
  fillShortPage,
  cosine,
  perSourceCap,
  SESSION_SERVED_CAP,
  LEAD_SLOTS_WITHOUT_DISCOVERY,
} = require('../utils/reelFeedMix');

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

const HOUR = 36e5;
const now = Date.UTC(2026, 11, 26, 12);

// Deterministic "random": a small LCG so shuffles are repeatable.
function seeded(seed = 1) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

// A two-dimensional taste space keeps similarity easy to reason about.
const vec = (deg) => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
const viewer = vec(0);

/** n reels, newest first, spread over `sources`; every `vectorEvery`-th has a vector. */
function makePool(n, { sources = 6, hoursApart = 4, vectorEvery = 1, prefix = 'r' } = {}) {
  return Array.from({ length: n }, (_, i) => ({
    _id: `${prefix}${i}`,
    videoUrl: `https://cdn.example/${prefix}${i}.mp4`,
    caption: `clip ${i}`,
    scrapedAt: new Date(now - i * hoursApart * HOUR),
    source: { _id: `s${i % sources}`, name: `Source ${i % sources}` },
    categories: [],
    // Further down the pool = further from the viewer (0° … 170°).
    ...(i % vectorEvery === 0 ? { embedding_pca: vec((i * 170) / n) } : {}),
  }));
}
const ids = (list) => list.map((r) => String(r._id));
const bySource = (list) => list.reduce((m, r) => ((m[r.source?.name] = (m[r.source?.name] || 0) + 1), m), {});

console.log('cosine');
{
  assert(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-12, 'identical vectors score 1');
  assert(Math.abs(cosine([1, 0], [0, 1])) < 1e-12, 'unrelated vectors score 0');
  assert(cosine([1, 0], [1, 0, 0]) === 0, 'vectors of different sizes score 0 instead of NaN');
  assert(cosine([0, 0], [1, 0]) === 0, 'a zero vector scores 0 instead of NaN');
  assert(cosine(null, [1, 0]) === 0 && cosine([1, 0], undefined) === 0, 'a missing vector scores 0');
}

console.log('\nbuildVideoPage — page size');
{
  const pool = makePool(120);
  const page = buildVideoPage({ pool, userVector: viewer, limit: 15, now, random: seeded() });
  assert(page.reels.length === 15, 'a page of 15 comes back with 15');
  assert(new Set(ids(page.reels)).size === 15, 'no video appears twice in a page');
  assert(page.stats.matched === 8 && page.stats.fresh === 5 && page.stats.discovery === 2, 'the make-up is 8 matched, 5 fresh, 2 discovery');
  assert(
    page.reels.every((r) => !('embedding_pca' in r)),
    'taste vectors are never sent to the app'
  );
  assert(pool.every((r) => !('_bucket' in r)) && pool[0].embedding_pca, 'the shared pool is not modified');

  // The bug this replaces: no video has a vector, so the matched half is empty.
  const noVectors = makePool(120, { vectorEvery: 1e9 }).map(({ embedding_pca: _v, ...r }) => r);
  const short = buildVideoPage({ pool: noVectors, userVector: viewer, limit: 15, now, random: seeded() });
  assert(short.reels.length === 15, 'with no vectors at all the page is still full (was 8 of 15)');
  assert(short.stats.matched === 0 && short.stats.fresh + short.stats.discovery === 15, 'the empty matched share is refilled from fresh and discovery');

  const noViewer = buildVideoPage({ pool, userVector: null, limit: 15, now, random: seeded() });
  assert(noViewer.reels.length === 15 && noViewer.stats.matched === 0, 'a viewer with no taste vector still gets a full page');

  const wrongSize = buildVideoPage({ pool, userVector: [1, 0, 0], limit: 15, now, random: seeded() });
  assert(wrongSize.reels.length === 15 && wrongSize.stats.matched === 0, 'a taste vector of the wrong size matches nothing rather than everything');

  const tiny = buildVideoPage({ pool: makePool(4), userVector: viewer, limit: 15, now, random: seeded() });
  assert(tiny.reels.length === 4 && tiny.remaining === 0, 'a pool smaller than the page returns what there is and reports nothing left');

  assert(buildVideoPage({ pool, userVector: viewer, limit: 0, now }).reels.length === 0, 'a limit of 0 returns nothing');
  assert(buildVideoPage({ pool: null, userVector: viewer, limit: 15, now }).reels.length === 0, 'a missing pool returns nothing and does not throw');
  for (const limit of [1, 2, 3, 5, 8, 20, 50]) {
    const p = buildVideoPage({ pool, userVector: viewer, limit, now, random: seeded(limit) });
    if (p.reels.length !== limit) assert(false, `a page of ${limit} comes back with ${limit} (got ${p.reels.length})`);
  }
  assert(true, 'pages of 1, 2, 3, 5, 8, 20 and 50 all come back full');
}

console.log('\nbuildVideoPage — matching');
{
  // Reel vectors fan out from the viewer; the closest are r0, r1, r2 …
  const pool = makePool(40, { hoursApart: 2 });
  const page = buildVideoPage({ pool, userVector: viewer, limit: 10, now, random: seeded() });
  const matched = page.reels.filter((r) => r._bucket === 'personalized');
  assert(matched.length === 5, 'half the page is matched to the viewer');
  assert(
    ids(matched).sort().join() === 'r0,r1,r2,r3,r4',
    'the matched share is the five closest videos to the viewer'
  );

  // Few fresh videos: the matched share grows to cover the gap.
  const fewFresh = makePool(40, { hoursApart: 30 }); // only r0 and r1 are inside 48 hours
  const grown = buildVideoPage({ pool: fewFresh, userVector: viewer, limit: 10, now, random: seeded() });
  assert(grown.reels.length === 10 && grown.stats.matched === 8, 'when fresh runs short, matched videos fill the gap');

  // Exactness over the whole pool: the best match is the oldest video.
  const oldBest = makePool(60, { hoursApart: 5 }).map((r, i) => ({ ...r, embedding_pca: vec(i === 59 ? 0 : 90) }));
  const exact = buildVideoPage({ pool: oldBest, userVector: viewer, limit: 10, now, random: seeded() });
  assert(ids(exact.reels).includes('r59'), 'the best match is found even when it is the oldest video in the pool');

  const custom = buildVideoPage({ pool, userVector: viewer, limit: 10, now, random: seeded(), score: (r) => Number(r._id.slice(1)) });
  const top = custom.reels.filter((r) => r._bucket === 'personalized').map((r) => Number(r._id.slice(1)));
  assert(Math.min(...top) >= 30, 'a caller-supplied score decides the matched share');

  const nan = buildVideoPage({ pool, userVector: viewer, limit: 10, now, random: seeded(), score: () => NaN });
  assert(nan.reels.length === 10, 'a score that returns NaN does not break the page');

  const muted = buildVideoPage({ pool, userVector: viewer, limit: 10, now, random: seeded(), mutedSources: ['Source 0', 'Source 1'] });
  assert(
    muted.reels.filter((r) => r._bucket === 'personalized').every((r) => !['Source 0', 'Source 1'].includes(r.source.name)),
    'muted sources are kept out of the matched share'
  );

  const tagged = pool.map((r, i) => ({ ...r, categories: i < 6 ? ['football'] : ['business'] }));
  const worn = buildVideoPage({ pool: tagged, userVector: viewer, limit: 10, now, random: seeded(), categoryCounts: { football: 8 } });
  const wornTop = worn.reels.filter((r) => r._bucket === 'personalized');
  assert(wornTop.some((r) => r.categories[0] === 'business'), 'a category already shown many times this session gives way to others');
  const mutedCat = buildVideoPage({ pool: tagged, userVector: viewer, limit: 10, now, random: seeded(), mutedCategories: ['football'] });
  assert(
    mutedCat.reels.filter((r) => r._bucket === 'personalized').every((r) => r.categories[0] !== 'football'),
    'muted categories are kept out of the matched share'
  );
}

console.log('\nbuildVideoPage — freshness, discovery and order');
{
  const pool = makePool(120, { hoursApart: 2 });
  const page = buildVideoPage({ pool, userVector: viewer, limit: 15, now, random: seeded(3) });
  const fresh = page.reels.filter((r) => r._bucket === 'fresh');
  assert(fresh.every((r) => now - new Date(r.scrapedAt).getTime() <= 48 * HOUR), 'the fresh share only holds videos from the last 48 hours');
  const lead = page.reels.slice(0, LEAD_SLOTS_WITHOUT_DISCOVERY);
  assert(lead.every((r) => r._bucket !== 'discovery'), 'the first five places never hold a discovery video');

  const stale = makePool(60, { hoursApart: 2 }).map((r) => ({ ...r, scrapedAt: new Date(now - 5 * 24 * HOUR) }));
  const noFresh = buildVideoPage({ pool: stale, userVector: viewer, limit: 15, now, random: seeded() });
  assert(noFresh.reels.length === 15 && noFresh.stats.fresh === 0, 'nothing from the last 48 hours: the fresh share is refilled from the others');

  const a = ids(buildVideoPage({ pool, userVector: null, limit: 15, now, random: seeded(1) }).reels);
  const b = ids(buildVideoPage({ pool, userVector: null, limit: 15, now, random: seeded(2) }).reels);
  assert(a.join() !== b.join(), 'discovery picks change from one request to the next');

  const onlyDiscovery = makePool(8, { vectorEvery: 1e9, hoursApart: 100 })
    .map(({ embedding_pca: _v, ...r }) => r)
    .map((r) => ({ ...r, scrapedAt: new Date(now - 200 * HOUR) }));
  const allDisc = buildVideoPage({ pool: onlyDiscovery, userVector: viewer, limit: 6, now, random: seeded() });
  assert(allDisc.reels.length === 6, 'when discovery is all there is, it may fill the first places too');
}

console.log('\nbuildVideoPage — source variety');
{
  assert(perSourceCap(15) === 4 && perSourceCap(8) === 2 && perSourceCap(20) === 5, 'a page of 15 holds at most 4 from one source before borrowing');

  // One publisher supplies 70% of the pool, as in production.
  const lopsided = makePool(200, { hoursApart: 1 }).map((r, i) => ({
    ...r,
    source: i % 10 < 7 ? { _id: 'big', name: 'Big Publisher' } : { _id: `s${i % 10}`, name: `Small ${i % 10}` },
  }));
  const page = buildVideoPage({ pool: lopsided, userVector: viewer, limit: 15, now, random: seeded() });
  assert((bySource(page.reels)['Big Publisher'] || 0) <= 4, 'a dominant publisher is held to the per-source cap');
  assert(page.reels.length === 15, 'and the page is still full');
  let adjacent = 0;
  for (let i = 1; i < page.reels.length; i++) if (page.reels[i].source.name === page.reels[i - 1].source.name) adjacent++;
  assert(adjacent === 0, 'no two neighbours come from the same source when the page allows it');

  // Half the page from one source can still be fully separated (A x A x A x …).
  const half = makePool(60, { hoursApart: 1 }).map((r, i) => ({
    ...r,
    source: i % 2 === 0 ? { _id: 'a', name: 'A' } : { _id: `o${i % 7}`, name: `Other ${i % 7}` },
  }));
  for (const seed of [1, 2, 3, 4, 5]) {
    const p = buildVideoPage({ pool: half, userVector: viewer, limit: 8, now, random: seeded(seed) });
    let touching = 0;
    for (let i = 1; i < p.reels.length; i++) if (p.reels[i].source.name === p.reels[i - 1].source.name) touching++;
    if (touching !== 0 || p.reels.length !== 8) assert(false, `seed ${seed}: ${touching} same-source neighbours in a page that can be fully separated`);
  }
  assert(true, 'a source holding half the page is still spread with no neighbours touching');

  // Two sources only, unevenly: neighbours are unavoidable, but nothing is lost.
  const two = makePool(40, { hoursApart: 1 }).map((r, i) => ({ ...r, source: i % 5 === 0 ? { _id: 'b', name: 'B' } : { _id: 'a', name: 'A' } }));
  const uneven = buildVideoPage({ pool: two, userVector: viewer, limit: 10, now, random: seeded() });
  assert(uneven.reels.length === 10 && new Set(ids(uneven.reels)).size === 10, 'when neighbours cannot be avoided the page is still complete');

  const single = makePool(30, { sources: 1 });
  const mono = buildVideoPage({ pool: single, userVector: viewer, limit: 15, now, random: seeded() });
  assert(mono.reels.length === 15, 'a single-source pool still fills the page (the cap gives way)');

  const orphan = makePool(20).map((r) => ({ ...r, source: null }));
  const noSource = buildVideoPage({ pool: orphan, userVector: viewer, limit: 10, now, random: seeded() });
  assert(noSource.reels.length === 10 && noSource.reels.every((r) => !('source' in r)), 'videos with no source still appear, without a null source field');
}

console.log('\nbuildVideoPage — seen and served');
{
  const pool = makePool(60);
  const seen = ['r0', 'r1', 'r2', 'r3'];
  const served = ['r4', 'r5'];
  const page = buildVideoPage({ pool, userVector: viewer, seen, served, limit: 15, now, random: seeded() });
  assert(!ids(page.reels).some((id) => [...seen, ...served].includes(id)), 'watched videos and videos already served this session are left out');
  assert(page.stats.candidates === 54, 'every watched id is excluded, however long the list (was an arbitrary 30)');

  // Only what is returned counts as served.
  const first = buildVideoPage({ pool, userVector: viewer, limit: 15, now, random: seeded() });
  const servedAfter = nextServedIds([], first.reels);
  assert(servedAfter.length === 15, 'only the 15 returned videos are marked served (was every candidate fetched)');
  const second = buildVideoPage({ pool, userVector: viewer, served: servedAfter, limit: 15, now, random: seeded(9) });
  assert(!ids(second.reels).some((id) => servedAfter.includes(id)), 'the next page repeats nothing from the first');
  assert(first.remaining === 45 && second.remaining === 30, 'the count of videos left goes down by one page at a time');

  // Paging to the end returns every video exactly once.
  let servedAll = [];
  let pages = 0;
  let last;
  do {
    last = buildVideoPage({ pool, userVector: viewer, served: servedAll, limit: 15, now, random: seeded(pages) });
    servedAll = nextServedIds(servedAll, last.reels);
    pages++;
  } while (last.remaining > 0 && pages < 10);
  assert(pages === 4 && servedAll.length === 60, 'four pages of 15 walk a pool of 60 exactly once');
  const after = buildVideoPage({ pool, userVector: viewer, served: servedAll, limit: 15, now, random: seeded() });
  assert(after.reels.length === 0 && after.remaining === 0, 'then there is nothing left to serve this session');

  // Viewer has watched everything: oldest-watched come round again.
  const watchedAll = ids(pool); // most recent first: r0 watched last, r59 first
  const again = buildVideoPage({ pool, userVector: viewer, seen: watchedAll, limit: 5, now, random: seeded() });
  assert(again.reels.length === 5 && again.stats.rewatch === 5, 'a viewer who has watched everything gets rewatches instead of an empty feed');
  assert(
    ids(again.reels).every((id) => Number(id.slice(1)) >= 55),
    'the rewatches are the ones watched longest ago'
  );
  assert(again.remaining === 55, 'and the rest are still available for later pages');
  const mixed = buildVideoPage({ pool, userVector: viewer, seen: watchedAll.slice(0, 57), limit: 15, now, random: seeded() });
  assert(mixed.stats.rewatch === 12 && mixed.reels.length === 15, 'new videos come first and rewatches only fill what is left');
  const rewatchServed = buildVideoPage({ pool, userVector: viewer, seen: watchedAll, served: ['r59', 'r58'], limit: 5, now, random: seeded() });
  assert(!ids(rewatchServed.reels).some((id) => ['r59', 'r58'].includes(id)), 'a rewatch already served this session is not served again');

  const objectIds = buildVideoPage({ pool, userVector: viewer, seen: [{ toString: () => 'r0' }], limit: 15, now, random: seeded() });
  assert(!ids(objectIds.reels).includes('r0'), 'ids given as objects (ObjectId) are matched by their string form');
}

console.log('\nbuildVideoPage — collab');
{
  const pool = makePool(60);
  const collab = [
    { _id: 'c0', videoUrl: 'u', source: { name: 'Friend' }, scrapedAt: new Date(now) },
    { _id: 'c1', videoUrl: 'u', source: { name: 'Friend' }, scrapedAt: new Date(now) },
    { _id: 'r0', videoUrl: 'u', source: { name: 'Source 0' }, scrapedAt: new Date(now) },
  ];
  const page = buildVideoPage({ pool, userVector: viewer, collab, limit: 15, now, random: seeded() });
  assert(page.stats.collab === 2 && page.reels.length === 15, 'a page of 15 carries up to two videos from similar viewers and stays at 15');
  const small = buildVideoPage({ pool, userVector: viewer, collab, limit: 6, now, random: seeded() });
  assert(small.stats.collab === 1 && small.reels.length === 6, 'a short page still carries one');
  const seenCollab = buildVideoPage({ pool, userVector: viewer, collab, seen: ['c0', 'c1'], limit: 15, now, random: seeded() });
  assert(seenCollab.stats.collab === 0, 'collab videos the viewer has watched are left out');
  const broken = buildVideoPage({ pool, userVector: viewer, collab: [null, { _id: 'x' }], limit: 15, now, random: seeded() });
  assert(broken.stats.collab === 0 && broken.reels.length === 15, 'unplayable collab entries are ignored');
}

console.log('\nnextServedIds / fillShortPage');
{
  assert(nextServedIds(['a', 'b'], [{ _id: 'b' }, { _id: 'c' }]).join() === 'a,b,c', 'served ids accumulate without duplicates');
  const many = Array.from({ length: 400 }, (_, i) => ({ _id: `v${i}` }));
  const capped = nextServedIds([], many);
  assert(capped.length === SESSION_SERVED_CAP && capped[capped.length - 1] === 'v399', 'the served list keeps the most recent ids when it reaches its cap');
  assert(nextServedIds(null, null).length === 0, 'missing inputs give an empty list');

  const page = [{ _id: 'a' }, { _id: 'b' }];
  const filled = fillShortPage(page, [{ _id: 'b' }, { _id: 'c' }, null, { _id: 'd' }, { _id: 'e' }], 4);
  assert(filled.map((r) => r._id).join() === 'a,b,c,d', 'a short page is topped up from leftovers, skipping repeats');
  assert(fillShortPage(page, [], 4).length === 2 && page.length === 2, 'no leftovers: the page is returned as it was');
  assert(fillShortPage([{ _id: 'a' }, { _id: 'b' }, { _id: 'c' }], [{ _id: 'd' }], 2).length === 2, 'a page already over the limit is trimmed');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
