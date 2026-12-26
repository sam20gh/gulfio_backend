const mongoose = require('mongoose');

const ArticleSchema = new mongoose.Schema({
    title: { type: String, required: true },
    content: String,
    contentFormat: {
        type: String,
        enum: ['text', 'markdown'],
        default: 'text' // Default to 'text' for backward compatibility with existing 24k+ articles
    },
    url: { type: String, unique: true, sparse: true }, // Add unique constraint for URLs
    sourceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Source' },
    category: String,
    publishedAt: Date,
    image: {
        type: [String],
        default: []
    },
    blurhash: { type: String, default: null },
    viewCount: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    dislikes: { type: Number, default: 0 },
    // Denormalized count of top-level comments. Maintained via $inc in the comment
    // create/delete routes so the feed can render it without an N+1 countDocuments.
    commentCount: { type: Number, default: 0 },
    likedBy: [{ type: String }],      // Supabase user ID or email
    dislikedBy: [{ type: String }],
    language: { type: String, default: 'english' },
    // Stored as a BSON Binary float32 vector (subtype 9), not an array of doubles —
    // ~6.1 KB instead of ~20 KB per article. Mixed so Mongoose passes the Binary
    // through uncast; legacy array documents still read fine.
    // Always go through utils/vector.js (toVector/fromVector/vectorLength) — never
    // touch `.length` or Array.isArray on this field directly.
    embedding: {
        type: mongoose.Schema.Types.Mixed,
        default: undefined,
    },
    embedding_pca: {
        type: [Number],
        default: [],
    },
    relatedIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Article' }],

    // Home-screen carousel (GET /articles/feature). Articles are featured by setting
    // category 'feature'; featuredAt orders the carousel so a newly featured story takes
    // slot 1 even if it was published days ago, and featurePreviousCategory lets the
    // studio put a story back where it came from when it leaves the carousel.
    featuredAt: { type: Date, default: undefined },
    featurePreviousCategory: { type: String, default: undefined },

    // Phase 3.3: Breaking News Support
    isBreakingNews: { type: Boolean, default: false },
    breakingNewsExpiry: { type: Date }, // Auto-expire breaking status after set duration
    breakingNewsPriority: { type: Number, default: 0 }, // Higher = more urgent (0-10)

    // TTS Track 2: neural audio, generated on-demand and cached in R2.
    // Absent until the first playback request for an eligible (new) article.
    audio: {
        url: { type: String },              // public R2 URL of the MP3
        duration: { type: Number },         // seconds (estimated from char count)
        voice: { type: String },            // Azure voice name used (for cache invalidation on upgrade)
        charCount: { type: Number },        // billed characters, for cost accounting
        generatedAt: { type: Date },
    },
});

// Add compound index for title + sourceId to prevent duplicate titles from same source
ArticleSchema.index({ title: 1, sourceId: 1 }, { unique: true });

// Add index for publishedAt for sorting recent articles.
ArticleSchema.index({ publishedAt: -1 });

// Category filtering is always language-scoped in queries, so the bare { category: 1 }
// index was dead (0 ops). Use the compound { language: 1, category: 1, publishedAt: -1 }
// (defined via the perf-index script) instead. Removed so autoIndex won't recreate it.

// Stories by source, newest first. Serves "latest stories from one source"
// (article page: more from this source) by reading exactly the stories it
// returns, and every plain sourceId lookup or count through its prefix — which
// is why the old single-field { sourceId: 1 } index is gone (dropped in prod,
// and removed here so autoIndex won't recreate it).
// Built in prod by scripts/createSourceDateIndex.js.
ArticleSchema.index({ sourceId: 1, publishedAt: -1 });

// Add index for breaking news queries (Phase 3.3)
ArticleSchema.index({ isBreakingNews: 1, publishedAt: -1 });

module.exports = mongoose.model('Article', ArticleSchema);
