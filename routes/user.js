const express = require('express');
const { userRef } = require('../utils/logSafe');
const router = express.Router();
const User = require('../models/User');
const auth = require('../middleware/auth');
const Article = require('../models/Article');
const mongoose = require('mongoose');
const admin = require('../firebaseAdmin');
const sendExpoNotification = require('../utils/sendExpoNotification');
const NotificationService = require('../utils/notificationService');
const ensureMongoUser = require('../middleware/ensureMongoUser')
const optionalAuth = require('../middleware/optionalAuth')
const { requireAdmin } = require('../middleware/studioAuth');
const redisClient = require('../utils/redis');
const { dashboardSummaryKey, invalidateDashboardSummary } = require('../utils/dashboardCache');
const axios = require('axios');
const { updateUserProfileEmbedding } = require('../utils/userEmbedding');
const Reel = require('../models/Reel');
const FormData = require('form-data')
const form = new FormData()
const PointsService = require('../services/pointsService'); // 🎮 Gamification

// Privacy helper: never expose a full email in public-facing lists (e.g. the
// "people to follow" discover feed). Keeps the first 2 chars + domain so a
// user is still loosely recognizable, e.g. "fa•••@gmail.com".
function maskEmail(email) {
    if (!email || typeof email !== 'string' || !email.includes('@')) return '';
    const [local, domain] = email.split('@');
    const visible = local.slice(0, 2);
    const dots = '•'.repeat(Math.max(3, Math.min(local.length - visible.length, 6)));
    return `${visible}${dots}@${domain}`;
}


router.post('/check-or-create', auth, async (req, res) => {
    try {
        const supabase_id = req.user.sub;
        const { name, picture } = req.user;
        const rawEmail = req.user.email || `${req.user.sub}@phone.user`;

        let user = await User.findOne({ supabase_id });
        let isNewUser = false;

        if (!user) {
            user = await User.create({
                supabase_id,
                email: rawEmail,
                name,
                avatar_url: picture
            });
            await updateUserProfileEmbedding(user._id);
            isNewUser = true;
        }

        // 🎮 Track daily login and update streak (non-blocking)
        PointsService.updateStreak(supabase_id).catch(err =>
            console.error('⚠️ Failed to update streak:', err.message)
        );

        res.json(user);
    } catch (err) {
        console.error('User creation error:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// Zeroed summary for callers whose Mongo user doesn't exist yet (brand-new
// signup) — lets the dashboard render an empty profile instead of erroring.
function emptyDashboardSummary() {
    return {
        email: null,
        name: null,
        avatar_url: null,
        profile_image: null,
        following_sources_count: 0,
        following_users_count: 0,
        followers_count: 0,
        liked_count: 0,
        disliked_count: 0,
        saved_count: 0,
        saved_reels_count: 0
    };
}

// GET dashboard summary - optimized single endpoint
//
// Uses optionalAuth (not auth): the endpoint was public until 2026-07-13 and
// released app builds still call it without an Authorization header — strict
// auth would 401 every production client. Ownership is enforced whenever a
// token IS present; tighten to the strict auth middleware once the app build
// that sends the header is fully rolled out.
router.get('/dashboard-summary/:id', optionalAuth, async (req, res) => {
    const startTime = Date.now();
    const userId = req.params.id;
    const noCache = req.query.noCache === '1';
    const cacheKey = dashboardSummaryKey(userId);

    // Ownership check: a caller may only read their own summary (the payload
    // includes their email). Admin key bypasses for internal/support tooling.
    const isAdmin = req.headers['x-api-key'] === process.env.ADMIN_API_KEY;
    if (!isAdmin && req.user && req.user.sub !== userId) {
        return res.status(403).json({ message: 'Forbidden' });
    }

    try {
        console.log(`Dashboard summary requested for user: ${userRef(userId)}`);

        // Check cache first (with timeout)
        let cachedResult = null;
        if (!noCache && redisClient.isConnected()) {
            try {
                const cached = await redisClient.get(cacheKey);
                if (cached) {
                    cachedResult = JSON.parse(cached);
                    console.log(`Cache hit for user: ${userRef(userId)}`);
                    res.set('Server-Timing', `summary_cache;dur=${Date.now() - startTime}`);
                    return res.json(cachedResult);
                }
            } catch (cacheErr) {
                console.warn('Cache read error:', cacheErr.message);
            }
        }

        // Fetch from DB with aggregation and timeout
        console.log(`Cache miss, querying DB for user: ${userRef(userId)}`);
        const dbStartTime = Date.now();

        // Use find instead of aggregation for better reliability
        console.log(`Querying user directly: ${userRef(userId)}`);
        let user = await User.findOne({ supabase_id: userId })
            .select('_id email name avatar_url profile_image following_sources following_users liked_articles disliked_articles saved_articles saved_reels')
            .lean()
            .maxTimeMS(3000);

        if (!user) {
            // Brand-new signup whose Mongo doc doesn't exist yet. If the caller
            // proved their identity via JWT, create it from the token claims
            // (same as ensureMongoUser); otherwise return an empty summary —
            // never a 404, which old app builds render as a blank screen.
            if (req.user?.sub === userId) {
                console.log(`User not found in DB, creating from token claims: ${userRef(userId)}`);
                try {
                    const created = await User.create({
                        supabase_id: userId,
                        email: req.user.email || '',
                        name: req.user.name || '',
                        avatar_url: req.user.picture || ''
                    });
                    user = created.toObject();
                } catch (createErr) {
                    // Race with a concurrent check-or-create is fine — re-read.
                    console.warn(`User create failed (${createErr.message}), re-reading: ${userRef(userId)}`);
                    user = await User.findOne({ supabase_id: userId }).lean().maxTimeMS(3000);
                }
            }
            if (!user) {
                console.log(`User not found in DB, returning empty summary: ${userRef(userId)}`);
                return res.json(emptyDashboardSummary());
            }
        }

        // Count followers (users whose following_users contains this user's _id).
        // following_users is stored as String, so compare against the stringified _id.
        let followers_count = 0;
        try {
            followers_count = await User.countDocuments({
                following_users: user._id.toString()
            }).maxTimeMS(2000);
        } catch (followersErr) {
            console.warn('followers count failed, defaulting to 0:', followersErr.message);
        }

        const result = [{
            email: user.email || null,
            name: user.name || null,
            avatar_url: user.avatar_url || null,
            profile_image: user.profile_image || null,
            following_sources_count: (user.following_sources || []).length,
            following_users_count: (user.following_users || []).length,
            followers_count,
            liked_count: (user.liked_articles || []).length,
            disliked_count: (user.disliked_articles || []).length,
            saved_count: (user.saved_articles || []).length,
            saved_reels_count: (user.saved_reels || []).length
        }];

        if (!result || result.length === 0) {
            console.log(`Query returned no results for user: ${userRef(userId)}`);
            return res.status(404).json({ message: 'User not found' });
        }

        const summary = result[0];
        console.log(`DB query completed for user: ${userRef(userId)} in ${Date.now() - dbStartTime}ms`);

        // Cache the result — fire-and-forget so the response isn't delayed by
        // the Redis round-trip. Note the 'EX' token: previously the TTL was
        // passed as a bare number (`, 300`), which ioredis sends as an invalid
        // SET option, so the write silently failed and nothing was ever cached.
        // Invalidated explicitly on follow/save/like/profile-edit; the 5-minute
        // TTL is just a backstop.
        if (redisClient.isConnected()) {
            redisClient
                .set(cacheKey, JSON.stringify(summary), 'EX', 300)
                .catch((cacheErr) => console.warn('Cache write error:', cacheErr.message));
        }

        const dbDuration = Date.now() - dbStartTime;
        const totalDuration = Date.now() - startTime;
        res.set('Server-Timing', `summary_db;dur=${dbDuration}, summary_total;dur=${totalDuration}`);

        console.log(`Dashboard summary completed for user: ${userRef(userId)} in ${totalDuration}ms`);
        res.json(summary);

    } catch (err) {
        const duration = Date.now() - startTime;
        console.error(`Error in /dashboard-summary/${userRef(userId)} (${duration}ms):`, {
            message: err.message,
            stack: err.stack,
            name: err.name
        });

        // Return a minimal response on error instead of 500
        res.status(200).json({
            email: null,
            name: null,
            avatar_url: null,
            profile_image: null,
            following_sources_count: 0,
            following_users_count: 0,
            followers_count: 0,
            liked_count: 0,
            disliked_count: 0,
            saved_count: 0,
            saved_reels_count: 0,
            _error: true,
            _errorMessage: err.message
        });
    }
});

// GET user by Supabase ID
router.get('/by-supabase/:id', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id })
            .select('supabase_id email name avatar_url profile_image gender dob following_sources following_users')
            .select('-liked_articles -disliked_articles -saved_articles -embedding -embedding_pca');
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json(user);
    } catch (err) {
        console.error('Error in /by-supabase/:id:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET user by Supabase ID with preferences (for ArticleActions)
router.get('/by-supabase/:id/with-preferences', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id })
            .select('supabase_id email name avatar_url liked_articles disliked_articles saved_articles saved_reels following_sources language city');
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json(user);
    } catch (err) {
        console.error('Error in /by-supabase/:id/with-preferences:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET the users that this user is following (populated profile cards)
router.get('/:id/following-users', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id })
            .select('following_users')
            .lean();
        if (!user) return res.status(404).json({ message: 'User not found' });

        const ids = (user.following_users || []).filter(Boolean);
        if (ids.length === 0) return res.json({ count: 0, users: [] });

        // following_users is stored as Strings; convert to ObjectIds for the $in.
        const objectIds = ids
            .map((id) => {
                try {
                    return new mongoose.Types.ObjectId(id);
                } catch {
                    return null;
                }
            })
            .filter(Boolean);

        const users = await User.find({ _id: { $in: objectIds } })
            .select('_id supabase_id name email avatar_url profile_image')
            .sort({ createdAt: -1 })
            .lean();

        res.json({ count: users.length, users });
    } catch (err) {
        console.error('Error in /:id/following-users:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET the users who follow this user (populated profile cards)
router.get('/:id/followers', async (req, res) => {
    try {
        const me = await User.findOne({ supabase_id: req.params.id })
            .select('_id')
            .lean();
        if (!me) return res.status(404).json({ message: 'User not found' });

        // following_users is a String[], so match against the stringified _id.
        const followers = await User.find({ following_users: me._id.toString() })
            .select('_id supabase_id name email avatar_url profile_image')
            .sort({ createdAt: -1 })
            .lean();

        res.json({ count: followers.length, users: followers });
    } catch (err) {
        console.error('Error in /:id/followers:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET suggested users to follow (people you don't already follow / block).
// Returns the most-followed candidates first so the discover screen leads
// with active "voices", then falls back to most recently joined.
router.get('/:id/suggestions', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit, 10) || 30, 50);

        const me = await User.findOne({ supabase_id: req.params.id })
            .select('_id following_users blocked_users')
            .lean();
        if (!me) return res.status(404).json({ message: 'User not found' });

        const excludeIds = new Set([
            me._id.toString(),
            ...(me.following_users || []),
            ...(me.blocked_users || []),
        ]);
        const excludeObjectIds = Array.from(excludeIds)
            .map((id) => {
                try { return new mongoose.Types.ObjectId(id); } catch { return null; }
            })
            .filter(Boolean);

        // Bound the candidate pool to the 200 most recent users, then rank by
        // popularity within that pool so the query stays cheap.
        const candidates = await User.find({
            _id: { $nin: excludeObjectIds },
            email: { $exists: true, $ne: '' },
        })
            .select('_id supabase_id name email avatar_url profile_image city type')
            .sort({ createdAt: -1 })
            .limit(200)
            .lean();

        if (candidates.length === 0) return res.json({ count: 0, suggestions: [], followingIds: [] });

        const candidateIdStrings = candidates.map((c) => c._id.toString());

        // Follower counts for the candidate pool in a single aggregation.
        const followerCounts = await User.aggregate([
            { $match: { following_users: { $in: candidateIdStrings } } },
            { $unwind: '$following_users' },
            { $match: { following_users: { $in: candidateIdStrings } } },
            { $group: { _id: '$following_users', count: { $sum: 1 } } },
        ]);
        const countMap = {};
        followerCounts.forEach((f) => { countMap[f._id] = f.count; });

        const suggestions = candidates
            .map((c) => ({
                _id: c._id,
                supabase_id: c.supabase_id,
                name: c.name,
                // Raw email is intentionally NOT returned. Only a masked form,
                // used as a display fallback when the user has no name set.
                maskedEmail: maskEmail(c.email),
                avatar_url: c.avatar_url,
                profile_image: c.profile_image,
                city: c.city,
                type: c.type,
                followersCount: countMap[c._id.toString()] || 0,
            }))
            .sort((a, b) => b.followersCount - a.followersCount)
            .slice(0, limit);

        // supabase_ids of people I already follow — lets the client mark
        // follow state on search results too.
        const followingMongoIds = (me.following_users || []).filter(Boolean);
        const followingObjectIds = followingMongoIds
            .map((id) => { try { return new mongoose.Types.ObjectId(id); } catch { return null; } })
            .filter(Boolean);
        const followingUsers = await User.find({ _id: { $in: followingObjectIds } })
            .select('supabase_id')
            .lean();
        const followingIds = followingUsers.map((u) => u.supabase_id);

        res.json({ count: suggestions.length, suggestions, followingIds });
    } catch (err) {
        console.error('Error in /:id/suggestions:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET the source groups this user is following, with populated metadata
router.get('/:id/followed-sources', async (req, res) => {
    try {
        const Source = require('../models/Source');
        const user = await User.findOne({ supabase_id: req.params.id })
            .select('following_sources')
            .lean();
        if (!user) return res.status(404).json({ message: 'User not found' });

        const groupNames = (user.following_sources || []).filter(Boolean);
        if (groupNames.length === 0) return res.json({ count: 0, groups: [] });

        // Aggregate all sources under each followed group into a single card.
        const groups = await Source.aggregate([
            { $match: { groupName: { $in: groupNames } } },
            {
                $group: {
                    _id: '$groupName',
                    groupName: { $first: '$groupName' },
                    icon: { $first: '$icon' },
                    category: { $first: '$category' },
                    sourcesCount: { $sum: 1 },
                    followers: { $sum: { $ifNull: ['$followers', 0] } },
                    sourceIds: { $push: '$_id' }
                }
            },
            { $project: { _id: 0 } }
        ]);

        // Article counts per group (one aggregation, $in over all source ids).
        const allSourceIds = groups.flatMap((g) => g.sourceIds);
        let articleCountsByGroup = {};
        if (allSourceIds.length > 0) {
            const sourceIdToGroup = {};
            groups.forEach((g) => {
                g.sourceIds.forEach((sid) => {
                    sourceIdToGroup[sid.toString()] = g.groupName;
                });
            });

            const counts = await Article.aggregate([
                { $match: { sourceId: { $in: allSourceIds } } },
                { $group: { _id: '$sourceId', count: { $sum: 1 } } }
            ]);

            counts.forEach((c) => {
                const gn = sourceIdToGroup[c._id.toString()];
                if (gn) {
                    articleCountsByGroup[gn] = (articleCountsByGroup[gn] || 0) + c.count;
                }
            });
        }

        // Drop the internal sourceIds before responding; preserve the user's order.
        const order = new Map(groupNames.map((g, i) => [g, i]));
        const enriched = groups
            .map(({ sourceIds, ...rest }) => ({
                ...rest,
                articleCount: articleCountsByGroup[rest.groupName] || 0
            }))
            .sort((a, b) => (order.get(a.groupName) ?? 0) - (order.get(b.groupName) ?? 0));

        res.json({ count: enriched.length, groups: enriched });
    } catch (err) {
        console.error('Error in /:id/followed-sources:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// ✅ Get liked articles
// ✅ Get liked articles
router.get('/:id/liked-articles', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id });
        if (!user) return res.status(404).json({ message: 'User not found' });

        const likedIds = user.liked_articles || [];
        if (likedIds.length === 0) return res.json([]);

        const articles = await Article.find({ _id: { $in: likedIds } }).sort({ publishedAt: -1 }).select('-embedding');;
        res.json({
            count: likedIds.length,
            articles
        });
    } catch (err) {
        console.error('Error in /:id/liked-articles:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// ✅ Get disliked articles
router.get('/:id/disliked-articles', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id });
        if (!user) return res.status(404).json({ message: 'User not found' });

        const dislikedIds = user.disliked_articles || [];
        if (dislikedIds.length === 0) return res.json([]);

        const articles = await Article.find({ _id: { $in: dislikedIds } }).sort({ publishedAt: -1 }).select('-embedding');;
        res.json({
            count: dislikedIds.length,
            articles
        });
    } catch (err) {
        console.error('Error in /:id/disliked-articles:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// ✅ Get saved articles
router.get('/:id/saved-articles', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id });
        if (!user) return res.status(404).json({ message: 'User not found' });

        const savedIds = user.saved_articles || [];
        if (savedIds.length === 0) return res.json([]);

        const articles = await Article.find({ _id: { $in: savedIds } }).sort({ publishedAt: -1 }).select('-embedding');;
        res.json({
            count: savedIds.length,
            articles
        });
    } catch (err) {
        console.error('Error in /:id/saved-articles:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

/**
 * POST /api/users/push-token
 * Register or update push notification token (Phase 3.3)
 *
 * Body: { token, platform, deviceId }
 * - token: Expo push token (required)
 * - platform: 'ios' or 'android' (required)
 * - deviceId: Unique device identifier (optional)
 */
router.post('/push-token', auth, ensureMongoUser, async (req, res) => {
    const { token, platform, deviceId } = req.body;

    if (!token) {
        return res.status(400).json({ message: 'Push token is required' });
    }

    if (!platform || !['ios', 'android'].includes(platform)) {
        return res.status(400).json({ message: 'Platform must be "ios" or "android"' });
    }

    try {
        await User.updateOne(
            { _id: req.mongoUser._id },
            { $set: { pushToken: token } }
        );

        console.log(`✅ Push token saved for user ${userRef(req.mongoUser.supabase_id)}`);
        res.json({ success: true, message: 'Push token saved' });
    } catch (err) {
        console.error('❌ Error saving push token:', err);
        res.status(500).json({ message: 'Failed to save push token' });
    }
});

// routes/user.js

router.post('/test-notify', auth, ensureMongoUser, async (req, res) => {
    try {
        const user = await User.findById(req.mongoUser._id);

        if (!user?.pushToken) {
            return res.status(404).json({ message: 'No push token for this user' });
        }

        await sendExpoNotification(
            '🧪 Test Notification',
            'If you see this, Expo push is working!',
            [user.pushToken]
        );

        res.json({ success: true });
    } catch (err) {
        console.error('Test notify error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Debug: inspect push token state for the current user
router.get('/debug-push-tokens', auth, ensureMongoUser, async (req, res) => {
    try {
        const user = await User.findById(req.mongoUser._id)
            .select('pushToken notificationSettings');
        res.json({
            pushToken: user.pushToken || null,
            notificationSettings: user.notificationSettings || {},
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
router.get('/me', auth, ensureMongoUser, (req, res) => {
    const user = req.mongoUser
    res.json({
        _id: user._id,
        supabase_id: user.supabase_id,
        email: user.email,
        name: user.name,
        avatar_url: user.avatar_url,
        profile_image: user.profile_image,
        gender: user.gender,
        dob: user.dob,
        type: user.type,
        publisher_group: user.publisher_group,
        city: user.city,
        language: user.language,
    })
})

router.put('/update', auth, ensureMongoUser, async (req, res) => {
    try {
        // req.mongoUser is a lean object, so we need to fetch the actual document for save()
        const user = await User.findOne({ supabase_id: req.mongoUser.supabase_id });

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        const { name, gender, dob, avatar_url, profile_image, city, language } = req.body;

        if (profile_image !== undefined) user.profile_image = profile_image;
        else if (avatar_url !== undefined) user.profile_image = avatar_url;

        if (name !== undefined) user.name = name;
        if (gender !== undefined) user.gender = gender;
        if (dob !== undefined) user.dob = new Date(dob);
        if (city !== undefined) user.city = city;
        if (language !== undefined) user.language = language;

        await user.save();
        // Name/avatar surface on the dashboard summary — drop the cached copy.
        invalidateDashboardSummary(user.supabase_id);
        res.json({ message: 'Profile updated' });
    } catch (error) {
        console.error('Error updating user profile:', error);
        res.status(500).json({ message: 'Failed to update profile', error: error.message });
    }
});




router.post('/get-upload-url', auth, async (req, res) => {
    try {
        const form = new FormData();
        form.append('metadata', JSON.stringify({})); // 👈 fixes multipart stream

        const response = await axios.post(
            `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/images/v2/direct_upload`,
            form,
            {
                headers: {
                    Authorization: `Bearer ${process.env.CF_API_TOKEN}`,
                    ...form.getHeaders(),
                },
            }
        );

        res.json(response.data);
    } catch (err) {
        console.error('Cloudflare upload error:', err.response?.data || err.message);
        res.status(500).json({
            message: 'Failed to get upload URL',
            cloudflareError: err.response?.data || err.message,
        });
    }
});

// Update notification settings
router.patch('/notification-settings', auth, async (req, res) => {
    try {
        const supabase_id = req.user.sub;
        const { notificationSettings } = req.body;

        if (!notificationSettings || typeof notificationSettings !== 'object') {
            return res.status(400).json({ message: 'Invalid notification settings' });
        }

        // Validate notification settings keys
        const validKeys = [
            'newsNotifications',
            'userNotifications',
            'breakingNews',
            'weeklyDigest',
            'followedSources',
            'articleLikes',
            'newFollowers',
            'mentions'
        ];

        const invalidKeys = Object.keys(notificationSettings).filter(key => !validKeys.includes(key));
        if (invalidKeys.length > 0) {
            return res.status(400).json({
                message: `Invalid notification setting keys: ${invalidKeys.join(', ')}`
            });
        }

        // Update user's notification settings
        const user = await User.findOneAndUpdate(
            { supabase_id },
            { $set: { notificationSettings } },
            { new: true }
        );

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({
            message: 'Notification settings updated successfully',
            notificationSettings: user.notificationSettings
        });
    } catch (err) {
        console.error('Error updating notification settings:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// Get notification settings
router.get('/notification-settings', auth, async (req, res) => {
    try {
        const supabase_id = req.user.sub;
        const user = await User.findOne({ supabase_id });

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({ notificationSettings: user.notificationSettings });
    } catch (err) {
        console.error('Error fetching notification settings:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// LIKE or DISLIKE a Reel - OPTIMIZED with atomic operations
router.post('/:id/like-reel', auth, ensureMongoUser, async (req, res) => {
    const userId = req.mongoUser.supabase_id;
    const reelId = req.params.id;
    const { action } = req.body; // 'like' or 'dislike'

    if (!mongoose.Types.ObjectId.isValid(reelId)) {
        return res.status(400).json({ message: 'Invalid reel ID' });
    }

    const reelObjectId = new mongoose.Types.ObjectId(reelId);

    // Check if reel exists (lightweight query)
    const reelExists = await Reel.exists({ _id: reelObjectId });
    if (!reelExists) return res.status(404).json({ message: 'Reel not found' });

    // Prepare atomic updates based on action
    let userUpdate, reelUpdate;

    if (action === 'like') {
        // Atomic user update: add to liked, remove from disliked
        userUpdate = User.findOneAndUpdate(
            { supabase_id: userId },
            {
                $addToSet: { liked_reels: reelObjectId },
                $pull: { disliked_reels: reelObjectId }
            },
            { new: true, select: 'liked_reels disliked_reels' }
        );

        // Atomic reel update: increment likes, add to likedBy, decrement dislikes, remove from dislikedBy
        reelUpdate = Reel.findOneAndUpdate(
            { _id: reelObjectId },
            [
                {
                    $set: {
                        likes: {
                            $cond: [
                                { $in: [userId, '$likedBy'] },
                                '$likes',
                                { $add: ['$likes', 1] }
                            ]
                        },
                        dislikes: {
                            $cond: [
                                { $in: [userId, '$dislikedBy'] },
                                { $max: [{ $subtract: ['$dislikes', 1] }, 0] },
                                '$dislikes'
                            ]
                        },
                        likedBy: {
                            $cond: [
                                { $in: [userId, '$likedBy'] },
                                '$likedBy',
                                { $concatArrays: ['$likedBy', [userId]] }
                            ]
                        },
                        dislikedBy: {
                            $filter: {
                                input: '$dislikedBy',
                                as: 'id',
                                cond: { $ne: ['$$id', userId] }
                            }
                        }
                    }
                }
            ],
            { new: true, select: 'likes dislikes likedBy dislikedBy' }
        );
    } else if (action === 'dislike') {
        // Atomic user update: add to disliked, remove from liked
        userUpdate = User.findOneAndUpdate(
            { supabase_id: userId },
            {
                $addToSet: { disliked_reels: reelObjectId },
                $pull: { liked_reels: reelObjectId }
            },
            { new: true, select: 'liked_reels disliked_reels' }
        );

        // Atomic reel update: increment dislikes, add to dislikedBy, decrement likes, remove from likedBy
        reelUpdate = Reel.findOneAndUpdate(
            { _id: reelObjectId },
            [
                {
                    $set: {
                        dislikes: {
                            $cond: [
                                { $in: [userId, '$dislikedBy'] },
                                '$dislikes',
                                { $add: ['$dislikes', 1] }
                            ]
                        },
                        likes: {
                            $cond: [
                                { $in: [userId, '$likedBy'] },
                                { $max: [{ $subtract: ['$likes', 1] }, 0] },
                                '$likes'
                            ]
                        },
                        dislikedBy: {
                            $cond: [
                                { $in: [userId, '$dislikedBy'] },
                                '$dislikedBy',
                                { $concatArrays: ['$dislikedBy', [userId]] }
                            ]
                        },
                        likedBy: {
                            $filter: {
                                input: '$likedBy',
                                as: 'id',
                                cond: { $ne: ['$$id', userId] }
                            }
                        }
                    }
                }
            ],
            { new: true, select: 'likes dislikes likedBy dislikedBy' }
        );
    } else {
        return res.status(400).json({ message: 'Invalid action type' });
    }

    // Execute both updates in parallel
    const [updatedUser, updatedReel] = await Promise.all([userUpdate, reelUpdate]);

    // Return minimal response immediately — embedding update runs in background
    res.json({
        likes: updatedReel.likes,
        dislikes: updatedReel.dislikes,
        isLiked: updatedUser.liked_reels.some(id => id.equals(reelObjectId)),
        isDisliked: updatedUser.disliked_reels.some(id => id.equals(reelObjectId))
    });

    // ⚡ Incremental EMA embedding update — runs after response, never blocks
    setImmediate(async () => {
        try {
            const reel = await Reel.findById(reelObjectId).select('embedding_pca').lean();
            const user = await User.findOne({ supabase_id: userId }).select('embedding_pca').lean();
            if (reel?.embedding_pca?.length === 128 && user?.embedding_pca?.length === 128) {
                // like: blend toward (+12%), dislike: push away (-15%)
                const alpha = action === 'like' ? 0.12 : -0.15;
                const newEmbedding = user.embedding_pca.map(
                    (v, i) => v * (1 - Math.abs(alpha)) + reel.embedding_pca[i] * alpha
                );
                await User.updateOne({ supabase_id: userId }, { embedding_pca: newEmbedding });
                // Invalidate Redis embedding cache so next feed request picks up the new taste
                await redisClient.del(`user:emb:${userId}`).catch(() => {});
                console.log(`🧠 [user.js] Incremental embedding update for ${userRef(userId)} (${action}, α=${alpha})`);
            }
        } catch (embErr) {
            console.warn('⚠️ [user.js] Incremental embedding update failed:', embErr.message);
        }
    });
});

// SAVE or UNSAVE a Reel - OPTIMIZED with atomic operations
router.post('/:id/save-reel', auth, ensureMongoUser, async (req, res) => {
    const userId = req.mongoUser.supabase_id;
    const reelId = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(reelId)) {
        return res.status(400).json({ message: 'Invalid reel ID' });
    }

    const reelObjectId = new mongoose.Types.ObjectId(reelId);

    // Check if currently saved (lightweight query)
    const user = await User.findOne(
        { supabase_id: userId },
        { saved_reels: 1 }
    ).lean();

    const isSaved = user?.saved_reels?.some(id => id.equals(reelObjectId));

    let userUpdate, reelUpdate;

    if (isSaved) {
        // UNSAVE: Remove from saved_reels and decrement saves
        userUpdate = User.findOneAndUpdate(
            { supabase_id: userId },
            { $pull: { saved_reels: reelObjectId } },
            { new: true, select: 'saved_reels' }
        );

        reelUpdate = Reel.findOneAndUpdate(
            { _id: reelObjectId },
            [
                {
                    $set: {
                        saves: { $max: [{ $subtract: ['$saves', 1] }, 0] },
                        savedBy: {
                            $filter: {
                                input: '$savedBy',
                                as: 'id',
                                cond: { $ne: ['$$id', userId] }
                            }
                        }
                    }
                }
            ],
            { new: true, select: 'saves savedBy' }
        );
    } else {
        // SAVE: Add to saved_reels and increment saves
        userUpdate = User.findOneAndUpdate(
            { supabase_id: userId },
            { $addToSet: { saved_reels: reelObjectId } },
            { new: true, select: 'saved_reels' }
        );

        reelUpdate = Reel.findOneAndUpdate(
            { _id: reelObjectId },
            [
                {
                    $set: {
                        saves: {
                            $cond: [
                                { $in: [userId, '$savedBy'] },
                                '$saves',
                                { $add: ['$saves', 1] }
                            ]
                        },
                        savedBy: {
                            $cond: [
                                { $in: [userId, '$savedBy'] },
                                '$savedBy',
                                { $concatArrays: ['$savedBy', [userId]] }
                            ]
                        }
                    }
                }
            ],
            { new: true, select: 'saves savedBy' }
        );
    }

    // Execute both updates in parallel
    const [updatedUser, updatedReel] = await Promise.all([userUpdate, reelUpdate]);

    if (!updatedReel) {
        return res.status(404).json({ message: 'Reel not found' });
    }

    // saved_reels_count changed — drop the cached dashboard summary.
    invalidateDashboardSummary(userId);

    // Return minimal response immediately — embedding update runs in background
    res.json({
        isSaved: !isSaved,
        saves: updatedReel.saves
    });

    // ⚡ Incremental EMA embedding update — save is the strongest positive signal
    setImmediate(async () => {
        try {
            const reel = await Reel.findById(reelObjectId).select('embedding_pca').lean();
            const userDoc = await User.findOne({ supabase_id: userId }).select('embedding_pca').lean();
            if (reel?.embedding_pca?.length === 128 && userDoc?.embedding_pca?.length === 128) {
                // save: strong blend toward (+20%), unsave: mild negative (-10%)
                const alpha = isSaved ? -0.10 : 0.20;
                const newEmbedding = userDoc.embedding_pca.map(
                    (v, i) => v * (1 - Math.abs(alpha)) + reel.embedding_pca[i] * alpha
                );
                await User.updateOne({ supabase_id: userId }, { embedding_pca: newEmbedding });
                await redisClient.del(`user:emb:${userId}`).catch(() => {});
                console.log(`🧠 [user.js] Incremental embedding update for ${userRef(userId)} (${isSaved ? 'unsave' : 'save'}, α=${alpha})`);
            }
        } catch (embErr) {
            console.warn('⚠️ [user.js] Incremental embedding update failed:', embErr.message);
        }
    });
});

// VIEW a Reel (mark as viewed)
router.post('/:id/view-reel', async (req, res) => {
    const reelId = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(reelId)) {
        return res.status(400).json({ message: 'Invalid reel ID' });
    }

    const reelObjectId = new mongoose.Types.ObjectId(reelId);
    const reel = await Reel.findById(reelObjectId);
    if (!reel) return res.status(404).json({ message: 'Reel not found' });

    // Try to get the logged-in user (if available)
    let userId = null;
    let user = null;
    try {
        // Optional: Use your auth middleware here, or manually decode token if needed
        if (req.headers.authorization) {
            // e.g. with JWT, decode and find user (pseudo-code):
            // const token = req.headers.authorization.replace('Bearer ', '');
            // const decoded = jwt.verify(token, YOUR_SECRET);
            // user = await User.findOne({ supabase_id: decoded.sub });
            // if (user) userId = user.supabase_id;
            // For now, rely on req.mongoUser if your middleware is active
            user = req.mongoUser;
            userId = user?.supabase_id;
        }
    } catch (e) {
        // Ignore error; treat as not logged in
    }

    let shouldSave = false;

    if (user && userId) {
        // If user has never viewed, mark in user and reel and increment
        const alreadyViewed = user.viewed_reels?.some(id => id.equals(reelObjectId));
        const wasViewedBy = reel.viewedBy.includes(userId);
        if (!alreadyViewed || !wasViewedBy) {
            reel.viewCount = (reel.viewCount || 0) + 1;
            shouldSave = true;
        }
        if (!alreadyViewed) user.viewed_reels.addToSet(reelObjectId);
        if (!wasViewedBy) reel.viewedBy.push(userId);
        await user.save();
    } else {
        // Not logged in: always increment viewCount
        reel.viewCount = (reel.viewCount || 0) + 1;
        shouldSave = true;
    }

    if (shouldSave) await reel.save();

    res.json({
        viewed: true,
        viewCount: reel.viewCount,
        viewedBy: reel.viewedBy,
    });
});

// GET liked reels
router.get('/:id/liked-reels', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id });
        if (!user) return res.status(404).json({ message: 'User not found' });

        const likedIds = user.liked_reels || [];
        if (likedIds.length === 0) return res.json([]);

        const reels = await Reel.find({ _id: { $in: likedIds } }).sort({ createdAt: -1 });
        res.json({ count: likedIds.length, reels });
    } catch (err) {
        console.error('Error in /:id/liked-reels:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET disliked reels
router.get('/:id/disliked-reels', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id });
        if (!user) return res.status(404).json({ message: 'User not found' });

        const dislikedIds = user.disliked_reels || [];
        if (dislikedIds.length === 0) return res.json([]);

        const reels = await Reel.find({ _id: { $in: dislikedIds } }).sort({ createdAt: -1 });
        res.json({ count: dislikedIds.length, reels });
    } catch (err) {
        console.error('Error in /:id/disliked-reels:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET saved reels
router.get('/:id/saved-reels', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id });
        if (!user) return res.status(404).json({ message: 'User not found' });

        const savedIds = user.saved_reels || [];
        if (savedIds.length === 0) return res.json([]);

        const reels = await Reel.find({ _id: { $in: savedIds } }).sort({ createdAt: -1 });
        res.json({ count: savedIds.length, reels });
    } catch (err) {
        console.error('Error in /:id/saved-reels:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET viewed reels
router.get('/:id/viewed-reels', async (req, res) => {
    try {
        const user = await User.findOne({ supabase_id: req.params.id });
        if (!user) return res.status(404).json({ message: 'User not found' });

        const viewedIds = user.viewed_reels || [];
        if (viewedIds.length === 0) return res.json([]);

        const reels = await Reel.find({ _id: { $in: viewedIds } }).sort({ createdAt: -1 });
        res.json({ count: viewedIds.length, reels });
    } catch (err) {
        console.error('Error in /:id/viewed-reels:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

router.get('/reels/:id', async (req, res) => {
    try {
        const reel = await Reel.findById(req.params.id);
        if (!reel) return res.status(404).json({ message: 'Reel not found' });
        res.json(reel);
    } catch (err) {
        console.error('Error in /reels/:id:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

router.post('/update-embedding', auth, async (req, res) => {
    const { embedding } = req.body;
    if (!embedding || !Array.isArray(embedding)) {
        return res.status(400).json({ message: 'embedding (array) required' });
    }
    const supabase_id = req.user.sub;
    try {
        const user = await User.findOne({ supabase_id });
        if (!user) return res.status(404).json({ message: 'User not found' });
        user.embedding = embedding;
        await user.save();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: 'Failed to update embedding' });
    }
});

// PUT notification settings
router.put('/notification-settings', auth, async (req, res) => {
    try {
        const supabase_id = req.user.sub;
        const { notificationSettings } = req.body;

        // Use findOneAndUpdate + $set to avoid Mongoose markModified issues with Mixed type
        const user = await User.findOneAndUpdate(
            { supabase_id },
            { $set: { notificationSettings } },
            { new: true }
        );
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({ success: true, notificationSettings: user.notificationSettings });
    } catch (err) {
        console.error('Error updating notification settings:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// GET notification settings
router.get('/notification-settings', auth, async (req, res) => {
    try {
        const supabase_id = req.user.sub;
        const user = await User.findOne({ supabase_id });

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({ notificationSettings: user.notificationSettings || {} });
    } catch (err) {
        console.error('Error getting notification settings:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// Admin route to send breaking news notifications
router.post('/admin/send-breaking-news', requireAdmin, async (req, res) => {
    try {
        // Note: You might want to add admin role verification here
        const { title, body, articleId, targetUsers } = req.body;

        if (!title || !body || !articleId) {
            return res.status(400).json({ message: 'Title, body, and articleId are required' });
        }

        let userIds = [];
        if (targetUsers && Array.isArray(targetUsers)) {
            userIds = targetUsers;
        } else {
            // Send to all users if no target users specified
            const allUsers = await User.find({}, 'supabase_id');
            userIds = allUsers.map(user => user.supabase_id);
        }

        const result = await NotificationService.sendBulkNotification(
            userIds,
            'breakingNews',
            title,
            body,
            { articleId, type: 'breaking_news' }
        );

        res.json({
            message: 'Breaking news notifications sent',
            successful: result.successful,
            failed: result.failed
        });
    } catch (err) {
        console.error('Error sending breaking news notifications:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// Admin route to send followed source notifications
router.post('/admin/send-followed-source-notification', requireAdmin, async (req, res) => {
    try {
        const { sourceName, title, articleId } = req.body;

        if (!sourceName || !title || !articleId) {
            return res.status(400).json({ message: 'Source name, title, and articleId are required' });
        }

        // Find users who follow this source
        const followingUsers = await User.find({
            following_sources: sourceName
        }, 'supabase_id');

        const userIds = followingUsers.map(user => user.supabase_id);

        const result = await NotificationService.sendBulkNotification(
            userIds,
            'followedSources',
            `New from ${sourceName}`,
            title,
            { articleId, sourceName, type: 'followed_source' }
        );

        res.json({
            message: 'Followed source notifications sent',
            successful: result.successful,
            failed: result.failed
        });
    } catch (err) {
        console.error('Error sending followed source notifications:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// Admin route to send weekly digest
router.post('/admin/send-weekly-digest', requireAdmin, async (req, res) => {
    try {
        const { title, body, data, targetUsers } = req.body;

        if (!title || !body) {
            return res.status(400).json({ message: 'Title and body are required' });
        }

        let userIds = [];
        if (targetUsers && Array.isArray(targetUsers)) {
            userIds = targetUsers;
        } else {
            // Send to all users if no target users specified
            const allUsers = await User.find({}, 'supabase_id');
            userIds = allUsers.map(user => user.supabase_id);
        }

        const result = await NotificationService.sendBulkNotification(
            userIds,
            'weeklyDigest',
            title,
            body,
            { ...data, type: 'weekly_digest' }
        );

        res.json({
            message: 'Weekly digest notifications sent',
            successful: result.successful,
            failed: result.failed
        });
    } catch (err) {
        console.error('Error sending weekly digest notifications:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// Search users endpoint (supports both 'query' and 'q' params, no auth required for mentions)
router.get('/search', async (req, res) => {
    try {
        const searchText = req.query.query?.trim() || req.query.q?.trim();

        if (!searchText) return res.status(400).json({ message: 'Missing search query' });

        // Escape regex metacharacters so queries like "c++" don't throw
        const escaped = searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escaped, 'i'); // case-insensitive
        const results = await User.find({
            $or: [
                { name: { $regex: regex } },
                { email: { $regex: regex } }
            ]
        })
            .select('_id supabase_id name email avatar_url profile_image following_sources following_users') // Return fields for both use cases
            .sort({ createdAt: -1 }) // Sort by creation date
            .limit(20); // Limit results

        res.json(results);
    } catch (error) {
        console.error('Error in users search:', error);
        res.status(500).json({ message: 'Error searching users', error: error.message });
    }
});

// REMOVED: Duplicate /search endpoint below (was never reached due to first route match)

// Suggested MongoDB indexes for optimal performance:
// db.users.createIndex({ supabase_id: 1 })
// db.users.createIndex({ email: 1 })
// db.users.createIndex({ name: 1 })

module.exports = router;
