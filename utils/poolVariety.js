/**
 * Keeps a personalized candidate pool from collapsing onto one source.
 *
 * The feed's candidates are "the newest N stories the reader has not been
 * shown". That is a fine pool while many sources are in it, but two things
 * drain it unevenly: each page takes only a few stories per source, so the
 * low-volume sources run out long before the high-volume ones, and muted
 * sources stay in the pool (penalised, not excluded). Real case: a Farsi
 * reader who followed one high-volume source and muted three others had a
 * pool of 240 made of 110 stories from the followed source, 129 from the
 * muted ones and 1 from anything else — the first page came out as 15
 * stories from one source. The unseen stories of five other sources were
 * 21–48 hours old, just past the newest-240 cut.
 *
 * Widening the time window does not help by itself: the newest 240 of a
 * longer window are the same 240. So when the pool cannot fill a page from
 * unmuted sources, `topUpForVariety` asks for stories from the *other*
 * sources — everything except muted sources and the sources that already
 * have all the stories the page can use — over the next wider windows, and
 * merges them in. A pool that is already varied is returned untouched and
 * costs no query.
 *
 * Pure logic: the caller supplies the query function.
 */

const { groupOf } = require('./sourceInterleave');

/** At most this many extra queries per feed request. */
const MAX_TOP_UP_STEPS = 2;

/** Never reach further back than this for variety: older is not news. */
const MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The windows worth looking in: wider than the one the pool came from, up to
 * a week. A pool whose window was already widened that far was short of
 * stories altogether — it holds everything there is, so there is nothing to
 * top it up with.
 */
function varietyWindows(windows, usedWindowMs) {
  return (windows || []).filter((w) => w > usedWindowMs && w <= MAX_LOOKBACK_MS);
}

const idOf = (a) => (a && a._id ? a._id.toString() : null);
const sourceIdOf = (a) => (a && a.sourceId ? a.sourceId.toString() : null);

/**
 * What the spacing rules could place from sources the reader has not muted.
 *
 * @returns {{groups: number, capacity: number, saturated: Set<string>}}
 *   groups    — unmuted source groups with at least one candidate
 *   capacity  — stories those groups can contribute under the per-group cap
 *   saturated — source ids whose group already has `perGroupCap` candidates
 */
function measureVariety(candidates, { perGroupCap, mutedSourceIds }) {
  const muted = mutedSourceIds || new Set();
  const byGroup = new Map();
  for (const a of candidates || []) {
    const sid = sourceIdOf(a);
    if (sid && muted.has(sid)) continue;
    const g = groupOf(a);
    let entry = byGroup.get(g);
    if (!entry) byGroup.set(g, (entry = { count: 0, sourceIds: new Set() }));
    entry.count++;
    if (sid) entry.sourceIds.add(sid);
  }
  let capacity = 0;
  const saturated = new Set();
  for (const entry of byGroup.values()) {
    capacity += Math.min(entry.count, perGroupCap);
    if (entry.count >= perGroupCap) for (const sid of entry.sourceIds) saturated.add(sid);
  }
  return { groups: byGroup.size, capacity, saturated };
}

/**
 * True when the spacing rules cannot fill a page from unmuted sources:
 * fewer than `minGap + 1` groups (no rotation keeps the gap), or fewer than
 * `limit` placeable stories under the cap.
 */
function lacksVariety({ groups, capacity }, { limit, minGap }) {
  return groups < minGap + 1 || capacity < limit;
}

/**
 * @param {object} args
 * @param {object[]} args.candidates - current pool (not modified)
 * @param {number} args.limit - page size
 * @param {number} args.minGap - spacing gap the page will be built with
 * @param {number} args.perGroupCap - per-group cap the page will be built with
 * @param {Set<string>} [args.mutedSourceIds]
 * @param {number[]} args.windows - time windows (ms) to look in, in order
 * @param {(sinceMs: number, excludeSourceIds: string[], max: number) => Promise<object[]>} args.fetchMore
 * @param {number} [args.maxSteps]
 * @returns {Promise<{candidates: object[], added: number, queries: number, windowMs: number|null,
 *   before: {groups: number, capacity: number}, after: {groups: number, capacity: number}}>}
 *   Never rejects: a failed query leaves the pool as it was at that point.
 */
async function topUpForVariety({
  candidates,
  limit,
  minGap,
  perGroupCap,
  mutedSourceIds,
  windows,
  fetchMore,
  maxSteps = MAX_TOP_UP_STEPS,
  warn = () => {},
}) {
  const pool = Array.isArray(candidates) ? candidates : [];
  const rules = { limit, minGap };
  const before = measureVariety(pool, { perGroupCap, mutedSourceIds });
  const result = {
    candidates: pool,
    added: 0,
    queries: 0,
    windowMs: null,
    before: { groups: before.groups, capacity: before.capacity },
    after: { groups: before.groups, capacity: before.capacity },
  };
  if (!lacksVariety(before, rules) || typeof fetchMore !== 'function') return result;

  const muted = [...(mutedSourceIds || [])];
  const seen = new Set(pool.map(idOf));
  let merged = pool;
  let state = before;
  // Enough to fill the page several times over from the other sources, so
  // one high-volume "other" source cannot use the whole top-up by itself.
  const max = limit * 4;

  for (const sinceMs of (windows || []).slice(0, maxSteps)) {
    let more;
    try {
      result.queries++;
      more = await fetchMore(sinceMs, [...new Set([...muted, ...state.saturated])], max);
    } catch (err) {
      warn(err);
      break;
    }
    const fresh = [];
    for (const a of more || []) {
      const id = idOf(a);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      fresh.push(a);
    }
    if (fresh.length > 0) {
      merged = merged.concat(fresh);
      result.added += fresh.length;
      result.windowMs = sinceMs;
      state = measureVariety(merged, { perGroupCap, mutedSourceIds });
    }
    if (!lacksVariety(state, rules)) break;
  }

  result.candidates = merged;
  result.after = { groups: state.groups, capacity: state.capacity };
  return result;
}

module.exports = {
  topUpForVariety,
  measureVariety,
  lacksVariety,
  varietyWindows,
  MAX_TOP_UP_STEPS,
  MAX_LOOKBACK_MS,
};
