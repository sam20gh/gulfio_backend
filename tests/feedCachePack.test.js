/**
 * Feed cache payload packing tests (pure logic — no Mongo, no Redis, no network).
 * Run: node tests/feedCachePack.test.js
 */

const {
  PACK_PREFIX,
  packJson,
  unpackJson,
  packFeedPage,
  unpackFeedPage,
} = require('../utils/feedCachePack');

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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function rejects(fn) {
  try {
    await fn();
    return false;
  } catch (e) {
    return true;
  }
}

const body = 'متن خبر '.repeat(600); // ~5KB of Farsi, like a real article
const page = [
  { _id: 'a1', title: 'یک', content: `${body}1`, category: 'iran', isLight: true, likedBy: ['u1'] },
  { _id: 'a2', title: 'Two', content: `${body}2`, category: 'world', _explorationInjected: true },
  { _id: 'a3', title: 'No content field', category: 'sports' },
];
const store = new Map(page.map((a) => [a._id, a.content]));
// Stand-in for the Mongo lookup: re-attach content, drop articles that no longer exist.
const attach = async (articles) =>
  articles
    .filter((a) => store.has(a._id))
    .map((a) => (store.get(a._id) === undefined ? a : { ...a, content: store.get(a._id) }));
const neverCalled = async () => {
  throw new Error('attachContent should not be called');
};

(async () => {
  console.log('packJson / unpackJson');
  {
    const value = { a: 1, list: ['x', 'ی'], nested: { ok: true } };
    const packed = await packJson(value);
    assert(packed.startsWith(PACK_PREFIX), 'packed values carry the prefix');
    assert(same(await unpackJson(packed), value), 'round-trips a JSON value');
    assert(same(await unpackJson(JSON.stringify(value)), value), 'reads legacy plain JSON');
    assert((await unpackJson(null)) === null, 'null stays null');
    assert((await unpackJson('')) === null, 'empty string is null');
    assert(await rejects(() => unpackJson(`${PACK_PREFIX}not-gzip`)), 'corrupt packed value throws');
    assert(await rejects(() => unpackJson('{broken')), 'corrupt legacy value throws');
  }

  console.log('packFeedPage / unpackFeedPage');
  {
    const packed = await packFeedPage(page, '123_456');
    const raw = JSON.stringify(page);
    assert(packed.length < raw.length / 10, `content-free page is >10x smaller (${raw.length} -> ${packed.length} chars)`);
    assert(!(await unpackJson(packed)).articles.some((a) => 'content' in a), 'no content is stored');

    const out = await unpackFeedPage(packed, attach);
    assert(out.tag === '123_456', 'tag survives');
    assert(out.articles.length === 3, 'all articles come back');
    assert(out.articles.every((a, i) => a._id === page[i]._id), 'order is preserved');
    assert(out.articles.every((a, i) => a.content === page[i].content), 'content is re-attached');
    assert(out.articles[1]._explorationInjected === true && out.articles[0].isLight === true, 'ranker flags are preserved');
    assert(!('content' in out.articles[2]), 'an article without content stays without it');

    store.delete('a2');
    const afterDelete = await unpackFeedPage(packed, attach);
    assert(same(afterDelete.articles.map((a) => a._id), ['a1', 'a3']), 'deleted articles are dropped');
    store.set('a2', page[1].content);

    const untagged = await unpackFeedPage(await packFeedPage(page), attach);
    assert(untagged.tag === null, 'tag defaults to null');

    const empty = await unpackFeedPage(await packFeedPage([]), attach);
    assert(empty && empty.articles.length === 0, 'an empty page is still a cache hit');
  }

  console.log('legacy and bad entries');
  {
    const legacy = await unpackFeedPage(JSON.stringify(page), neverCalled);
    assert(legacy.tag === null && same(legacy.articles, page), 'legacy bare array is served as-is, without a lookup');
    assert((await unpackFeedPage(null, neverCalled)) === null, 'missing entry is null');
    assert((await unpackFeedPage(await packJson({ nope: 1 }), neverCalled)) === null, 'unknown shape is null');
    assert(await rejects(() => unpackFeedPage(`${PACK_PREFIX}@@@`, attach)), 'corrupt entry throws (caller treats as miss)');
    const failing = async () => {
      throw new Error('mongo down');
    };
    assert(await rejects(async () => unpackFeedPage(await packFeedPage(page), failing)), 'a failed content lookup throws (caller treats as miss)');
  }

  console.log('requireTag');
  {
    const packed = await packFeedPage(page, '123_456');
    const hit = await unpackFeedPage(packed, attach, { requireTag: '123_456' });
    assert(hit && hit.tag === '123_456' && hit.articles.length === 3, 'a matching tag is a hit');
    assert(hit.articles.every((a, i) => a.content === page[i].content), 'a matching tag still gets its content back');
    assert((await unpackFeedPage(packed, neverCalled, { requireTag: '123_457' })) === null, 'another tag is a miss, without a content lookup');
    assert((await unpackFeedPage(await packFeedPage(page), neverCalled, { requireTag: '123_456' })) === null, 'an untagged entry is a miss');
    assert((await unpackFeedPage(JSON.stringify(page), neverCalled, { requireTag: '123_456' })) === null, 'a legacy bare array is a miss');
    assert((await unpackFeedPage(null, neverCalled, { requireTag: '123_456' })) === null, 'a missing entry is still null');
    assert(await rejects(() => unpackFeedPage(`${PACK_PREFIX}@@@`, neverCalled, { requireTag: 'x' })), 'a corrupt entry still throws');
    const loose = await unpackFeedPage(packed, attach, {});
    assert(loose && loose.tag === '123_456', 'empty options behave like no options');
    const emptyHit = await unpackFeedPage(await packFeedPage([], 't'), attach, { requireTag: 't' });
    assert(emptyHit && emptyHit.articles.length === 0, 'an empty page with the right tag is a hit');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
