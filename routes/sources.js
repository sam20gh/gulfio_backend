const express = require('express');
const router = express.Router();
const Source = require('../models/Source');
const Reel = require('../models/Reel');
const Article = require('../models/Article');
const { invalidateSourceCache } = require('../utils/sourceCache');

const { requireStudio, requireAdmin, assertSource } = require('../middleware/studioAuth');
const optionalAuth = require('../middleware/optionalAuth');

// Commercial terms are for the studio (/api/studio/sources), not the public app list.
const PRIVATE_SOURCE_FIELDS = '-revSharePercent -payoutCurrency -quality_score -quality_score_updated_at';

const { scrapeReelsForSource } = require('../scraper/instagramReels');
const { scrapeYouTubeForSource } = require('../scraper/youtubeScraper');
// Avoid redeclaring 'auth' if already declared elsewhere
let auth;
try {
    auth = require('../middleware/auth');
} catch (err) {
    console.warn('Auth middleware not found. Skipping auth.');
    auth = (_, __, next) => next();
}

// Public, logo-only list for the www.gulfio.app home page marquee. Unauthenticated by
// design, so it exposes nothing beyond what the app already shows readers: name, logo
// and publisher group of active sources. (The page used to call GET / with the admin key.)
let publicSourcesCache = { at: 0, data: null };
router.get('/public', async (req, res) => {
    try {
        if (!publicSourcesCache.data || Date.now() - publicSourcesCache.at > 10 * 60 * 1000) {
            const sources = await Source.find({ status: { $nin: ['suspended', 'blocked'] } })
                .select('name icon groupName -_id')
                .sort({ followers: -1 })
                .lean();
            publicSourcesCache = { at: Date.now(), data: sources };
        }
        res.set('Cache-Control', 'public, max-age=600');
        res.json(publicSourcesCache.data);
    } catch (err) {
        res.status(500).json({ message: 'Could not load sources' });
    }
});

// Public read: the app lists sources for signed-out readers too (it used to need the admin key).
//
// The app calls this on every launch, so the answer is cached in memory. It used to run a
// Source.find plus a count aggregation across every article on each request.
//  - default:      full documents + articleCount (what older app builds expect)
//  - ?fields=app:  only what the app reads off a source — no scraper selectors, no bio text,
//                  and no article-count aggregation (the app takes counts from other endpoints)
const APP_SOURCE_FIELDS = '_id name groupName icon category language followers';
const APP_SOURCES_TTL_MS = 10 * 60 * 1000;
let appSourcesCache = { full: { at: 0, data: null }, slim: { at: 0, data: null } };
const invalidateAppSourcesCache = () => {
    appSourcesCache = { full: { at: 0, data: null }, slim: { at: 0, data: null } };
};

async function loadSlimSources() {
    return Source.find({ status: { $ne: 'blocked' } }).select(APP_SOURCE_FIELDS).lean();
}

async function loadFullSources() {
    const sources = await Source.find({ status: { $ne: 'blocked' } }).select(PRIVATE_SOURCE_FIELDS);

    // Get article counts for each source
    const sourceIds = sources.map(s => s._id);
    const articleCounts = await Article.aggregate([
        { $match: { sourceId: { $in: sourceIds } } },
        { $group: { _id: '$sourceId', count: { $sum: 1 } } }
    ]);

    // Create a map for quick lookup
    const countMap = {};
    articleCounts.forEach(item => {
        countMap[item._id.toString()] = item.count;
    });

    // Add article count to each source
    return sources.map(source => {
        const sourceObj = source.toObject();
        sourceObj.articleCount = countMap[source._id.toString()] || 0;
        return sourceObj;
    });
}

router.get('/', optionalAuth, async (req, res) => {
    try {
        const variant = req.query.fields === 'app' ? 'slim' : 'full';
        const cached = appSourcesCache[variant];
        if (!cached.data || Date.now() - cached.at > APP_SOURCES_TTL_MS) {
            const data = variant === 'slim' ? await loadSlimSources() : await loadFullSources();
            appSourcesCache[variant] = { at: Date.now(), data };
        }
        res.set('Cache-Control', 'public, max-age=300');
        res.json(appSourcesCache[variant].data);
    } catch (err) {
        console.error('Error fetching sources:', err);
        res.status(500).json({ message: err.message });
    }
});

// Writes are admin-only here; publishers manage their own sources via /api/studio/sources.
router.post('/', requireAdmin, async (req, res) => {
    try {
        const newSource = new Source(req.body);
        await newSource.save();
        await invalidateSourceCache(); // Clear cache when source added
        invalidateAppSourcesCache();
        res.status(201).json(newSource);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
});
router.put('/:id', requireAdmin, async (req, res) => {
    try {
        const updated = await Source.findByIdAndUpdate(req.params.id, req.body, { new: true });
        if (!updated) return res.status(404).json({ message: 'Source not found' });
        await invalidateSourceCache(); // Clear cache when source updated
        invalidateAppSourcesCache();
        res.json(updated);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
});
router.delete('/:id', requireAdmin, async (req, res) => {
    try {
        const deleted = await Source.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ message: 'Source not found' });
        await invalidateSourceCache(); // Clear cache when source deleted
        invalidateAppSourcesCache();
        res.json({ message: 'Source deleted' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/:id/instagram/reels', requireStudio(), async (req, res) => {
    try {
        if (!assertSource(req, res, req.params.id)) return;
        const source = await Source.findById(req.params.id);
        if (!source || !source.instagramUsername) {
            return res.status(404).json({ error: 'No Instagram account configured' });
        }
        const reels = await scrapeReelsForSource(
            source._id,
            source.instagramUsername
        );
        res.json(reels);
    } catch (err) {
        console.error(err);
        res.status(502).json({ error: err.message });
    }
});
router.post('/:id/youtube', requireStudio(), async (req, res) => {
    if (!assertSource(req, res, req.params.id)) return;
    const { youtubeChannelId } = req.body;
    if (!youtubeChannelId) {
        return res.status(400).json({ error: 'YouTube Channel ID is required' });
    }
    try {
        const source = await Source.findByIdAndUpdate(
            req.params.id,
            { youtubeChannelId },
            { new: true }
        );
        if (!source) return res.status(404).json({ error: 'Source not found' });
        res.json(source);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/sources/:id/youtube/videos
router.get('/:id/youtube/videos', requireStudio(), async (req, res) => {
    try {
        if (!assertSource(req, res, req.params.id)) return;
        const source = await Source.findById(req.params.id);
        if (!source || !source.youtubeChannelId) {
            return res.status(404).json({ error: 'YouTube Channel not configured' });
        }
        const videos = await scrapeYouTubeForSource(source._id, source.youtubeChannelId);
        res.json(videos);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Search sources endpoint
// Public read: signed-out readers use this. optionalAuth still attaches the user when a token is sent.
router.get('/search', optionalAuth, async (req, res) => {
    try {
        const query = req.query.query?.trim();
        // Only filter by language when explicitly requested. Defaulting to
        // 'english' silently hid every non-English source (e.g. Varzesh3,
        // language: 'farsi') from search.
        const language = req.query.language?.trim();

        if (!query) return res.status(400).json({ message: 'Missing search query' });

        // Escape regex metacharacters so queries like "c++" don't throw
        const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escaped, 'i'); // case-insensitive

        const conditions = [
            {
                $or: [
                    { name: { $regex: regex } },
                    { category: { $regex: regex } },
                    { groupName: { $regex: regex } }
                ]
            },
            { status: { $ne: 'blocked' } } // Exclude blocked sources
        ];
        if (language) conditions.push({ language });

        const results = await Source.find({ $and: conditions })
            .select(PRIVATE_SOURCE_FIELDS)
            .sort({ followers: -1 }) // Sort by popularity
            .limit(20); // Limit results

        res.json(results);
    } catch (error) {
        console.error('Error in sources search:', error);
        res.status(500).json({ message: 'Error searching sources', error: error.message });
    }
});

module.exports = router;
