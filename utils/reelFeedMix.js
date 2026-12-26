/**
 * Page builder for the videos feed (pure logic — no Mongo, no Redis, no network).
 *
 * The feed used to run three database searches per page and keep a fixed share
 * of each. Two things went wrong with that:
 *   - the "matched to your taste" search took the nearest videos from the whole
 *     catalogue and only then dropped anything older than 14 days, so it kept
 *     almost nothing (and nothing at all once new videos stopped getting vectors);
 *   - a share that came back empty was never refilled, so a page of 15 arrived
 *     with 8, and every candidate fetched — shown or not — was barred for the
 *     rest of the session.
 *
 * Recent videos are few (hundreds), so the caller now hands this module the whole
 * recent pool and the page is chosen here: exact similarity over every candidate,
 * shares that borrow from each other, and only what is actually returned counts
 * as served.
 *
 * Page make-up, for a page of `limit`:
 *   50% matched   highest-scoring candidates that have a taste vector
 *   30% fresh     newest candidates from the last 48 hours
 *   20% discovery random candidates, never in the first five places
 *   ~10% collab   videos liked by similar viewers, if the caller found any (they
 *                 take every fifth place and push the tail of the page off)
 * Short shares are topped up from the others; if the viewer has run out of new
 * videos, the ones they saw longest ago come round again.
 */

const HOUR = 36e5;
const FRESH_WINDOW_MS = 48 * HOUR;
const SESSION_SERVED_CAP = 150;
const LEAD_SLOTS_WITHOUT_DISCOVERY = 5;

const idOf = (reel) => String(reel && reel._id);
const sourceOf = (reel) => (reel && reel.source && (reel.source.name || String(reel.source._id || ''))) || 'unknown';
const scrapedMs = (reel) => {
  const t = new Date(reel.scrapedAt).getTime();
  return Number.isFinite(t) ? t : 0;
};

/** Cosine similarity; 0 when the vectors can't be compared. */
function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  const c = dot / Math.sqrt(na * nb);
  return Number.isFinite(c) ? c : 0;
}

/** How many videos from one source a page may hold before it has to borrow. */
function perSourceCap(limit) {
  return Math.max(2, Math.ceil(limit / 4));
}

function shuffled(list, random) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Order a page so that neighbours come from different sources wherever the mix of
 * sources allows it, changing the given order as little as possible.
 *
 * At each place the next item in the given order is taken unless it would sit beside
 * its own source — or unless one source holds so much of what is left that it has to
 * go now for the rest to be separable. Discovery items stay out of the lead places
 * while anything else is left.
 */
function spreadSources(page) {
  const left = page.slice();
  const out = [];
  while (left.length) {
    const prev = out.length ? sourceOf(out[out.length - 1]) : null;
    const inLead = out.length < LEAD_SLOTS_WITHOUT_DISCOVERY && left.some((r) => r._bucket !== 'discovery');
    const allowed = (r) => !(inLead && r._bucket === 'discovery');

    const counts = new Map();
    for (const r of left) counts.set(sourceOf(r), (counts.get(sourceOf(r)) || 0) + 1);
    let heavy = null;
    for (const [src, n] of counts) if (n * 2 > left.length && src !== prev) heavy = src;

    let at = -1;
    if (heavy !== null) at = left.findIndex((r) => sourceOf(r) === heavy && allowed(r));
    if (at < 0) at = left.findIndex((r) => sourceOf(r) !== prev && allowed(r));
    if (at < 0) at = left.findIndex(allowed);
    if (at < 0) at = 0;
    out.push(left.splice(at, 1)[0]);
  }
  return out;
}

/** Keep discovery out of the first places when there is anything else to put there. */
function holdBackDiscovery(page) {
  const lead = [];
  const rest = [];
  const held = [];
  for (const reel of page) {
    if (lead.length < LEAD_SLOTS_WITHOUT_DISCOVERY) {
      if (reel._bucket === 'discovery') held.push(reel);
      else lead.push(reel);
    } else {
      rest.push(reel);
    }
  }
  return [...lead, ...held, ...rest];
}

/**
 * @param {object} o
 * @param {object[]} o.pool        recent playable reels, newest first. Shared — never mutated.
 * @param {number[]} [o.userVector] the viewer's taste vector
 * @param {string[]} [o.seen]      ids the viewer has watched, most recent first
 * @param {string[]} [o.served]    ids already returned in this session
 * @param {number} o.limit
 * @param {number} [o.now]
 * @param {(reel: object) => number} [o.score]  ranking for the matched share (default: similarity)
 * @param {object[]} [o.collab]    reels liked by similar viewers
 * @param {string[]} [o.mutedSources]     source names kept out of the matched share
 * @param {string[]} [o.mutedCategories]  categories kept out of the matched share
 * @param {object} [o.categoryCounts]     categories already shown this session
 * @param {() => number} [o.random]
 * @returns {{ reels: object[], stats: object, remaining: number }}
 */
function buildVideoPage({
  pool,
  userVector = null,
  seen = [],
  served = [],
  limit,
  now = Date.now(),
  score = null,
  collab = [],
  mutedSources = [],
  mutedCategories = [],
  categoryCounts = {},
  random = Math.random,
}) {
  const size = Math.max(0, Math.floor(limit) || 0);
  const all = Array.isArray(pool) ? pool.filter((r) => r && r._id && r.videoUrl) : [];
  const servedSet = new Set(served.map(String));
  const seenSet = new Set(seen.map(String));

  const candidates = all.filter((r) => !servedSet.has(idOf(r)) && !seenSet.has(idOf(r)));
  const emptyStats = { matched: 0, fresh: 0, discovery: 0, collab: 0, rewatch: 0, candidates: candidates.length, pool: all.length };
  if (size === 0) return { reels: [], stats: emptyStats, remaining: candidates.length };

  // --- the three ordered lists every share is drawn from ---------------------------------
  const dims = Array.isArray(userVector) ? userVector.length : 0;
  const mutedSourceSet = new Set(mutedSources);
  const rank = score || ((reel) => cosine(userVector, reel.embedding_pca));
  const matched =
    dims === 0
      ? []
      : candidates
          .filter((r) => Array.isArray(r.embedding_pca) && r.embedding_pca.length === dims)
          .filter((r) => !mutedSourceSet.has(sourceOf(r)))
          .filter((r) => !(r.categories || []).some((c) => mutedCategories.includes(c)))
          .map((r) => {
            // A category already shown several times this session counts for less.
            const repeats = Math.max(0, ...(r.categories || []).map((c) => categoryCounts[c] || 0));
            const penalty = Math.max(0.3, 1 - repeats * 0.12);
            const s = Number(rank(r));
            return { r, s: (Number.isFinite(s) ? s : 0) * penalty };
          })
          .sort((a, b) => b.s - a.s)
          .map((x) => x.r);
  const fresh = candidates.filter((r) => now - scrapedMs(r) <= FRESH_WINDOW_MS).sort((a, b) => scrapedMs(b) - scrapedMs(a));
  const discovery = shuffled(candidates, random);

  // --- fill each share, then let short shares borrow ------------------------------------
  const matchedQuota = Math.ceil(size * 0.5);
  const freshQuota = Math.min(size - matchedQuota, Math.ceil(size * 0.3));
  const discoveryQuota = size - matchedQuota - freshQuota;
  const cap = perSourceCap(size);

  const taken = new Set();
  const perSource = new Map();
  const picks = { matched: [], fresh: [], discovery: [] };
  const lists = { matched, fresh, discovery };
  let total = 0;

  const take = (bucket, quota, capped) => {
    for (const reel of lists[bucket]) {
      if (picks[bucket].length >= quota || total >= size) break;
      const id = idOf(reel);
      if (taken.has(id)) continue;
      const src = sourceOf(reel);
      if (capped && (perSource.get(src) || 0) >= cap) continue;
      taken.add(id);
      perSource.set(src, (perSource.get(src) || 0) + 1);
      picks[bucket].push(reel);
      total++;
    }
  };

  take('matched', matchedQuota, true);
  take('fresh', freshQuota, true);
  take('discovery', discoveryQuota, true);
  // Short page: borrow from whichever list still has something, first within the
  // per-source cap and then without it (a full page beats a varied half page).
  for (const capped of [true, false]) {
    for (const bucket of ['matched', 'fresh', 'discovery']) {
      if (total < size) take(bucket, size, capped);
    }
  }

  // --- videos from similar viewers ------------------------------------------------------
  const collabQuota = Math.max(1, Math.ceil(size * 0.1));
  const collabPicks = [];
  for (const reel of Array.isArray(collab) ? collab : []) {
    if (collabPicks.length >= collabQuota) break;
    if (!reel || !reel._id || !reel.videoUrl) continue;
    const id = idOf(reel);
    if (taken.has(id) || servedSet.has(id) || seenSet.has(id)) continue;
    taken.add(id);
    collabPicks.push(reel);
  }

  // --- order: matched, fresh, matched, discovery … with a collab item in every fifth place --
  const tag = (reel, bucket) => {
    const { embedding_pca: _vector, ...rest } = reel; // never ship the vector to the app
    if (rest.source == null) delete rest.source;
    return { ...rest, _bucket: bucket };
  };
  const ordered = [];
  const rounds = Math.max(Math.ceil(picks.matched.length / 2), picks.fresh.length, picks.discovery.length);
  for (let i = 0; i < rounds; i++) {
    if (picks.matched[i * 2]) ordered.push(tag(picks.matched[i * 2], 'personalized'));
    if (picks.fresh[i]) ordered.push(tag(picks.fresh[i], 'fresh'));
    if (picks.matched[i * 2 + 1]) ordered.push(tag(picks.matched[i * 2 + 1], 'personalized'));
    if (picks.discovery[i]) ordered.push(tag(picks.discovery[i], 'discovery'));
  }
  collabPicks.forEach((reel, k) => {
    ordered.splice(Math.min(4 + k * 5, ordered.length), 0, tag(reel, 'collab'));
  });

  let page = ordered.slice(0, size);

  // --- nothing new left: bring back what the viewer saw longest ago -----------------------
  let rewatch = 0;
  if (page.length < size && seen.length > 0) {
    const byId = new Map(all.map((r) => [idOf(r), r]));
    for (let i = seen.length - 1; i >= 0 && page.length < size; i--) {
      const id = String(seen[i]);
      const reel = byId.get(id);
      if (!reel || taken.has(id) || servedSet.has(id)) continue;
      taken.add(id);
      page.push(tag(reel, 'rewatch'));
      rewatch++;
    }
  }

  page = spreadSources(holdBackDiscovery(page));

  const count = (bucket) => page.filter((r) => r._bucket === bucket).length;
  const fromCandidates = count('personalized') + count('fresh') + count('discovery');
  const rewatchLeft = all.filter((r) => seenSet.has(idOf(r)) && !servedSet.has(idOf(r)) && !taken.has(idOf(r))).length;
  return {
    reels: page,
    stats: {
      matched: count('personalized'),
      fresh: count('fresh'),
      discovery: count('discovery'),
      collab: count('collab'),
      rewatch,
      candidates: candidates.length,
      pool: all.length,
    },
    // What a further page could still draw on: unseen candidates first, then rewatches.
    remaining: candidates.length - fromCandidates + rewatchLeft,
  };
}

/** The session's served list for the next cursor: what was there plus what this page returned. */
function nextServedIds(served, pageReels, cap = SESSION_SERVED_CAP) {
  const merged = [...new Set([...(served || []).map(String), ...(pageReels || []).map(idOf)])];
  return merged.slice(-cap);
}

/**
 * Bring a short page up to `limit` from candidates that were fetched but not chosen.
 * Used by the non-personalised feed, which still queries per share.
 */
function fillShortPage(page, leftovers, limit) {
  const out = page.slice(0, limit);
  const have = new Set(out.map(idOf));
  for (const reel of leftovers || []) {
    if (out.length >= limit) break;
    if (!reel || !reel._id || have.has(idOf(reel))) continue;
    have.add(idOf(reel));
    out.push(reel);
  }
  return out;
}

module.exports = {
  buildVideoPage,
  nextServedIds,
  fillShortPage,
  cosine,
  perSourceCap,
  SESSION_SERVED_CAP,
  FRESH_WINDOW_MS,
  LEAD_SLOTS_WITHOUT_DISCOVERY,
};
