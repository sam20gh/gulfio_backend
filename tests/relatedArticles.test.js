/**
 * Related-stories helpers (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/relatedArticles.test.js
 */

const { RELATED_POOL_SIZE, selectRelatedForReader, relatedSearchSince } = require('../utils/relatedArticles');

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

const pool = Array.from({ length: 12 }, (_, i) => ({
  _id: `a${i}`,
  category: ['sports', 'iran', 'tech'][i % 3],
  similarity: 1 - i / 100,
}));
const ids = (list) => list.map((a) => a._id).join(',');

console.log('selectRelatedForReader');
{
  assert(RELATED_POOL_SIZE >= 20, 'the pool covers the largest page a caller can ask for');
  assert(ids(selectRelatedForReader(pool, { limit: 5 })) === 'a0,a1,a2,a3,a4', 'no preferences: the best `limit` stories, in order');
  assert(selectRelatedForReader(pool).length === 5, 'the default limit is 5');
  assert(selectRelatedForReader(pool, { limit: 50 }).length === 12, 'a limit above the pool returns the whole pool');

  const noSports = selectRelatedForReader(pool, { limit: 5, dislikedCategories: new Set(['sports']) });
  assert(ids(noSports) === 'a1,a2,a4,a5,a7', 'a disliked category is skipped and the page is refilled from further down');

  const noA1 = selectRelatedForReader(pool, { limit: 3, dislikedArticleIds: ['a1'] });
  assert(ids(noA1) === 'a0,a2,a3', 'a disliked story is skipped');

  const objectIds = [{ toString: () => 'a0' }, { toString: () => 'a2' }];
  assert(ids(selectRelatedForReader(pool, { limit: 2, dislikedArticleIds: objectIds })) === 'a1,a3', 'ids are compared as strings (ObjectIds work)');

  const both = selectRelatedForReader(pool, { limit: 4, dislikedArticleIds: ['a1'], dislikedCategories: ['tech'] });
  assert(ids(both) === 'a0,a3,a4,a6', 'both filters apply together');

  const all = selectRelatedForReader(pool, { limit: 5, dislikedCategories: ['sports', 'iran', 'tech'] });
  assert(Array.isArray(all) && all.length === 0, 'everything disliked: an empty list, not an error');

  const before = JSON.stringify(pool);
  const picked = selectRelatedForReader(pool, { limit: 3, dislikedCategories: ['iran'] });
  assert(JSON.stringify(pool) === before && picked !== pool, 'the shared pool is not modified');
  assert(picked[0] === pool[0], 'stories are passed through as they are');

  assert(selectRelatedForReader(null).length === 0 && selectRelatedForReader([]).length === 0 && selectRelatedForReader(undefined, { limit: 3 }).length === 0, 'a missing or empty pool gives an empty list');
  assert(ids(selectRelatedForReader(pool, { limit: 2, dislikedArticleIds: [null, undefined, ''], dislikedCategories: [null, ''] })) === 'a0,a1', 'empty entries in the reader\'s lists are ignored');
}

console.log('relatedSearchSince');
{
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 26, 12);
  const fresh = relatedSearchSince(new Date(now - 2 * 60 * 60 * 1000), { days: 30, now });
  assert(fresh.getTime() === now - 2 * 60 * 60 * 1000 - 30 * DAY, 'a fresh article: the window starts 30 days before it was published');

  const old = relatedSearchSince(new Date(now - 90 * DAY), { days: 30, now });
  assert(old.getTime() === now - 120 * DAY, 'an old article: the window still reaches 30 days behind the article itself');

  const future = relatedSearchSince(new Date(now + 5 * DAY), { days: 30, now });
  assert(future.getTime() === now - 30 * DAY, 'a publish date in the future is treated as now');

  assert(relatedSearchSince(null, { days: 30, now }).getTime() === now - 30 * DAY, 'no publish date: counted back from now');
  assert(relatedSearchSince('not a date', { days: 7, now }).getTime() === now - 7 * DAY, 'an unreadable publish date: counted back from now');
  assert(relatedSearchSince('2026-12-01T00:00:00Z', { days: 7, now }).getTime() === Date.UTC(2026, 10, 24), 'ISO strings are accepted');
  assert(relatedSearchSince(new Date(now), { days: 30, now }) instanceof Date, 'returns a Date (the search filter needs one)');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
