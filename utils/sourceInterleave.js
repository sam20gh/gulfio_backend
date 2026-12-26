/**
 * Interleave articles by source group so consecutive items don't come from
 * the same source, without throwing away total count.
 *
 * `minGap` is the minimum number of other articles that must separate two
 * articles from the same group. `perGroupCap` is a soft ceiling per group —
 * generous, just prevents one source from dominating the whole feed.
 *
 * Preserves the incoming relevance order as much as possible: high-scored
 * articles still appear early; only those that would bunch with a recent
 * same-group article wait for a later round.
 *
 * Placement runs in rounds over the articles still waiting, and stops only
 * when a whole round places nothing. It used to stop after two passes and
 * drop whatever had not fit by then. That is fine for a varied pool, but a
 * pool ranked in source-sized blocks — one source's articles on top, the
 * next source's below (what a deep scroller's unseen pool looks like once
 * the smaller sources are used up) — came out as two articles per source:
 * three sources and 450 candidates produced a page of 6, although
 * A B C A B C … fills the page without breaking the gap.
 *
 * `fill` keeps the total count intact by appending whatever could not be
 * placed (cap or gap) at the tail, in the incoming order. Sparse pools
 * (low-volume languages, small fallback queries) would otherwise return a
 * visibly short page; clustered items at the bottom beat missing items.
 *
 * Cost: one O(n) scan per round. A round places at least one article and no
 * group is placed past its cap, so there are at most cap × groups rounds
 * (a few dozen); a varied pool finishes in one or two. Well under a
 * millisecond at feed pool sizes (n ≤ ~500).
 *
 * @param {object[]} scored - articles, best first; not modified
 * @returns {object[]} a new array (or `scored` itself when it is empty/missing)
 */
function interleaveBySourceGroup(scored, { minGap = 2, perGroupCap = 8, fill = false } = {}) {
  if (!scored?.length) return scored;

  const groupCount = new Map();
  const lastIdx = new Map();
  const out = [];

  const groupOf = (a) =>
    a.sourceGroupName || (a.sourceId ? a.sourceId.toString() : 'unknown');

  let waiting = scored;
  while (waiting.length > 0) {
    const stillWaiting = [];
    let placed = 0;

    for (const a of waiting) {
      const g = groupOf(a);
      // Over the cap: never placeable, so it leaves the waiting list.
      if ((groupCount.get(g) || 0) >= perGroupCap) continue;

      const last = lastIdx.get(g);
      if (last !== undefined && out.length - 1 - last < minGap) {
        stillWaiting.push(a);
        continue;
      }

      out.push(a);
      groupCount.set(g, (groupCount.get(g) || 0) + 1);
      lastIdx.set(g, out.length - 1);
      placed++;
    }

    // Nothing fit this round, so nothing will fit in the next one either.
    if (placed === 0) break;
    waiting = stillWaiting;
  }

  if (fill && out.length < scored.length) {
    const placedSet = new Set(out);
    for (const a of scored) {
      if (!placedSet.has(a)) out.push(a);
    }
  }

  return out;
}

module.exports = { interleaveBySourceGroup };
