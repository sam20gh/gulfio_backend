const axios = require('axios');
const cheerio = require('cheerio');
const xml2js = require('xml2js');
const mongoose = require('mongoose');
const Source = require('../models/Source');
const Article = require('../models/Article');
const { extractContentWithFallback, safeSelect, detectBlock, fallbackImage } = require('./selectorTools');
const { looksTruncated, stripReadMore } = require('../utils/rssTeaser');
const { articlePageReason, isImageMedia, parseFeedDate } = require('../utils/rssItem');
const { decodeEmailCloaks } = require('../utils/emailCloak');
// The module exports the function itself (module.exports = fetchWithPuppeteer), not an object.
const fetchWithPuppeteer = require('./fetchWithPuppeteer');

// Utility functions from the main scraper
function cleanText(text) {
    if (!text || typeof text !== 'string') return '';
    return text
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

function isElementVisible($, el) {
    const $el = $(el);
    const style = $el.attr('style') || '';
    if (style.includes('display: none') || style.includes('display:none') ||
        style.includes('visibility: hidden') || style.includes('visibility:hidden')) {
        return false;
    }

    const className = $el.attr('class') || '';
    const hiddenClasses = ['hidden', 'hide', 'invisible', 'sr-only', 'screen-reader-only', 'visually-hidden'];
    if (hiddenClasses.some(cls => className.includes(cls))) {
        return false;
    }

    const id = $el.attr('id') || '';
    const garbagePatterns = ['ad-', 'advertisement', 'banner', 'popup', 'modal', 'overlay', 'sidebar'];
    if (garbagePatterns.some(pattern => className.toLowerCase().includes(pattern) || id.toLowerCase().includes(pattern))) {
        return false;
    }

    return true;
}

// 🔧 Clean Next.js image proxy URLs - extract the real image URL
function cleanImageUrl(url) {
    if (!url) return null;

    // If Next.js proxy URL → extract & decode the real image URL
    if (url.includes('/_next/image')) {
        const real = url.split('url=')[1]?.split('&')[0];
        return real ? decodeURIComponent(real) : null;
    }

    return url;
}

function normalizeImages(imgs, baseUrl) {
    const EXCLUDE_FILES = new Set([
        'insta_icon_5.svg', 'facebook.svg', 'tiktok_icon.svg', 'x_logo_1.svg', 'whatsapp.svg', 'mail.svg'
    ]);
    function unwrapCssUrl(s) {
        if (!s) return s;
        const m = s.match(/^\s*url\((?:'|")?([^'")]+)(?:'|")?\)\s*$/i);
        return m ? m[1] : s;
    }
    function absolutize(u) {
        try {
            return new URL(u, baseUrl).toString();
        } catch {
            return u;
        }
    }
    return Array.from(new Set(
        (imgs || [])
            .map(unwrapCssUrl)
            .map(cleanImageUrl)                                     // Handle Next.js /_next/image proxy URLs
            .map(u => u && u.trim())
            .filter(Boolean)
            .filter(u => !/^data:/i.test(u))
            .filter(src => {
                const url = src.toLowerCase();
                return !url.includes('1x1') &&
                    !url.includes('pixel') &&
                    !url.includes('tracker') &&
                    !url.includes('analytics');
            })
            .map(src => {
                src = src.replace(/w=\d+/g, 'w=800');
                if (src.startsWith('//')) return 'https:' + src;
                if (src.startsWith('/')) return `${baseUrl.replace(/\/$/, '')}${src}`;
                return src;
            })
            .map(absolutize)
            .filter(u => {
                try {
                    const name = new URL(u).pathname.split('/').pop().toLowerCase();
                    if (EXCLUDE_FILES.has(name)) return false;
                    if (/\/wp-content\/themes\/whatson-grow\/images\//i.test(u) && name.endsWith('.svg')) return false;
                    return true;
                } catch { return false; }
            })
    ));
}

// ───────────────────────────── Khaleej Times adapter ─────────────────────────────
// Mirrors the adapter in scrape.js so test results match production. KT's generic
// h2/h3 + "p" + "img" selectors over-match (section links, lazy SVG placeholders,
// every paragraph on the page); this pins the real card / body / image structure.
function isKhaleejTimes(source) {
    const hay = `${source.name || ''} ${source.url || ''} ${source.baseUrl || ''}`.toLowerCase();
    return hay.includes('khaleejtimes') || hay.includes('khaleej times');
}

// KT story URLs end in a long hyphenated slug; section index pages (/business,
// /business/markets) have a short single-word final segment and are skipped.
function isKhaleejArticleUrl(url) {
    try {
        const { pathname } = new URL(url);
        const segs = pathname.split('/').filter(Boolean);
        if (segs.length < 2) return false;
        const slug = segs[segs.length - 1];
        return slug.includes('-') && slug.length > 15;
    } catch {
        return false;
    }
}

// Top-level section of a path, e.g. "/business/markets" → "business".
function topLevelSection(urlOrPath) {
    try {
        const pathname = urlOrPath.startsWith('http') ? new URL(urlOrPath).pathname : urlOrPath;
        return pathname.split('/').filter(Boolean)[0] || null;
    } catch {
        return null;
    }
}

function resolveHref(href, source) {
    if (!href || href === ':' || href === '') return null;
    if (href.startsWith('//')) return 'https:' + href;
    if (href.startsWith('http')) return href;
    // Root-relative hrefs resolve against the site ORIGIN, as a browser does. Joining them onto
    // a baseUrl that carries a section path doubled it (/world/world/…), which 404'd every
    // Emirates247 story from Oct 2026 and stored doubled Gulf News URLs. The href is appended
    // verbatim (not re-serialised via URL) so stored URLs keep their exact form for dedupe.
    if (href.startsWith('/')) {
        try {
            return `${new URL(source.baseUrl || source.url).origin}${href}`;
        } catch { /* malformed baseUrl — fall back to the old join below */ }
    }
    let baseUrl = source.baseUrl;
    if (!baseUrl) {
        try {
            const urlObj = new URL(source.url);
            baseUrl = `${urlObj.protocol}//${urlObj.hostname}`;
        } catch {
            baseUrl = source.url.replace(/\/$/, '');
        }
    } else {
        baseUrl = baseUrl.replace(/\/$/, '');
    }
    return href.startsWith('/') ? `${baseUrl}${href}` : `${baseUrl}/${href}`;
}

// ───────────────────────────── API-listing adapter (data-driven) ─────────────────────────────
// Mirrors scrape.js so the test harness matches production. Sites with an AJAX/JSON-rendered
// listing (e.g. sharjah24.ae) are described by a `source.listApi` config (or a built-in below)
// and discovered via their endpoint instead of DOM selectors. See scrape.js for the full
// config shape. Built-ins let known sites work with zero DB config; source.listApi overrides.
const BUILTIN_LIST_APIS = [
    {
        match: 'sharjah24',
        config: {
            urlTemplate: '/api/feature/ArticlesList/GetArticles?typeID={typeID}&pageNo=1&pageSize={pageSize}&culture={culture}',
            inputs: { typeID: 'txtTypeID', pageSize: 'txtNOOfItemPerPage', culture: 'txtCulture' },
            defaults: { pageSize: '20', culture: 'en' },
            lowercase: ['culture'],
            headers: { 'X-Requested-With': 'XMLHttpRequest' },
            doubleDecode: true,
            articlesPath: 'Articles',
            urlField: 'DetailPageUrl',
            urlRewrite: { from: '^/(ar|en)/', to: '/{culture}/' },
            contentSelector: '.news-detail-heading.default-text-editor',
            preferOgImage: true
        }
    }
];

function getListApiConfig(source) {
    if (source.listApi && source.listApi.urlTemplate) return source.listApi;
    const hay = `${source.name || ''} ${source.url || ''} ${source.baseUrl || ''}`.toLowerCase();
    const builtin = BUILTIN_LIST_APIS.find(b => hay.includes(b.match));
    return builtin ? builtin.config : null;
}

function readHiddenInput($, id) {
    const $el = $(`#${id}`);
    return ($el.val() || $el.attr('value') || '').trim();
}

function getByPath(obj, path) {
    if (!path) return obj;
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

async function fetchApiListingLinks($, source, cfg) {
    const values = {};
    for (const [key, inputId] of Object.entries(cfg.inputs || {})) {
        values[key] = readHiddenInput($, inputId);
    }
    for (const [key, val] of Object.entries(cfg.defaults || {})) {
        if (!values[key]) values[key] = val;
    }
    for (const key of cfg.lowercase || []) {
        if (values[key]) values[key] = values[key].toLowerCase();
    }

    const templatePlaceholders = [...cfg.urlTemplate.matchAll(/\{(\w+)\}/g)].map(m => m[1]);
    const missing = templatePlaceholders.filter(p => !values[p]);
    if (missing.length) {
        console.warn(`⚠️ ${source.name}: listApi placeholders unresolved [${missing.join(', ')}]`);
        return [];
    }

    const path = cfg.urlTemplate.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(values[k] ?? ''));
    const apiUrl = /^https?:\/\//i.test(path) ? path : `${new URL(source.url).origin}${path}`;

    let payload;
    try {
        const res = await axios.get(apiUrl, {
            timeout: 10000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
                'Referer': source.url,
                'Accept': '*/*',
                ...(cfg.headers || {})
            }
        });
        payload = res.data;
        const maxDecode = cfg.doubleDecode ? 2 : 1;
        for (let i = 0; i < maxDecode && typeof payload === 'string'; i++) {
            try { payload = JSON.parse(payload); } catch { break; }
        }
    } catch (err) {
        console.warn(`⚠️ ${source.name}: listApi request failed: ${err.message}`);
        return [];
    }

    const articles = getByPath(payload, cfg.articlesPath || 'Articles') || [];
    const urlField = cfg.urlField || 'url';
    // API url fields are root-absolute paths — resolve against the site ORIGIN, not
    // source.baseUrl (which may carry a locale prefix like "/en", yielding /en/en/…).
    const origin = new URL(source.url).origin;
    const links = [];
    for (const a of articles) {
        if (!a) continue;
        // Mirrors scraper-job: skipIfField drops link-out items, itemUrlTemplate builds the
        // URL from item fields when the API has no URL field.
        if (cfg.skipIfField && a[cfg.skipIfField]) continue;
        let u = cfg.itemUrlTemplate
            ? cfg.itemUrlTemplate.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(a[k] ?? ''))
            : a[urlField];
        if (!u) continue;
        if (cfg.urlRewrite && cfg.urlRewrite.from) {
            const to = String(cfg.urlRewrite.to || '').replace(/\{(\w+)\}/g, (_, k) => values[k] ?? '');
            u = u.replace(new RegExp(cfg.urlRewrite.from, 'i'), to);
        }
        let abs;
        if (/^https?:\/\//i.test(u)) abs = u;
        else if (u.startsWith('//')) abs = 'https:' + u;
        else abs = origin + (u.startsWith('/') ? u : '/' + u);
        if (abs && !links.includes(abs)) links.push(abs);
    }
    console.log(`📰 ${source.name}: listApi returned ${links.length} links (${JSON.stringify(values)})`);
    return links;
}

// Collect KT story links from the listing card containers, keep only real story URLs,
// and pin them to the source's own section. Falls back to all anchors if markup changes.
function parseKhaleejLinks($, source) {
    const section = topLevelSection(source.url);
    const collect = (selector) => {
        const out = [];
        $(selector).each((_, el) => {
            const url = resolveHref($(el).attr('href'), source);
            if (!url || !isKhaleejArticleUrl(url)) return;
            if (section && topLevelSection(url) !== section) return;
            if (!out.includes(url)) out.push(url);
        });
        return out;
    };

    const CARD_SELECTOR =
        '.card-article-list-item a[href], .subsection-listing-article-box a[href], .post-title-rows a[href]';
    let links = collect(CARD_SELECTOR);
    if (links.length === 0) {
        console.log(`🔎 KT: no links via card containers for ${source.name}, falling back to all anchors`);
        links = collect('a[href]');
    }
    return links;
}

// ---------------------------------------------------------------------------
// Freshness — a source can pass every extraction check and still be dead: the
// site stops publishing, the listing keeps serving the same old links, and each
// scheduled run silently saves nothing (El Balad Sport froze in Sep 2025 this way).
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_PUBLISH_DAYS = 30;
const FREQUENCY_HOURS = { hourly: 1, '3hours': 3, '6hours': 6, '9hours': 9, '12hours': 12, daily: 24, weekly: 168 };

function parseDate(value) {
    if (!value || typeof value !== 'string') return null;
    const d = new Date(value.trim());
    return Number.isNaN(d.getTime()) ? null : d;
}

/** Publish date from JSON-LD, then common meta tags, then the first <time datetime>. */
function extractPublishedAt($) {
    let found = null;
    $('script[type="application/ld+json"]').each((_, el) => {
        if (found) return;
        let data;
        try { data = JSON.parse($(el).contents().text()); } catch { return; }
        const stack = [data];
        while (stack.length && !found) {
            const node = stack.shift();
            if (!node || typeof node !== 'object') continue;
            if (Array.isArray(node)) { stack.push(...node); continue; }
            found = parseDate(node.datePublished);
            if (node['@graph']) stack.push(node['@graph']);
        }
    });
    if (found) return found;

    const metaSelectors = [
        'meta[property="article:published_time"]',
        'meta[name="article:published_time"]',
        'meta[itemprop="datePublished"]',
        'meta[name="pubdate"]',
        'meta[name="publish-date"]',
        'meta[name="date"]',
    ];
    for (const sel of metaSelectors) {
        const d = parseDate($(sel).attr('content'));
        if (d) return d;
    }
    return parseDate($('[itemprop="datePublished"]').attr('datetime')) || parseDate($('time[datetime]').first().attr('datetime'));
}

function formatAge(ms) {
    const days = Math.floor(ms / DAY_MS);
    if (days >= 1) return `${days} day${days === 1 ? '' : 's'}`;
    const hours = Math.max(1, Math.floor(ms / (60 * 60 * 1000)));
    return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * Flags dormant sources. Adds `freshness` + `warnings` to the results and echoes each
 * warning into `steps` so older consumers that only render the step log still see it.
 *
 * "Every link already stored" is only a warning when the source also hasn't saved a new
 * article for a while — otherwise any hourly source tested right after its scheduled run
 * would trip it. The quiet window is 2× the scrape interval, minimum 48h.
 */
async function assessFreshness(source, links, publishDates, testResults) {
    const now = Date.now();
    const freshness = {
        linksFound: links.length,
        linksAlreadyStored: null,
        lastSavedAt: null,
        newestPublishedAt: null,
        stale: false,
        failing: false,
    };
    testResults.freshness = freshness;
    const warn = (msg) => {
        freshness.stale = true;
        testResults.warnings.push(msg);
        testResults.steps.push(`⚠️ ${msg}`);
    };

    try {
        const urls = links.filter((u) => typeof u === 'string' && u);
        if (urls.length > 0) {
            const strip = (u) => u.replace(/\/+$/, '');
            const variants = [...new Set(urls.flatMap((u) => [strip(u), `${strip(u)}/`]))];
            const stored = await Article.find({ url: { $in: variants } }).select('url').lean();
            const storedSet = new Set(stored.map((a) => strip(a.url)));
            freshness.linksAlreadyStored = urls.filter((u) => storedSet.has(strip(u))).length;

            const latest = await Article.findOne({ sourceId: source._id }).sort({ _id: -1 }).select('_id').lean();
            if (latest) freshness.lastSavedAt = latest._id.getTimestamp().toISOString();

            if (freshness.linksAlreadyStored === urls.length) {
                const quietMs = Math.max(48, 2 * (FREQUENCY_HOURS[source.frequency] || 24)) * 60 * 60 * 1000;
                const sinceSaved = latest ? now - latest._id.getTimestamp().getTime() : Infinity;
                if (sinceSaved > quietMs) {
                    warn(`All ${urls.length} links on the listing are already stored and no new article has been saved in ${latest ? formatAge(sinceSaved) : 'ever'} — the site may have stopped publishing`);
                } else {
                    testResults.steps.push(`ℹ️ All ${urls.length} links already stored (last new article saved ${formatAge(sinceSaved)} ago)`);
                }
            } else {
                const fresh = urls.length - freshness.linksAlreadyStored;
                testResults.steps.push(`✅ ${fresh} of ${urls.length} links are new`);
                // New stories keep appearing but none get stored: items are failing between
                // fetch and save (24.ae: 6 months of Invalid Date rejections, no error surfaced).
                const quietMs = Math.max(48, 2 * (FREQUENCY_HOURS[source.frequency] || 24)) * 60 * 60 * 1000;
                // Never saved anything: measure from when the source was added (Darb24 never saved one).
                const savedAt = latest ? latest._id.getTimestamp().getTime()
                    : source._id && typeof source._id.getTimestamp === 'function' ? source._id.getTimestamp().getTime() : null;
                const sinceSaved = savedAt == null ? null : now - savedAt;
                const scrapedSince = source.lastScraped && new Date(source.lastScraped).getTime() > savedAt;
                if (sinceSaved != null && sinceSaved > quietMs && scrapedSince) {
                    freshness.failing = true;
                    const msg = latest
                        ? `${fresh} stories here aren't stored, yet nothing has been saved in ${formatAge(sinceSaved)} although the scraper keeps running — stories are failing before they're saved. Check the scraper-job logs for this source.`
                        : `${fresh} stories here aren't stored and this source has never saved one in the ${formatAge(sinceSaved)} since it was added, although the scraper runs it — stories are failing before they're saved. Check the scraper-job logs for this source.`;
                    testResults.warnings.push(msg);
                    testResults.steps.push(`⚠️ ${msg}`);
                }
            }
        }

        const dates = publishDates.filter(Boolean);
        if (dates.length > 0) {
            const newest = new Date(Math.max(...dates.map((d) => d.getTime())));
            freshness.newestPublishedAt = newest.toISOString();
            const age = now - newest.getTime();
            if (age > STALE_PUBLISH_DAYS * DAY_MS) {
                warn(`Newest tested article was published ${newest.toISOString().slice(0, 10)} (${formatAge(age)} ago) — older than ${STALE_PUBLISH_DAYS} days`);
            }
        } else if (testResults.articles.length > 0) {
            testResults.steps.push('ℹ️ No publish date found on tested articles — age check skipped');
        }
    } catch (err) {
        console.warn('⚠️ Freshness check failed:', err.message);
        testResults.steps.push(`ℹ️ Freshness check skipped: ${err.message}`);
    }
}

/**
 * Production's RSS full-article read (scraper-job/scraper/rssScraperV3.js enhanceContent):
 * same trigger, user agent, timeout, default selector and per-element text join, so the
 * Studio test shows what the scraper will actually save. Runs from the backend's Cloud Run
 * region, which also makes it the honest check for CDN/WAF blocks on article pages.
 */
const RSS_DEFAULT_CONTENT_SELECTOR = 'article p, .content p, .entry-content p, .post-content p, .article-body p, p';

/** The text production saves from an RSS item's article page (`$` is consumed: cloaks decoded, scripts removed). */
function extractRssPageText($, source) {
    const selector = source.contentSelector || RSS_DEFAULT_CONTENT_SELECTOR;
    decodeEmailCloaks($);
    const sel = safeSelect($, selector);
    if (!sel.ok) return { text: '', error: `contentSelector “${selector}” can’t be used on article pages (${sel.error})`, selector };
    sel.$els.find('script, style, noscript, template').remove();
    const parts = [];
    sel.$els.each((_, el) => {
        const t = $(el).text().trim();
        if (t.length > 10) parts.push(t);
    });
    return { text: parts.join('\n\n'), selector, defaulted: !source.contentSelector };
}

async function readRssArticlePage(url, source) {
    let response;
    try {
        response = await axios.get(url, {
            timeout: 8000,
            validateStatus: () => true,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36' },
        });
    } catch (err) {
        return { text: '', error: `Article page fetch failed: ${err.message}` };
    }
    const body = typeof response.data === 'string' ? response.data : '';
    const block = detectBlock({ status: response.status, headers: response.headers || {}, body });
    if (block) return { text: '', error: `Article page blocked by ${block.vendor} (${block.mode}, HTTP ${response.status})` };
    if (response.status >= 400) return { text: '', error: `Article page answered HTTP ${response.status}` };
    return extractRssPageText(cheerio.load(body), source);
}

// ---------------------------------------------------------------------------
// Feed items — read the way production's rssScraperV3 does (content:encoded before
// description, media marked by type="image/…" counts as an image, localized dates).
// ---------------------------------------------------------------------------

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** Text of an xml2js node ({ explicitArray: false, mergeAttrs: true }): a string, or `_` when the element has attributes. */
function xmlText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return xmlText(v[0]);
    if (typeof v === 'object' && typeof v._ === 'string') return v._;
    return '';
}

async function parseFeed(xml) {
    const parser = new xml2js.Parser({ explicitArray: false, ignoreAttrs: false, mergeAttrs: true });
    const result = await parser.parseStringPromise(String(xml).replace(/^\uFEFF/, ''));
    const feedType = result.rss ? 'RSS' : result.feed ? 'Atom' : result['rdf:RDF'] ? 'RDF' : 'Unknown';
    const items = feedType === 'RSS' ? asArray(result.rss.channel && result.rss.channel.item)
        : feedType === 'Atom' ? asArray(result.feed.entry)
            : feedType === 'RDF' ? asArray(result['rdf:RDF'].item)
                : [];
    return { feedType, items };
}

/** One feed item → the fields production extracts. `baseUrl` resolves relative image URLs. */
function readRssItem(item, feedType, baseUrl) {
    const atom = feedType === 'Atom';
    const title = xmlText(item.title).replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim();

    const fullBody = atom ? xmlText(item.content) : xmlText(item['content:encoded']);
    const summary = atom ? xmlText(item.summary) : xmlText(item.description);
    const html = (fullBody.trim() ? fullBody : summary).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    const text = cheerio.load(`<div>${html}</div>`).text().replace(/\s+/g, ' ').trim();

    let url;
    if (atom) {
        const links = asArray(item.link);
        const alt = links.find((l) => l && typeof l === 'object' && (!l.rel || l.rel === 'alternate')) || links[0];
        url = typeof alt === 'string' ? alt : (alt && alt.href) || xmlText(item.id);
    } else {
        url = xmlText(item.link) || xmlText(item.guid);
    }
    url = String(url || '').trim();

    const pubDateRaw = (atom
        ? xmlText(item.published) || xmlText(item.updated)
        : xmlText(item.pubDate) || xmlText(item['dc:date'])).trim();

    const images = [];
    const media = [
        ...asArray(item['media:content']),
        ...asArray(item['media:group']).flatMap((g) => asArray(g && g['media:content'])),
    ];
    for (const m of media) if (m && typeof m === 'object' && isImageMedia(m)) images.push(m.url);
    for (const t of asArray(item['media:thumbnail'])) if (t && typeof t === 'object' && t.url) images.push(t.url);
    for (const e of asArray(item.enclosure)) if (e && typeof e === 'object' && isImageMedia(e)) images.push(e.url);
    const imgRegex = /<img[^>]+src="([^"]+)"/gi;
    let match;
    while ((match = imgRegex.exec(html)) !== null) images.push(match[1]);

    return {
        title,
        url,
        html,
        text,
        hasFullBody: Boolean(fullBody.trim()),
        images: normalizeImages([...new Set(images)], baseUrl),
        pubDateRaw,
        publishedAt: parseFeedDate(pubDateRaw),
        // Readable by a plain `new Date()` — what the scraper relied on before localized dates.
        standardDate: Boolean(pubDateRaw) && !Number.isNaN(new Date(pubDateRaw).getTime()),
    };
}

/**
 * Test RSS feed parsing for a single RSS source
 * @param {Object} source - Source document from MongoDB
 * @returns {Object} Test results including extracted RSS data and any errors
 */
async function testRSSSource(source) {
    console.log(`📡 Testing RSS feed: ${source.name}`);
    console.log(`🔗 RSS URL: ${source.url}`);

    const testResults = {
        source: {
            name: source.name,
            url: source.url,
            type: 'rss'
        },
        steps: [],
        articles: [],
        errors: [],
        warnings: [],
        success: false
    };

    try {
        // Step 1: Fetch RSS feed
        testResults.steps.push('Fetching RSS feed...');
        console.log('📥 Fetching RSS feed...');

        const response = await axios.get(source.url, {
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; RSS-Reader/1.0)',
                'Accept': 'application/rss+xml, application/xml, text/xml'
            }
        });

        testResults.steps.push(`✅ RSS feed fetched (${response.data.length} bytes)`);
        console.log(`✅ RSS feed fetched (${response.data.length} bytes)`);

        // Step 2: Parse XML
        testResults.steps.push('Parsing XML content...');
        console.log('🔍 Parsing XML content...');

        const { feedType, items } = await parseFeed(response.data);
        testResults.steps.push(`✅ ${feedType} feed parsed successfully`);
        console.log(`✅ ${feedType} feed parsed successfully`);

        testResults.steps.push(`✅ Found ${items.length} items in feed`);
        console.log(`✅ Found ${items.length} items in feed`);

        if (items.length === 0) {
            testResults.errors.push('No items found in RSS feed');
            testResults.steps.push('❌ No items found in feed');
            return testResults;
        }

        // Step 3: Process first 3 items
        const testItems = items.slice(0, 3);
        const baseUrl = new URL(source.url).origin;
        testResults.steps.push(`Processing first ${testItems.length} items...`);

        for (let i = 0; i < testItems.length; i++) {
            const item = testItems[i];
            console.log(`🧪 Testing RSS item ${i + 1}`);

            try {
                const it = readRssItem(item, feedType, baseUrl);
                const { title, url, html: content } = it;
                let textContent = it.text;

                // Same rule as production: short, teaser or summary-only text → read the article page.
                const reason = articlePageReason(textContent, { hasFullBody: it.hasFullBody });
                if (reason && /^https?:\/\//i.test(url)) {
                    const what = { short: 'short text', teaser: 'a teaser', summary: 'only a summary' }[reason];
                    const page = await readRssArticlePage(url, source);
                    if (page.error) {
                        testResults.warnings.push(`Item ${i + 1}: ${page.error}. The feed text will be saved instead.`);
                    } else if (page.text.length > textContent.length) {
                        testResults.steps.push(`✅ Item ${i + 1}: feed had ${what} (${textContent.length} chars) — read ${page.text.length} chars from the article page${page.defaulted ? ' with the default selector' : ''}`);
                        textContent = page.text;
                    } else {
                        testResults.warnings.push(`Item ${i + 1}: the feed has ${what} (${textContent.length} chars) and the article page gave no more with contentSelector “${page.selector}” (${page.text.length} chars). Set a contentSelector for the article body — Diagnose can suggest one.`);
                    }
                }
                if (looksTruncated(textContent)) textContent = stripReadMore(textContent);

                if (it.pubDateRaw && !it.publishedAt) {
                    testResults.warnings.push(`Item ${i + 1}: publish date “${it.pubDateRaw}” can’t be read — production saves the scrape time instead.`);
                } else if (it.publishedAt && !it.standardDate && i === 0) {
                    testResults.steps.push(`ℹ️ Feed dates are localized (“${it.pubDateRaw}”) — read as ${it.publishedAt.toISOString()}`);
                }

                const images = it.images;
                const articleData = {
                    url: url || 'No URL found',
                    title: title || 'No title found',
                    content: textContent || 'No content found',
                    htmlContent: content,
                    images: images,
                    pubDate: it.pubDateRaw,
                    publishedAt: it.publishedAt ? it.publishedAt.toISOString() : null,
                    contentLength: textContent.length,
                    titleLength: title.length,
                    imageCount: images.length
                };

                testResults.articles.push(articleData);
                console.log(`📊 RSS Item ${i + 1} - Title: "${title.slice(0, 50)}...", Content: ${textContent.length} chars, Images: ${images.length}`);

            } catch (itemError) {
                const errorMsg = `Error processing RSS item ${i + 1}: ${itemError.message}`;
                testResults.errors.push(errorMsg);
                console.error(`❌ ${errorMsg}`);
            }
        }

        testResults.steps.push(`✅ Completed processing ${testResults.articles.length} RSS items`);

        const itemUrls = items.map((item) => readRssItem(item, feedType, baseUrl).url);
        await assessFreshness(source, itemUrls, testResults.articles.map((a) => parseDate(a.publishedAt)), testResults);
        testResults.success = testResults.articles.length > 0 && testResults.articles.some(a => a.title !== 'No title found');

        console.log(`🏁 RSS test completed for ${source.name}`);
        console.log(`📊 Results: ${testResults.articles.length} items processed, ${testResults.errors.length} errors`);

        return testResults;

    } catch (error) {
        console.error(`❌ RSS test failed for ${source.name}:`, error);
        testResults.errors.push(`RSS parsing failed: ${error.message}`);
        testResults.steps.push('❌ RSS test failed during processing');
        return testResults;
    }
}

// Fields Studio's "Diagnose & fix" playground may override for an unsaved preview run.
const PREVIEW_FIELDS = ['listSelector', 'linkSelector', 'titleSelector', 'contentSelector', 'imageSelector', 'baseUrl'];

/**
 * Test scraping functionality for a single source
 * @param {string} sourceId - MongoDB ObjectId of the source to test
 * @param {Object} [opts]
 * @param {Object} [opts.overrides] - unsaved selector values to test instead of the stored ones
 * @returns {Object} Test results including extracted data and any errors
 */
async function testSingleSource(sourceId, { overrides } = {}) {
    console.log(`🧪 Starting test scrape for source ID: ${sourceId}`);

    // Ensure MongoDB connection
    if (mongoose.connection.readyState !== 1) {
        console.log('⚠️ MongoDB not connected. Connecting now...');
        try {
            await mongoose.connect(process.env.MONGO_URI, {
                useNewUrlParser: true,
                useUnifiedTopology: true
            });
            console.log('✅ MongoDB connected for test.');
        } catch (connectError) {
            console.error('❌ MongoDB connection failed:', connectError);
            throw connectError;
        }
    }

    try {
        // Find the source (plain object, so preview overrides never touch the stored doc)
        let source = await Source.findById(sourceId).lean();
        if (!source) {
            throw new Error(`Source with ID ${sourceId} not found`);
        }
        if (overrides) {
            source = { ...source };
            for (const k of PREVIEW_FIELDS) {
                if (typeof overrides[k] === 'string') source[k] = overrides[k];
            }
        }

        console.log(`🎯 Testing source: ${source.name}`);
        console.log(`🔗 URL: ${source.url}`);
        console.log(`📊 Type: ${source.type || 'html'}`);

        // Check source status and warn if not active
        if (source.status && source.status !== 'active') {
            console.log(`⚠️ WARNING: Source status is "${source.status}" - this source would be skipped during normal scraping`);
        }

        // Check if this is an RSS source
        if (source.type === 'rss') {
            console.log('📡 RSS source detected, using RSS testing function...');
            return await testRSSSource(source);
        }

        console.log(`📊 Selectors - List: "${source.listSelector}", Link: "${source.linkSelector}", Title: "${source.titleSelector}", Content: "${source.contentSelector}"`);

        const testResults = {
            source: {
                name: source.name,
                url: source.url,
                type: source.type || 'html',
                status: source.status,
                selectors: {
                    listSelector: source.listSelector,
                    linkSelector: source.linkSelector,
                    titleSelector: source.titleSelector,
                    contentSelector: source.contentSelector,
                    imageSelector: source.imageSelector
                }
            },
            steps: [],
            articles: [],
            errors: [],
            warnings: [],
            success: false
        };

        // Add status warning to test results if source is not active
        if (source.status && source.status !== 'active') {
            testResults.steps.push(`⚠️ WARNING: Source status is "${source.status}" - would be skipped during normal scraping`);
        }
        if (source.skipArticles) {
            testResults.steps.push('ℹ️ Media-only source - scheduled runs skip articles (videos and reels still run)');
        }

        // Step 1: Fetch main page
        testResults.steps.push('Fetching main page...');
        console.log('📥 Fetching main page...');

        let response;
        try {
            response = await axios.get(source.url, {
                timeout: 10000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.5',
                    'Accept-Encoding': 'gzip, deflate, br',
                    'DNT': '1',
                    'Connection': 'keep-alive',
                    'Upgrade-Insecure-Requests': '1',
                }
            });
        } catch (fetchError) {
            if (fetchError.response) {
                const statusCode = fetchError.response.status;
                const statusText = fetchError.response.statusText;
                const errorMsg = `HTTP ${statusCode} ${statusText} - Website may have bot protection or be temporarily unavailable`;
                testResults.errors.push(errorMsg);
                testResults.steps.push(`❌ Failed to fetch main page: ${errorMsg}`);

                if (statusCode === 403) {
                    testResults.errors.push('403 Forbidden - This website likely has bot protection (CloudFront, DataDome, etc.)');
                    testResults.steps.push('💡 Suggestion: This source may need Puppeteer/headless browser to bypass bot protection');
                }

                return testResults;
            } else {
                throw fetchError; // Re-throw for network errors
            }
        }

        let $ = cheerio.load(response.data); testResults.steps.push(`✅ Main page fetched (${response.data.length} bytes)`);
        console.log(`✅ Main page fetched (${response.data.length} bytes)`);

        // Step 2: Extract article links
        testResults.steps.push('Extracting article links...');
        console.log(`🔍 Extracting links with selector: "${source.listSelector}"`);

        const isKT = isKhaleejTimes(source);
        const apiCfg = getListApiConfig(source);
        let links = [];
        if (apiCfg) {
            console.log('📰 listApi config detected — discovering links via JSON endpoint');
            links = await fetchApiListingLinks($, source, apiCfg);
        } else if (isKT) {
            console.log('📰 Khaleej Times detected — using KT link adapter (card containers + section scope)');
            links = parseKhaleejLinks($, source);
        } else {
            $(source.listSelector).each((_, element) => {
                const $elem = $(element);
                const linkHref = $elem.find(source.linkSelector).attr('href') || $elem.attr('href');
                // Same resolution as production (root-relative → site origin).
                const fullLink = resolveHref(linkHref, source);
                if (fullLink && !links.includes(fullLink)) {
                    links.push(fullLink);
                }
            });
        }

        testResults.steps.push(`✅ Found ${links.length} article links`);
        console.log(`✅ Found ${links.length} article links`);

        if (links.length === 0) {
            // Check if this might be a Single Page Application (SPA)
            const bodyContent = response.data.toLowerCase();
            const isSPA = bodyContent.includes('<div id="app">') ||
                bodyContent.includes('<div id="root">') ||
                bodyContent.includes('vue') ||
                bodyContent.includes('react') ||
                bodyContent.includes('angular') ||
                bodyContent.includes('chunk-vendors') ||
                bodyContent.includes('app.js') ||
                bodyContent.includes('main.js') ||
                bodyContent.includes('__nuxt') ||
                bodyContent.includes('next.js');

            if (isSPA) {
                testResults.steps.push('🔍 SPA detected, switching to Puppeteer for JavaScript rendering...');
                console.log('🔍 SPA detected, switching to Puppeteer for JavaScript rendering...');

                try {
                    const puppeteerResult = await fetchWithPuppeteer(source.url);
                    const puppeteerHtml = puppeteerResult.html;
                    $ = cheerio.load(puppeteerHtml);

                    testResults.steps.push('✅ Puppeteer successfully rendered SPA content');
                    console.log('✅ Puppeteer successfully rendered SPA content');

                    // Re-extract links with Puppeteer-rendered content
                    if (isKT) {
                        parseKhaleejLinks($, source).forEach(l => {
                            if (!links.includes(l)) links.push(l);
                        });
                    } else {
                        $(source.listSelector).each((_, element) => {
                            const $elem = $(element);
                            const linkHref = $elem.find(source.linkSelector).attr('href') || $elem.attr('href');
                            const fullLink = resolveHref(linkHref, source);
                            if (fullLink && !links.includes(fullLink)) {
                                links.push(fullLink);
                            }
                        });
                    }

                    testResults.steps.push(`✅ Re-extraction found ${links.length} article links with Puppeteer`);
                    console.log(`✅ Re-extraction found ${links.length} article links`);

                } catch (puppeteerError) {
                    testResults.errors.push(`❌ Puppeteer failed: ${puppeteerError.message}`);
                    testResults.steps.push('❌ Puppeteer rendering failed');
                    console.error('❌ Puppeteer failed:', puppeteerError.message);
                }
            }

            if (links.length === 0) {
                if (isSPA) {
                    testResults.errors.push('No article links found even with Puppeteer - check selectors');
                } else {
                    testResults.errors.push('No article links found. Check listSelector and linkSelector.');
                    testResults.steps.push('💡 Verify selectors exist on the target page');
                }
                testResults.steps.push('❌ No links found - check selectors or site type');
                return testResults;
            }
        }

        // Step 3: Test first 3 articles
        const testLinks = links.slice(0, 3);
        const publishDates = [];
        testResults.steps.push(`Testing first ${testLinks.length} articles...`);

        for (let i = 0; i < testLinks.length; i++) {
            const link = testLinks[i];
            console.log(`🧪 Testing article ${i + 1}: ${link}`);

            try {
                let pageHtml;
                // Check if this source needs Puppeteer (same logic as main scraper)
                const needsPuppeteer = source.name.toLowerCase().includes('gulfi news') ||
                    source.name.toLowerCase().includes('timeout') ||
                    source.name.toLowerCase().includes('bot-protection') ||
                    source.name.toLowerCase().includes('spa') ||
                    source.name.toLowerCase().includes('javascript') ||
                    source.name.toLowerCase().includes('alnassr') ||
                    source.name.toLowerCase().includes('al nassr') ||
                    source.name.toLowerCase().includes('doha') ||
                    source.name.toLowerCase().includes('ajman media') ||
                    source.name.toLowerCase().includes('dohanews');

                if (needsPuppeteer) {
                    const { browser, page } = await fetchWithPuppeteer(link, { returnPage: true });
                    try {
                        const consentSelector = 'button.fc-button.fc-cta-consent.fc-primary-button';
                        const consentButton = await page.$(consentSelector);
                        if (consentButton) {
                            console.log('🛂 Clicking consent button...');
                            await page.click(consentSelector);
                            await page.waitForTimeout(800);
                        }
                        pageHtml = await page.content();
                        await browser.close();
                    } catch (err) {
                        console.warn('⚠️ Error handling consent popup:', err.message);
                        await browser.close();
                        pageHtml = (await axios.get(link, {
                            timeout: 10000,
                            headers: {
                                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
                            }
                        })).data;
                    }
                } else {
                    try {
                        pageHtml = (await axios.get(link, {
                            timeout: 10000,
                            headers: {
                                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
                            }
                        })).data;
                    } catch (articleFetchError) {
                        if (articleFetchError.response && articleFetchError.response.status === 403) {
                            testResults.errors.push(`Article ${i + 1}: 403 Forbidden - Bot protection detected`);
                            console.log(`⚠️ Article ${i + 1}: Bot protection detected, skipping...`);
                            continue;
                        } else {
                            throw articleFetchError;
                        }
                    }
                }

                const $$ = cheerio.load(pageHtml);

                // Extract title
                const title = cleanText($$(source.titleSelector || '.ORiM7')
                    .filter((_, el) => isElementVisible($$, el))
                    .first()
                    .text());

                // Extract content. KT body lives in .article-center-wrap-nf .inner.innermixmatch;
                // Sharjah24 mixes <p> and <div class="text-contain"> bodies, so target its whole
                // container. Others use the configured selector.
                const contentSelector = isKT
                    ? '.article-center-wrap-nf .inner.innermixmatch p'
                    : (apiCfg && apiCfg.contentSelector)
                        ? apiCfg.contentSelector
                        : (source.contentSelector || '.story-element.story-element-text p');
                // Same multi-element vs container rule as production (scraper-job), so a
                // selector production reads as a container is tested as one.
                const { text: content, viaJsonLd } = extractContentWithFallback($$, contentSelector, isElementVisible);
                if (viaJsonLd && i === 0) testResults.steps.push('ℹ️ Selector content was a stub — using the page\'s JSON-LD articleBody, as production does');

                // Extract images. KT inline <img> are lazy SVG placeholders (data: URIs);
                // the real lead image is in .img-wrap, with og:image as fallback. Sites whose
                // listApi sets preferOgImage skip the DOM scan (detail pages have dozens of
                // logos/related thumbs) and use the canonical og:image directly.
                let images = [];
                const preferOgImage = !!(apiCfg && apiCfg.preferOgImage);
                const imageSelector = isKT ? '.article-center-wrap-nf .img-wrap img' : source.imageSelector;
                if (!preferOgImage && imageSelector) {
                    images = $$(imageSelector)
                        .map((_, img) => $$(img).attr('src') || $$(img).attr('data-src'))
                        .get()
                        .filter(Boolean);
                    images = normalizeImages(images, source.baseUrl || source.url);
                }
                // Production (scraper-job extractArticle) falls back for every source, not just
                // KT/API ones: JSON-LD article image, then og:image, skipping site logos.
                if (images.length === 0) {
                    const fb = fallbackImage($$, { preferOgImage });
                    if (fb) {
                        images = normalizeImages([fb.url], source.baseUrl || source.url);
                        if (i === 0 && fb.via === 'jsonld') testResults.steps.push('ℹ️ Image selector found only placeholders — using the page\'s JSON-LD image, as production does');
                    }
                }

                const publishedAt = extractPublishedAt($$);
                if (publishedAt) publishDates.push(publishedAt);

                const articleData = {
                    url: link,
                    publishedAt: publishedAt ? publishedAt.toISOString() : null,
                    title: title || 'No title extracted',
                    content: content || 'No content extracted',
                    images: images,
                    contentLength: content.length,
                    titleLength: title.length,
                    imageCount: images.length
                };

                testResults.articles.push(articleData);
                console.log(`📊 Article ${i + 1} - Title: "${title.slice(0, 50)}...", Content: ${content.length} chars, Images: ${images.length}`);

            } catch (articleError) {
                const errorMsg = `Error testing article ${i + 1}: ${articleError.message}`;
                testResults.errors.push(errorMsg);
                console.error(`❌ ${errorMsg}`);
            }
        }

        testResults.steps.push(`✅ Completed testing ${testResults.articles.length} articles`);
        await assessFreshness(source, links, publishDates, testResults);
        testResults.success = testResults.articles.length > 0 && testResults.articles.some(a => a.title !== 'No title extracted');

        console.log(`🏁 Test completed for ${source.name}`);
        console.log(`📊 Results: ${testResults.articles.length} articles tested, ${testResults.errors.length} errors`);

        return testResults;

    } catch (error) {
        console.error(`❌ Test failed for source ${sourceId}:`, error);
        return {
            source: { name: 'Unknown', url: 'Unknown' },
            steps: ['❌ Test failed during initialization'],
            articles: [],
            errors: [error.message],
            warnings: [],
            success: false
        };
    }
}

module.exports = testSingleSource;
// Shared with sourceDoctor (Studio "Diagnose & fix") so both read sites the same way.
module.exports.helpers = {
    cleanText, isElementVisible, normalizeImages, resolveHref, getListApiConfig, fetchApiListingLinks,
    extractPublishedAt, assessFreshness, PREVIEW_FIELDS,
    parseFeed, readRssItem, extractRssPageText, RSS_DEFAULT_CONTENT_SELECTOR, DAY_MS, FREQUENCY_HOURS, formatAge,
};
