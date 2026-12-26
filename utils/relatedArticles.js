/**
 * Related stories: per-reader filtering of a pool that is the same for every
 * reader of an article.
 *
 * The expensive part of /articles/related/:id is the vector search (1–3 s
 * when the search index is cold). Its result does not depend on who asks, so
 * the route keeps one pool per article in memory and only this cheap step
 * runs per request: drop what the reader disliked, then cut to the size the
 * caller asked for.
 */

/** How many related stories are kept per article, before per-reader filtering. */
const RELATED_POOL_SIZE = 24;

/**
 * @param {object[]} pool - related stories, best first; not modified
 * @param {object} [options]
 * @param {number} [options.limit]
 * @param {Iterable<string|object>} [options.dislikedArticleIds]
 * @param {Iterable<string>} [options.dislikedCategories]
 * @returns {object[]} a new array of at most `limit` stories
 */
function selectRelatedForReader(
  pool,
  { limit = 5, dislikedArticleIds = null, dislikedCategories = null } = {}
) {
  if (!Array.isArray(pool) || pool.length === 0) return [];

  const ids = new Set();
  if (dislikedArticleIds) for (const id of dislikedArticleIds) if (id) ids.add(String(id));
  const categories = new Set();
  if (dislikedCategories) for (const c of dislikedCategories) if (c) categories.add(c);

  const out = [];
  for (const article of pool) {
    if (out.length >= limit) break;
    if (ids.size > 0 && ids.has(String(article._id))) continue;
    if (categories.size > 0 && categories.has(article.category)) continue;
    out.push(article);
  }
  return out;
}

/**
 * The window of publish dates searched for stories related to an article
 * published at `publishedAt`: `days` before it up to now. Searching only
 * recent vectors is what keeps the search fast (see the route), and anchoring
 * the window on the article keeps an old article's neighbours findable.
 *
 * @returns {Date} the earliest publish date to search
 */
function relatedSearchSince(publishedAt, { days, now = Date.now() } = {}) {
  const windowMs = days * 24 * 60 * 60 * 1000;
  const published = publishedAt ? new Date(publishedAt).getTime() : NaN;
  const anchor = Number.isFinite(published) ? Math.min(published, now) : now;
  return new Date(anchor - windowMs);
}

module.exports = { RELATED_POOL_SIZE, selectRelatedForReader, relatedSearchSince };
