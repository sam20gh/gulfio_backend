/**
 * Give existing reels the vectors the videos feed matches on.
 *
 *   node scripts/backfillReelVectors.js                    # dry run: counts and a basis check, writes nothing
 *   node scripts/backfillReelVectors.js --apply            # project stored 1536-D vectors to 128-D (no API calls)
 *   node scripts/backfillReelVectors.js --apply --embed    # also embed captions of reels that have no vector at all
 *        [--days 30]                                       #   …added in the last N days (default 30)
 *
 * Why: the video scrapers saved `embedding` (YouTube) or nothing (Instagram) but
 * never `embedding_pca`, the 128-D vector the feed compares with a viewer's taste
 * vector. Nothing added after 3 Aug 2026 could be matched to anyone. The scrapers
 * now write both (scraper-job/utils/reelVectors.js); this fills in the past.
 *
 * Safe to re-run: it only touches reels that are still missing a vector, and it
 * refuses to run if there is no persisted PCA basis (projecting through a freshly
 * trained one would put reels in a different space from every viewer).
 *
 * --embed calls the embedding API once per 50 captions (text-embedding-3-small;
 * a few cents for the whole catalogue).
 */
require('dotenv').config();
const mongoose = require('mongoose');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const EMBED = args.includes('--embed');
const daysArg = args.indexOf('--days');
const DAYS = daysArg >= 0 ? Math.max(1, Number(args[daysArg + 1]) || 30) : 30;

const FULL_DIMS = 1536;
const SHORT_DIMS = 128;
const WRITE_BATCH = 100;
const EMBED_BATCH = 50;
const PLACEHOLDER_CAPTION = /^Video content from .+ - \d/;

const isVector = (v, dims) => Array.isArray(v) && v.length === dims && v.every((x) => typeof x === 'number' && Number.isFinite(x));
const cosine = (a, b) => {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return dot / Math.sqrt(na * nb);
};

(async () => {
    await mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 30000,
        socketTimeoutMS: 120000,
        autoIndex: false,
        autoCreate: false,
    });
    const db = mongoose.connection.db;
    const reels = db.collection('reels');

    // --- the basis must already exist, and load -------------------------------------------
    // convertToPCAEmbedding trains (and saves) a new basis when it cannot load one. That
    // must never happen from here, so check first and stop if anything is off.
    const BASIS_NAME = 'article_embedding_pca_v1';
    const basis = await db.collection('pcamodels').findOne({ name: BASIS_NAME });
    if (!basis?.model) {
        console.error(`❌ No persisted PCA basis "${BASIS_NAME}" — not projecting anything. (Run the PCA retrain first.)`);
        process.exit(1);
    }
    try {
        const { PCA } = require('ml-pca');
        PCA.load(basis.model);
    } catch (err) {
        console.error(`❌ The persisted PCA basis does not load (${err.message}) — not projecting anything.`);
        process.exit(1);
    }
    console.log(`• PCA basis "${basis.name}": ${basis.components} components, trained ${basis.trainedAt?.toISOString?.() || '?'} on ${basis.sampleCount || '?'} samples`);

    const { convertToPCAEmbedding, initializePCAModel } = require('../utils/pcaEmbedding');
    await initializePCAModel(); // logs "PCA loaded from Mongo" — anything else means stop and look
    // The converter logs four lines per vector; keep this script's output readable.
    const project = async (vector) => {
        const log = console.log;
        console.log = () => {};
        try {
            return await convertToPCAEmbedding(vector);
        } finally {
            console.log = log;
        }
    };

    // --- control: do stored short vectors agree with this basis? ------------------------
    const controls = await reels
        .find({ 'embedding_pca.127': { $exists: true }, 'embedding.1535': { $exists: true } }, { projection: { embedding: 1, embedding_pca: 1 } })
        .sort({ scrapedAt: -1 })
        .limit(5)
        .toArray();
    if (controls.length) {
        const sims = [];
        for (const c of controls) sims.push(cosine(await project(c.embedding), c.embedding_pca));
        const worst = Math.min(...sims);
        console.log(`• basis check on ${controls.length} reels that already have both vectors: similarity ${sims.map((x) => x.toFixed(4)).join(', ')}`);
        if (worst < 0.999) console.log('  ⚠️ stored short vectors do not match the current basis — those reels need re-projecting too (scripts/retrainAndReprojectPCA.js --skip-retrain)');
    } else {
        console.log('• basis check skipped: no reel has both vectors');
    }

    // --- 1. project stored full vectors --------------------------------------------------
    const needsShort = {
        'embedding.1535': { $exists: true },
        'embedding_pca.127': { $exists: false },
    };
    const toProject = await reels.countDocuments(needsShort);
    const recentSince = new Date(Date.now() - 14 * 864e5);
    const toProjectRecent = await reels.countDocuments({ ...needsShort, scrapedAt: { $gte: recentSince } });
    console.log(`• ${toProject} reels have a full vector but no 128-D one (${toProjectRecent} of them from the last 14 days)`);

    if (APPLY && toProject > 0) {
        let done = 0, skipped = 0;
        const started = Date.now();
        for (;;) {
            // Skip past ones that could not be projected so the loop always ends.
            const batch = await reels.find(needsShort, { projection: { embedding: 1 } }).sort({ _id: -1 }).skip(skipped).limit(WRITE_BATCH).toArray();
            if (!batch.length) break;
            const ops = [];
            for (const reel of batch) {
                const short = isVector(reel.embedding, FULL_DIMS) ? await project(reel.embedding) : null;
                if (isVector(short, SHORT_DIMS)) ops.push({ updateOne: { filter: { _id: reel._id }, update: { $set: { embedding_pca: short } } } });
                else skipped++;
            }
            if (ops.length) await reels.bulkWrite(ops, { ordered: false });
            done += ops.length;
            console.log(`  projected ${done}/${toProject}${skipped ? ` (${skipped} unusable)` : ''}`);
        }
        console.log(`✅ projected ${done} reels in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    }

    // --- 2. reels with no vector at all ---------------------------------------------------
    const since = new Date(Date.now() - DAYS * 864e5);
    const needsFull = {
        scrapedAt: { $gte: since },
        'embedding.1535': { $exists: false },
        caption: { $type: 'string', $not: PLACEHOLDER_CAPTION },
    };
    const candidates = await reels.find(needsFull, { projection: { caption: 1 } }).sort({ _id: -1 }).toArray();
    const usable = candidates.filter((r) => r.caption.replace(/\s+/g, ' ').trim().length >= 10);
    const chars = usable.reduce((n, r) => n + Math.min(2000, r.caption.length), 0);
    const placeholders = await reels.countDocuments({ scrapedAt: { $gte: since }, 'embedding.1535': { $exists: false }, caption: PLACEHOLDER_CAPTION });
    console.log(`• ${usable.length} reels from the last ${DAYS} days have no vector at all and a caption to embed (~${Math.round(chars / 4)} tokens, about $${((chars / 4 / 1e6) * 0.02).toFixed(4)})`);
    console.log(`• ${placeholders} more have only a placeholder caption ("Video content from …") and are left without vectors`);

    if (APPLY && EMBED && usable.length > 0) {
        const { getDeepSeekEmbedding } = require('../utils/deepseek');
        let done = 0, failed = 0;
        const started = Date.now();
        for (let i = 0; i < usable.length; i += EMBED_BATCH) {
            const batch = usable.slice(i, i + EMBED_BATCH);
            const texts = batch.map((r) => r.caption.replace(/\s+/g, ' ').trim().slice(0, 2000));
            let vectors;
            try {
                const out = await getDeepSeekEmbedding(texts);
                vectors = texts.length === 1 ? [out] : out;
            } catch (err) {
                failed += batch.length;
                console.error(`  ❌ embedding call failed (${err.response?.status || err.message}) — stopping; re-run to continue`);
                break;
            }
            const ops = [];
            for (let k = 0; k < batch.length; k++) {
                const full = vectors[k];
                if (!isVector(full, FULL_DIMS)) { failed++; continue; }
                const short = await project(full);
                const set = { embedding: full };
                if (isVector(short, SHORT_DIMS)) set.embedding_pca = short;
                ops.push({ updateOne: { filter: { _id: batch[k]._id, 'embedding.1535': { $exists: false } }, update: { $set: set } } });
            }
            if (ops.length) await reels.bulkWrite(ops, { ordered: false });
            done += ops.length;
            console.log(`  embedded ${done}/${usable.length}`);
        }
        console.log(`✅ embedded and projected ${done} reels in ${((Date.now() - started) / 1000).toFixed(1)}s${failed ? `, ${failed} not done` : ''}`);
    }

    // --- summary --------------------------------------------------------------------------
    const recentTotal = await reels.countDocuments({ scrapedAt: { $gte: recentSince }, videoUrl: { $exists: true, $ne: null } });
    const recentWith = await reels.countDocuments({ scrapedAt: { $gte: recentSince }, videoUrl: { $exists: true, $ne: null }, 'embedding_pca.127': { $exists: true } });
    console.log(`• last 14 days: ${recentWith} of ${recentTotal} playable reels can be matched to a viewer`);
    if (!APPLY) console.log('Dry run — nothing was written. Add --apply to project, and --embed to also embed captions.');

    await mongoose.disconnect();
    process.exit(0);
})().catch((err) => {
    console.error('❌', err.message);
    process.exit(1);
});
