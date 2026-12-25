/**
 * Compact payloads for the personalized-feed Redis caches.
 *
 * Redis is a long network hop from the API (~230ms per round trip), and a
 * value larger than one TCP window (~14KB) costs extra round trips to
 * download. A 20-article feed page is 70–150KB of JSON, ~87% of it article
 * `content`, so a "cache hit" used to cost four or five round trips.
 *
 * packJson / unpackJson: gzip + base64 behind a prefix, for any JSON value.
 * packFeedPage / unpackFeedPage: the same, minus `content`, which the caller
 * re-attaches from Mongo on read — Mongo is in-region, so one indexed lookup
 * is far cheaper than hauling the text back from Redis. Everything the ranker
 * computed (order, flags, source fields) stays in the cached copy.
 *
 * Values without the prefix are read as the plain JSON written by older
 * revisions, so both formats can coexist during a rollout.
 */
const zlib = require('zlib');
const { promisify } = require('util');

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const PACK_PREFIX = 'gz1:';

async function packJson(value) {
  const zipped = await gzipAsync(JSON.stringify(value));
  return PACK_PREFIX + zipped.toString('base64');
}

/** @returns {Promise<any|null>} null for an empty/missing value; throws on a corrupt one. */
async function unpackJson(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (!raw.startsWith(PACK_PREFIX)) return JSON.parse(raw);
  const unzipped = await gunzipAsync(Buffer.from(raw.slice(PACK_PREFIX.length), 'base64'));
  return JSON.parse(unzipped.toString('utf8'));
}

/**
 * @param {object[]} articles - a response-ready feed page
 * @param {string|null} tag - opaque freshness marker stored with the page
 */
function packFeedPage(articles, tag = null) {
  const slim = articles.map(({ content, ...rest }) => rest);
  return packJson({ slim: true, tag, articles: slim });
}

/**
 * @param {string|null} raw - value read from Redis
 * @param {(articles: object[]) => Promise<object[]>} attachContent - puts
 *   `content` back on content-free articles (and may drop deleted ones)
 * @returns {Promise<{tag: string|null, articles: object[]}|null>} null when
 *   there is nothing usable. Throws if the value is corrupt or attachContent
 *   fails — callers treat that as a cache miss.
 */
async function unpackFeedPage(raw, attachContent) {
  const value = await unpackJson(raw);
  if (!value) return null;
  // Legacy entry: a bare array that still carries its content.
  if (Array.isArray(value)) return { tag: null, articles: value };
  if (!Array.isArray(value.articles)) return null;
  const articles = value.slim ? await attachContent(value.articles) : value.articles;
  return { tag: value.tag ?? null, articles };
}

module.exports = { PACK_PREFIX, packJson, unpackJson, packFeedPage, unpackFeedPage };
