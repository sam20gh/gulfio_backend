// Working production server with proper route loading
console.log('🚀 Starting MENA News API Server...');

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { responseCompression } = require('./middleware/responseCompression');
const { prepareBeforeListening } = require('./utils/startupPrep');

const app = express();

// Stamp arrival time so handlers can log how long auth + user lookup took
// before they started (utils/stepTimer.js). Must stay the first middleware.
app.use((req, res, next) => {
    req.receivedAt = Date.now();
    next();
});

// Middleware
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
}));

// Compress responses (gzip/brotli). Must be registered before any route.
app.use(responseCompression());

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));

// Health check endpoint
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        port: process.env.PORT || 8080,
        mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
    });
});

// Root endpoint
app.get('/', (req, res) => {
    res.json({
        message: 'MENA News API',
        version: '1.0.0',
        status: 'running',
        features: ['Phase 3 Performance Optimizations', 'Phase 3.3 Breaking News Alerts'],
        mongodb_status: mongoose.connection.readyState === 1 ? 'connected' : 'connecting',
        documentation: '/docs',
        endpoints: {
            // Core API
            health: '/health',
            database_test: '/db-test',
            api_docs: '/docs',
            openapi_spec: '/docs/openapi.json',

            // Articles
            articles: '/api/articles',
            articles_personalized: '/api/articles/personalized',
            articles_fast: '/api/articles/personalized-fast',
            articles_light: '/api/articles/personalized-light',
            articles_by_category: '/api/articles/category/{category}',
            articles_breaking: '/api/articles/breaking',
            articles_mark_breaking: '/api/articles/{id}/mark-breaking',
            articles_unmark_breaking: '/api/articles/{id}/unmark-breaking',

            // Sources & Content
            sources: '/api/sources',
            source_groups: '/api/source',
            videos: '/api/videos',
            youtube: '/api/youtube',
            lotto: '/api/lotto',

            // User Management
            users: '/api/users',
            user_actions: '/api/user',
            engagement: '/api/engagement',
            recommendations: '/api/recommendations',
            recommend: '/api/recommend',

            // Notifications (Phase 3.3)
            notifications: '/api/notifications',
            notifications_unread: '/api/notifications/unread-count',
            notifications_mark_read: '/api/notifications/{id}/mark-read',
            notifications_mark_all_read: '/api/notifications/mark-all-read',
            notifications_delete: '/api/notifications/{id}',
            notifications_clear_all: '/api/notifications/clear-all',

            // Content Management
            comments: '/api/comments',
            thumbnails: '/api/thumbnails',
            ads: '/api/ads',

            // Admin & Tools
            admin: '/api/admin',
            scrape: '/api/scrape',
            debug: '/api/debug',
            puppeteer_debug: '/api/puppeteer',

            // Background Jobs (PHASE 2)
            jobs_status: '/api/jobs/status',
            jobs_update_embeddings: '/api/jobs/update-user-embeddings',

            // Football (Teams & Competitions)
            football_teams: '/api/football/teams',
            football_competitions: '/api/football/competitions',
            football_user_follows: '/api/football/user/follows',
            football_sync: '/api/football/sync/all',

            // Gamification
            gamification_profile: '/api/gamification/profile',
            gamification_badges: '/api/gamification/badges',
            gamification_leaderboard: '/api/gamification/leaderboard'
        },
        timestamp: new Date().toISOString()
    });
});

// Database connectivity test endpoint
app.get('/db-test', async (req, res) => {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({
                status: 'db-not-ready',
                readyState: mongoose.connection.readyState,
                message: 'MongoDB connection not established yet',
                timestamp: new Date().toISOString()
            });
        }

        const Article = require('./models/Article');
        const count = await Article.countDocuments().maxTimeMS(5000);
        res.status(200).json({
            status: 'db-connected',
            articleCount: count,
            readyState: mongoose.connection.readyState,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        console.error('DB Test Error:', error);
        res.status(500).json({
            status: 'db-error',
            error: error.message,
            readyState: mongoose.connection.readyState,
            timestamp: new Date().toISOString()
        });
    }
});

// Open the port only once the app can serve: Mongo connected (or given up
// on) and every route mounted.
//
// This used to listen first and initialize afterwards. Cloud Run treats an
// open port as "started": it begins routing traffic, and it throttles the
// instance's CPU whenever no request is in flight. So the Mongo connection
// and route loading crawled along on a throttled CPU (30s to 2+ minutes on
// real deploys) while every /api request in the meantime got Express's 404,
// on each deploy and each scale-up. Initializing first keeps the instance in
// its startup phase (full CPU, startup boost, no traffic) until it is ready;
// the service's TCP startup probe allows 240s for that.
const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '0.0.0.0';

let server = null;

async function start() {
    // Never rejects: on a Mongo failure it still loads routes (degraded).
    await initializeApp();

    // Still in the startup phase (full CPU): finish the Redis connection and
    // the feed warm-ups now, or they freeze until the first request arrives
    // and that request waits for them. Capped, never rejects.
    await prepareBeforeListening({
        redisReady: (ms) => require('./utils/redis').whenReady(ms),
        warm: () => {
            const articles = require('./routes/articles');
            return typeof articles.warmFeedCaches === 'function' ? articles.warmFeedCaches() : null;
        },
    });

    server = app.listen(PORT, HOST, () => {
        console.log(`✅ Server running on ${HOST}:${PORT}`);
    });
}

start().catch((error) => {
    console.error('❌ Server failed to start:', error);
    process.exit(1);
});

async function initializeApp() {
    try {
        console.log('🔗 Connecting to MongoDB...');

        await mongoose.connect(process.env.MONGO_URI, {
            serverSelectionTimeoutMS: 30000, // Increased to 30 seconds for Cloud Run
            connectTimeoutMS: 30000,
            bufferCommands: true, // Enable command buffering to queue requests while connecting
            maxPoolSize: 10,
            minPoolSize: 2,
            retryWrites: true,
            retryReads: true,
            // Auto-build schema-defined indexes on boot so new indexes (e.g.
            // following_users) are guaranteed present in production without a
            // manual script run. autoIndex uses createIndexes semantics: it only
            // CREATES missing indexes, never drops — and since the schemas now
            // define only the indexes we actually want, it cannot resurrect the
            // dead indexes that were dropped (see DATABASE_OPTIMIZATION_REPORT.md).
            // Tradeoff: every Cloud Run cold start re-runs the index-existence
            // check across all models (cheap no-op once indexes exist, but not
            // free). If cold-start cost becomes an issue, set this back to false
            // and manage indexes via `npm run add-indexes`.
            autoIndex: true,
        });

        console.log('✅ MongoDB connected');

        // Load routes after DB connection
        loadRoutes();

        // Initialize optimizations
        setTimeout(initializeOptimizations, 5000);

    } catch (error) {
        console.error('❌ MongoDB connection failed:', error.message);
        console.log('🔄 Loading routes anyway with degraded functionality...');
        loadRoutes();
    }
}

function loadRoutes() {
    try {
        console.log('📡 Loading API routes...');

        // Add middleware to log MongoDB connection status (removed blocking check)
        app.use('/api', (req, res, next) => {
            if (mongoose.connection.readyState !== 1 && process.env.NODE_ENV !== 'production') {
                console.log(`⚠️ API route ${req.path} accessed with MongoDB readyState: ${mongoose.connection.readyState}`);
            }
            next();
        });

        // Load articles routes
        const articles = require('./routes/articles');
        app.use('/api/articles', articles);
        console.log('✅ Articles routes loaded');

        // Load other essential routes
        const sources = require('./routes/sources');
        app.use('/api/sources', sources);
        console.log('✅ Sources routes loaded');

        const userRoutes = require('./routes/user');
        app.use('/api/users', userRoutes);
        console.log('✅ User routes loaded');

        // Load auth routes for web frontend
        const authRoutes = require('./routes/auth');
        app.use('/api/auth', authRoutes);
        console.log('✅ Auth routes loaded');

        // Load notifications routes (Phase 3.3)
        const notificationRoutes = require('./routes/notifications');
        app.use('/api/notifications', notificationRoutes);
        console.log('✅ Notification routes loaded');

        // Load all remaining routes
        const scrapeRoute = require('./routes/scrape');
        const userActions = require('./routes/userActions');
        const recommendations = require('./routes/recommendations');
        const sourceGroupRoutes = require('./routes/sourceGroup');
        const engagementRouter = require('./routes/engagement');
        const adminRoutes = require('./routes/admin');
        const commentsRouter = require('./routes/comments');
        const videoRoutes = require('./routes/videos');
        const youtubeRoutes = require('./routes/youtube');
        const lottoRoutes = require('./routes/lotto');
        const recommendationRoutes = require('./routes/recommend');
        const thumbnailRoutes = require('./routes/thumbnails');
        const debugRoutes = require('./routes/debug');
        const puppeteerDebugRoutes = require('./routes/puppeteer-debug');
        const docsRouter = require('./routes/docs');
        const adsRoutes = require('./routes/ads');
        console.log('🤖 Loading AI Agent routes...');
        const aiAgentRoutes = require('./routes/aiAgent'); // AI Agent routes
        console.log('✅ AI Agent routes loaded successfully');

        console.log('🧠 Loading AI Article routes...');
        const aiArticleRoutes = require('./routes/aiArticle'); // AI brief + fact-check per article
        console.log('✅ AI Article routes loaded successfully');

        console.log('⚽ Loading Football routes...');
        const footballRoutes = require('./routes/football'); // Football follows routes
        console.log('✅ Football routes loaded successfully');

        console.log('🎮 Loading Gamification routes...');
        const gamificationRoutes = require('./routes/gamification'); // Gamification routes
        console.log('✅ Gamification routes loaded successfully');

        console.log('🔧 Loading Jobs routes...');
        const jobsRouter = require('./routes/jobs'); // PHASE 2: Background jobs
        console.log('✅ Jobs routes loaded successfully');

        console.log('🗳️ Loading Polls routes...');
        const pollsRoutes = require('./routes/polls'); // Article opinion polls
        console.log('✅ Polls routes loaded successfully');

        console.log('🧠 Loading Quiz routes...');
        const quizRoutes = require('./routes/quiz'); // Daily news quiz
        console.log('✅ Quiz routes loaded successfully');

        console.log('💬 Loading Messages routes...');
        const messagesRoutes = require('./routes/messages'); // Direct messages (1:1)
        console.log('✅ Messages routes loaded successfully');

        app.use('/api/scrape', scrapeRoute);
        app.use('/api/user', userActions);
        app.use('/api/recommendations', recommendations);
        app.use('/api/source', sourceGroupRoutes);
        app.use('/api/engagement', engagementRouter);
        app.use('/api/admin', adminRoutes);
        app.use('/api/comments', commentsRouter);
        app.use('/api/videos', videoRoutes);
        app.use('/api/youtube', youtubeRoutes);
        app.use('/api/lotto', lottoRoutes);
        app.use('/api/metals', require('./routes/metals'));
        app.use('/api/fx', require('./routes/fx'));
        app.use('/api/analytics', require('./routes/analytics'));
        app.use('/api/thumbnails', thumbnailRoutes);
        app.use('/api/debug', debugRoutes);
        app.use('/api/puppeteer', puppeteerDebugRoutes);
        app.use('/docs', docsRouter);
        app.use('/api', recommendationRoutes);
        app.use('/api/ads', adsRoutes);
        console.log('🤖 Mounting AI Agent routes at /api/ai...');
        app.use('/api/ai', aiAgentRoutes); // AI Agent routes
        console.log('✅ AI Agent routes mounted successfully');
        console.log('🧠 Mounting AI Article routes at /api/ai/article...');
        app.use('/api/ai/article', aiArticleRoutes); // AI brief + fact-check per article
        console.log('✅ AI Article routes mounted successfully');
        console.log('⚽ Mounting Football routes at /api/football...');
        app.use('/api/football', footballRoutes); // Football follows routes
        console.log('✅ Football routes mounted successfully');
        console.log('🎮 Mounting Gamification routes at /api/gamification...');
        app.use('/api/gamification', gamificationRoutes); // Gamification routes
        console.log('✅ Gamification routes mounted successfully');
        console.log('🔧 Mounting Jobs routes at /api/jobs...');
        app.use('/api/jobs', jobsRouter); // PHASE 2: Background jobs
        console.log('✅ Jobs routes mounted successfully');

        console.log('🗳️ Mounting Polls routes at /api/polls...');
        app.use('/api/polls', pollsRoutes); // Article opinion polls
        console.log('✅ Polls routes mounted successfully');

        console.log('🧠 Mounting Quiz routes at /api/quiz...');
        app.use('/api/quiz', quizRoutes); // Daily news quiz
        console.log('✅ Quiz routes mounted successfully');

        console.log('💬 Mounting Messages routes at /api/messages...');
        app.use('/api/messages', messagesRoutes); // Direct messages (1:1)
        console.log('✅ Messages routes mounted successfully');

        // Studio (admin + publisher panel). Own try so a failure here can't take the app's routes down.
        try {
            app.use('/api/studio', require('./routes/studio'));
            console.log('✅ Studio routes mounted at /api/studio');
        } catch (studioErr) {
            console.error('❌ Failed to load studio routes:', studioErr.message);
        }

        // Publisher Portal (applicants — any signed-in account, not just studio roles).
        try {
            app.use('/api/publisher-portal', require('./routes/publisherPortal'));
            console.log('✅ Publisher portal routes mounted at /api/publisher-portal');
        } catch (portalErr) {
            console.error('❌ Failed to load publisher portal routes:', portalErr.message);
        }

        console.log('🎉 All API routes loaded successfully!');

    } catch (error) {
        console.error('❌ Failed to load routes:', error.message);
        console.error('❌ Stack:', error.stack);
    }
}

async function initializeOptimizations() {
    try {
        console.log('🚀 Initializing optimizations...');

        // Initialize recommendation system
        setTimeout(async () => {
            try {
                const { recommendationIndex } = require('./recommendation/fastIndex');
                await recommendationIndex.buildIndex();
                console.log('✅ Recommendation system ready');
            } catch (error) {
                console.error('⚠️ Recommendation system failed:', error.message);
            }
        }, 5000);

        // Initialize safe cache warmer
        setTimeout(() => {
            try {
                const safeCacheWarmer = require('./services/cacheWarmerSafe');
                safeCacheWarmer.start();
                console.log('🔥 Safe cache warmer started');
            } catch (error) {
                console.error('⚠️ Cache warmer failed:', error.message);
            }
        }, 10000);

        // Start breaking news expiry job (Phase 3.3)
        setTimeout(() => {
            try {
                const { startBreakingNewsExpiryJob } = require('./jobs/expireBreakingNews');
                startBreakingNewsExpiryJob();
                console.log('⏰ Breaking news expiry job started');
            } catch (error) {
                console.error('⚠️ Breaking news expiry job failed:', error.message);
            }

            // FX first — metals reads the shared snapshot this job stores, so
            // starting it earlier means one HTTP call serves both features.
            try {
                const { startExchangeRatesJob } = require('./jobs/refreshExchangeRates');
                startExchangeRatesJob();
            } catch (error) {
                console.error('⚠️ Exchange rates job failed:', error.message);
            }

            try {
                const { startMetalPricesJob } = require('./jobs/refreshMetalPrices');
                startMetalPricesJob();
            } catch (error) {
                console.error('⚠️ Metal prices job failed:', error.message);
            }
        }, 15000);

    } catch (error) {
        console.error('⚠️ Optimization initialization failed:', error.message);
    }
}

// Handle graceful shutdown
process.on('SIGTERM', () => {
    console.log('🛑 SIGTERM received, shutting down gracefully...');
    // Still starting up: nothing is listening yet, so there is nothing to drain.
    if (!server) process.exit(0);
    server.close(() => {
        console.log('✅ Server closed');
        process.exit(0);
    });
});

module.exports = app;
