/**
 * articles.sourceId_1_publishedAt_-1 — "latest stories from one source".
 *
 *   node scripts/createSourceDateIndex.js            # dry run: prints what it would build
 *   node scripts/createSourceDateIndex.js --apply
 *
 * Without it, `find({ sourceId }).sort({ publishedAt: -1 }).limit(n)` either
 * walks the publishedAt index backwards until it has met n stories from that
 * source (hundreds to thousands of full documents for a source that posts
 * rarely), or fetches every story of the source and sorts them. Measured
 * 2026-12-26: 10–3,471 documents read, up to ~2 s cold, for the article page's
 * "more from this source" list (routes/articles.js, loadSourceArticles).
 * With it, the query reads exactly n index entries.
 *
 * The index is also declared in models/Article.js, so a server boot with
 * autoIndex would build it anyway; this script exists to build it at a chosen
 * time instead of in the middle of a deploy. Small (two fixed-size fields per
 * article). Built with the default (hybrid) build, which does not lock the
 * collection, but it does read every article once — run off-peak.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const COLLECTION = 'articles';
const KEY = { sourceId: 1, publishedAt: -1 };
const NAME = 'sourceId_1_publishedAt_-1';

(async () => {
    // The build outlasts the default socket timeout; wait as long as it takes.
    await mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 30000,
        socketTimeoutMS: 0,
        autoIndex: false,
        autoCreate: false,
    });
    const collection = mongoose.connection.db.collection(COLLECTION);

    const existing = await collection.indexes();
    if (existing.some((i) => i.name === NAME)) {
        console.log(`✓ ${COLLECTION}.${NAME} already exists`);
    } else if (!APPLY) {
        const count = await collection.estimatedDocumentCount();
        console.log(`• would create ${COLLECTION}.${NAME} ${JSON.stringify(KEY)} over ~${count} articles (run with --apply)`);
    } else {
        const started = Date.now();
        await collection.createIndex(KEY, { name: NAME });
        console.log(`✅ created ${COLLECTION}.${NAME} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    }

    await mongoose.disconnect();
    process.exit(0);
})().catch((err) => {
    if (err.name === 'MongoNetworkTimeoutError') {
        // The build keeps running on Atlas after the client drops — re-run this script
        // in a few minutes; it reports "already exists" once the build has finished.
        console.error('Connection dropped; the build likely continues server-side. Re-run in a few minutes to confirm.');
    }
    console.error('❌', err.message);
    process.exit(1);
});
