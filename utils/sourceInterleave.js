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
 * placed (cap or gap) at the tail. Sparse pools (low-volume languages, small
 * fallback queries) would otherwise return a visibly short page; clustered
 * items at the bottom beat missing items.
 *
 * The tail bends the gap before it breaks the cap. It used to be the
 * leftovers in rank order, whatever their source. A first page whose seven
 * sources could supply exactly 20 articles at three each placed only 18 —
 * the third article of two small sources sat too close to their second —
 * and the last two slots went to the best-ranked leftovers: a fourth and a
 * fifth article from the source that already led the page. So the tail now
 * starts with the articles still under their cap, each time taking the
 * source that was placed longest ago (best rank on a tie), and only then
 * appends the rest in rank order. A pool that can fill the page within the
 * cap therefore always does.
 *
 * `isDemoted` marks articles the reader asked to see less of (muted
 * sources). Spacing looks for "a different source", which used to pull those
 * articles up past everything it had to hold back: a pool of one followed
 * source plus three muted ones put the muted ones in slots 3, 4, 5 and 7 of
 * the first page, far above where their penalised score ranked them. A
 * demoted article is now never placed ahead of a better-ranked ordinary
 * article that is still going to come out — one waiting for its gap, or,
 * with `fill`, one over its cap (it comes out in the tail). A demoted
 * article that outranks them is placed as usual, so a strong story from a
 * muted source still shows.
 *
 * Without `fill` a page can depend on demoted articles to keep the gap (two
 * sources cannot alternate at gap 2). When a round places nothing and a
 * demoted article was only waiting its turn, the best such article is let
 * through and placement carries on. With `fill` the tail pads the page in
 * rank order instead.
 *
 * Holding demoted articles back can still place fewer articles in total:
 * once the ordinary sources reach their cap there may be nothing left to
 * space the demoted ones with. `interleaveForPage` covers that for pages
 * built without `fill`.
 *
 * Cost: one O(n) scan per round. A round places at least one article and no
 * group is placed past its cap, so there are at most cap × groups rounds
 * (a few dozen; twice that when demoted articles are let through one at a
 * time); a varied pool finishes in one or two. Well under a millisecond at
 * feed pool sizes (n ≤ ~500).
 *
 * @param {object[]} scored - articles, best first; not modified
 * @param {object} [options]
 * @param {(article: object) => boolean} [options.isDemoted]
 * @returns {object[]} a new array (or `scored` itself when it is empty/missing)
 */
function groupOf(a) {
  return a.sourceGroupName || (a.sourceId ? a.sourceId.toString() : 'unknown');
}

function interleaveBySourceGroup(
  scored,
  { minGap = 2, perGroupCap = 8, fill = false, isDemoted = null } = {}
) {
  if (!scored?.length) return scored;

  const groupCount = new Map();
  const lastIdx = new Map();
  const out = [];
  const demoted = typeof isDemoted === 'function' ? isDemoted : null;

  // With fill, an ordinary article dropped for its cap still comes out (in
  // the tail), so every demoted article ranked below it stays behind it for
  // good. Remembered as the best rank at which that happened.
  const rankOf = demoted ? new Map(scored.map((a, i) => [a, i])) : null;
  let cappedOrdinaryRank = Infinity;
  let letOneThrough = false;

  let waiting = scored;
  while (waiting.length > 0) {
    const stillWaiting = [];
    let placed = 0;
    let heldBack = 0;
    // Set once a better-ranked ordinary article in this round has to wait.
    let ordinaryWaiting = false;

    for (const a of waiting) {
      const g = groupOf(a);
      const isDem = demoted ? !!demoted(a) : false;

      // Over the cap: never placeable, so it leaves the waiting list.
      if ((groupCount.get(g) || 0) >= perGroupCap) {
        if (demoted && fill && !isDem) {
          cappedOrdinaryRank = Math.min(cappedOrdinaryRank, rankOf.get(a));
        }
        continue;
      }

      const last = lastIdx.get(g);
      if (last !== undefined && out.length - 1 - last < minGap) {
        if (!isDem) ordinaryWaiting = true;
        stillWaiting.push(a);
        continue;
      }

      if (isDem && (ordinaryWaiting || rankOf.get(a) > cappedOrdinaryRank)) {
        if (letOneThrough) {
          letOneThrough = false;
        } else {
          heldBack++;
          stillWaiting.push(a);
          continue;
        }
      }

      out.push(a);
      groupCount.set(g, (groupCount.get(g) || 0) + 1);
      lastIdx.set(g, out.length - 1);
      placed++;
    }

    if (placed === 0) {
      // Only demoted articles can move things on. Without fill, let the best
      // one through and carry on; with fill the tail pads the page instead.
      if (heldBack > 0 && !fill && !letOneThrough) {
        letOneThrough = true;
        waiting = stillWaiting;
        continue;
      }
      // Nothing fit this round, so nothing will fit in the next one either.
      waiting = stillWaiting;
      break;
    }
    waiting = stillWaiting;
  }

  if (fill && out.length < scored.length) {
    // Under the cap but blocked by the gap: these go first, least recently
    // placed source first. Demoted articles are left for the rank-ordered
    // part below, which keeps them behind every better-ranked ordinary one.
    let pending = demoted ? waiting.filter((a) => !demoted(a)) : waiting;
    while (pending.length > 0) {
      const underCap = [];
      let best = null;
      let bestDistance = -1;
      for (const a of pending) {
        const g = groupOf(a);
        if ((groupCount.get(g) || 0) >= perGroupCap) continue;
        underCap.push(a);
        const last = lastIdx.get(g);
        const distance = last === undefined ? Infinity : out.length - 1 - last;
        if (distance > bestDistance) {
          best = a;
          bestDistance = distance;
        }
      }
      if (!best) break;

      const g = groupOf(best);
      out.push(best);
      groupCount.set(g, (groupCount.get(g) || 0) + 1);
      lastIdx.set(g, out.length - 1);
      pending = underCap.filter((a) => a !== best);
    }

    const placedSet = new Set(out);
    for (const a of scored) {
      if (!placedSet.has(a)) out.push(a);
    }
  }

  return out;
}

/**
 * Interleave for a page of `limit` articles built without `fill`: demote
 * muted sources, but never at the price of a shorter page. If holding them
 * back leaves the page short and the plain spacing would have placed more,
 * the plain result is used.
 *
 * @param {object[]} scored - articles, best first; not modified
 * @param {number} limit - page size
 * @param {object} [options] - as for interleaveBySourceGroup
 */
function interleaveForPage(scored, limit, options = {}) {
  const out = interleaveBySourceGroup(scored, options);
  if (typeof options.isDemoted !== 'function' || !out || out.length >= limit) return out;
  const { isDemoted, ...plainOptions } = options;
  const plain = interleaveBySourceGroup(scored, plainOptions);
  return plain.length > out.length ? plain : out;
}

module.exports = { interleaveBySourceGroup, interleaveForPage, groupOf };
