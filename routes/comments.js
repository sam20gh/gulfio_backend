const express = require('express');
const { userRef } = require('../utils/logSafe');
const router = express.Router();
const mongoose = require('mongoose');
const Comment = require('../models/Comment'); // You'll need to create this model
const Article = require('../models/Article');
const User = require('../models/User');
const auth = require('../middleware/auth');
const NotificationService = require('../utils/notificationService');
const PointsService = require('../services/pointsService'); // 🎮 Gamification
// Note: User embeddings are updated via daily cron job at 2 AM
// Endpoint: /api/jobs/update-user-embeddings
const redis = require('../utils/redis');

// 🚀 Instagram-style instant comment loading with Redis caching
const COMMENT_CACHE_TTL = 300; // 5 minutes cache for comment lists
// Bumped to v2 so old cached payloads (without authorName/authorAvatar) are skipped.
const ARTICLE_COMMENTS_CACHE_PREFIX = 'comments:v2:article:';
const REEL_COMMENTS_CACHE_PREFIX = 'comments:v2:reel:';

// Batch-enrich comments + nested replies with the latest author name/avatar
// from the User collection. One round-trip regardless of how many distinct
// authors appear, so this stays cheap even for popular threads.
async function enrichCommentsWithAuthors(comments) {
    if (!comments || !comments.length) return comments;

    const userIds = new Set();
    for (const c of comments) {
        if (c.userId) userIds.add(c.userId);
        const replies = c.replies || [];
        for (const r of replies) {
            if (r && r.userId) userIds.add(r.userId);
        }
    }
    if (!userIds.size) return comments;

    const users = await User
        .find({ supabase_id: { $in: [...userIds] } })
        .select('supabase_id name profile_image')
        .lean();

    const userMap = new Map(users.map(u => [u.supabase_id, u]));
    const decorate = (entry, fallbackName) => {
        const author = userMap.get(entry.userId);
        return {
            authorName: author?.name || fallbackName || 'Gulfio user',
            authorAvatar: author?.profile_image || '',
        };
    };

    return comments.map(c => ({
        ...c,
        ...decorate(c, c.username),
        likedBy: c.likedBy || [],
        dislikedBy: c.dislikedBy || [],
        replies: (c.replies || []).map(r => ({
            ...r,
            ...decorate(r, r.username),
        })),
    }));
}

// GET comments for an article
router.get('/:articleId', async (req, res) => {
    try {
        const { articleId } = req.params;
        const cacheKey = `${ARTICLE_COMMENTS_CACHE_PREFIX}${articleId}`;

        // Try cache first for instant response
        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                console.log(`⚡ Comment cache HIT for article ${articleId}`);
                return res.json(JSON.parse(cached));
            }
        } catch (cacheError) {
            console.error('Redis get error:', cacheError.message);
        }

        // Cache miss - fetch from DB with optimized query
        console.log(`🔍 Comment cache MISS for article ${articleId}`);
        const rawComments = await Comment.find({ articleId: articleId })
            .select('userId username comment likedBy dislikedBy replies createdAt') // Only select needed fields
            .sort({ createdAt: -1 })
            .lean(); // Use lean() for 20% faster queries

        const comments = await enrichCommentsWithAuthors(rawComments);

        // Cache the enriched result
        try {
            await redis.set(cacheKey, JSON.stringify(comments), 'EX', COMMENT_CACHE_TTL);
        } catch (cacheError) {
            console.error('Redis set error:', cacheError.message);
        }

        res.json(comments);
    } catch (error) {
        console.error('GET /comments error:', error);
        res.status(500).json({ message: 'Failed to get comments' });
    }
});

// GET comments for a reel
router.get('/reel/:reelId', async (req, res) => {
    try {
        const { reelId } = req.params;
        const cacheKey = `${REEL_COMMENTS_CACHE_PREFIX}${reelId}`;

        // Try cache first for instant response
        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                console.log(`⚡ Comment cache HIT for reel ${reelId}`);
                return res.json(JSON.parse(cached));
            }
        } catch (cacheError) {
            console.error('Redis get error:', cacheError.message);
        }

        // Cache miss - fetch from DB with optimized query
        console.log(`🔍 Comment cache MISS for reel ${reelId}`);
        const rawComments = await Comment.find({ reelId })
            .select('userId username comment likedBy dislikedBy replies createdAt')
            .sort({ createdAt: -1 })
            .lean();

        const comments = await enrichCommentsWithAuthors(rawComments);

        // Cache the enriched result
        try {
            await redis.set(cacheKey, JSON.stringify(comments), 'EX', COMMENT_CACHE_TTL);
        } catch (cacheError) {
            console.error('Redis set error:', cacheError.message);
        }

        res.json(comments);
    } catch (error) {
        console.error('GET /comments/reel/:reelId error:', error);
        res.status(500).json({ message: 'Failed to get reel comments' });
    }
});

// POST new comment
router.post('/', auth, async (req, res) => {
    try {
        const { articleId, reelId, userId, username, comment } = req.body;
        if ((!articleId && !reelId) || !userId || !comment) {
            return res.status(400).json({ message: 'Missing fields' });
        }
        const newComment = new Comment({
            articleId,
            reelId,
            userId,
            username,
            comment,
            createdAt: new Date(),
        });

        await newComment.save();

        // Keep the denormalized commentCount on the article in sync (non-blocking).
        // Top-level article comments only; reel comments don't touch articles.
        if (articleId) {
            Article.updateOne({ _id: articleId }, { $inc: { commentCount: 1 } })
                .catch(err => console.error('⚠️ Failed to increment article commentCount:', err.message));
        }

        // 🎮 Award points for posting a comment (non-blocking)
        PointsService.awardPoints(userId, 'COMMENT_POST', {
            commentId: newComment._id,
            articleId: articleId || null
        }).catch(err => console.error('⚠️ Failed to award comment points:', err.message));

        // 🎮 Bonus points for quality comments (>100 characters)
        if (comment.length > 100) {
            PointsService.awardPoints(userId, 'COMMENT_QUALITY_BONUS', {
                commentId: newComment._id,
                articleId: articleId || null,
                description: 'Quality comment bonus (>100 chars)'
            }).catch(err => console.error('⚠️ Failed to award quality bonus:', err.message));
        }

        // 🚀 Invalidate cache for instant updates
        try {
            if (articleId) {
                await redis.del(`${ARTICLE_COMMENTS_CACHE_PREFIX}${articleId}`);
                console.log(`🗑️ Cache invalidated for article ${articleId}`);
            }
            if (reelId) {
                await redis.del(`${REEL_COMMENTS_CACHE_PREFIX}${reelId}`);
                console.log(`🗑️ Cache invalidated for reel ${reelId}`);
            }
        } catch (cacheError) {
            console.error('Cache invalidation error:', cacheError.message);
        }

        // Fetch the commenter's profile once and use it for both the response payload
        // and the mention notification name. The response includes authorName/authorAvatar
        // so the client can replace its optimistic entry with the canonical record
        // without firing a follow-up profile fetch.
        let commenterUser = null;
        try {
            commenterUser = await User.findOne({ supabase_id: userId })
                .select('name profile_image email')
                .lean();
        } catch (userLookupError) {
            console.error('Commenter profile lookup failed:', userLookupError.message);
        }
        const commenterName = commenterUser ? (commenterUser.name || commenterUser.email) : username;

        // Check for mentions in the comment and send notifications
        try {
            await NotificationService.sendMentionNotifications(
                comment,
                userId,
                commenterName,
                'comment',
                newComment._id,
                articleId
            );
        } catch (mentionError) {
            console.error('Error sending mention notifications:', mentionError);
            // Don't fail the request if mention notifications fail
        }

        const persisted = newComment.toObject();
        res.status(201).json({
            ...persisted,
            authorName: commenterUser?.name || commenterName || 'Gulfio user',
            authorAvatar: commenterUser?.profile_image || '',
            likedBy: persisted.likedBy || [],
            dislikedBy: persisted.dislikedBy || [],
            replies: persisted.replies || [],
        });
    } catch (error) {
        console.error('POST /comments error:', error);
        res.status(500).json({ message: 'Failed to post comment' });
    }
});

// PATCH /comments/:id — Edit a comment
router.patch('/:id', auth, async (req, res) => {
    try {
        const { comment } = req.body;
        if (!comment) return res.status(400).json({ message: 'No comment provided' });

        const updated = await Comment.findByIdAndUpdate(req.params.id, { comment }, { new: true });
        if (!updated) return res.status(404).json({ message: 'Comment not found' });

        // 🚀 Invalidate cache for instant updates
        try {
            if (updated.articleId) {
                await redis.del(`${ARTICLE_COMMENTS_CACHE_PREFIX}${updated.articleId}`);
            }
            if (updated.reelId) {
                await redis.del(`${REEL_COMMENTS_CACHE_PREFIX}${updated.reelId}`);
            }
        } catch (cacheError) {
            console.error('Cache invalidation error:', cacheError.message);
        }

        res.json(updated);
    } catch (error) {
        console.error('PATCH /comments/:id error:', error);
        res.status(500).json({ message: 'Failed to update comment' });
    }
});

// DELETE /comments/:id — Delete a comment
router.delete('/:id', auth, async (req, res) => {
    try {
        const userId = req.user.sub; // Get userId from JWT token

        // First, find the comment to check ownership
        const comment = await Comment.findById(req.params.id);
        if (!comment) {
            return res.status(404).json({ message: 'Comment not found' });
        }

        // Check if the user owns this comment
        if (comment.userId !== userId) {
            return res.status(403).json({ message: 'You can only delete your own comments' });
        }

        // 🚀 Invalidate cache before deletion for instant updates
        try {
            if (comment.articleId) {
                await redis.del(`${ARTICLE_COMMENTS_CACHE_PREFIX}${comment.articleId}`);
            }
            if (comment.reelId) {
                await redis.del(`${REEL_COMMENTS_CACHE_PREFIX}${comment.reelId}`);
            }
        } catch (cacheError) {
            console.error('Cache invalidation error:', cacheError.message);
        }

        // Delete the comment
        await Comment.findByIdAndDelete(req.params.id);

        // Keep the denormalized commentCount in sync. Guard against going negative
        // (e.g. comments created before the counter existed / double deletes).
        if (comment.articleId) {
            Article.updateOne(
                { _id: comment.articleId, commentCount: { $gt: 0 } },
                { $inc: { commentCount: -1 } }
            ).catch(err => console.error('⚠️ Failed to decrement article commentCount:', err.message));
        }

        res.json({ message: 'Comment deleted' });
    } catch (error) {
        console.error('DELETE /comments/:id error:', error);
        res.status(500).json({ message: 'Failed to delete comment' });
    }
});


// POST /comments/:id/react
// This endpoint allows users to react to a comment (like/dislike)
// It expects a JSON body with the action (like/dislike)
// and the userId (extracted from the JWT token)
// The userId is used to identify the user who is reacting
// The commentId is extracted from the URL parameter
// The reaction is stored in the comment document

router.post('/:id/react', auth, async (req, res) => {
    const { action } = req.body;
    const userId = req.user.sub;        // ← derive from auth middleware (JWT "sub")
    const commentId = req.params.id;

    try {
        // Get the comment first to check the author
        const comment = await Comment.findById(commentId);
        if (!comment) {
            return res.status(404).json({ message: 'Comment not found' });
        }

        // 1) remove any existing reaction
        await Comment.updateOne(
            { _id: commentId },
            { $pull: { likedBy: userId, dislikedBy: userId } }
        );

        // 2) add the new reaction if any
        if (action === 'like') {
            await Comment.updateOne(
                { _id: commentId },
                { $addToSet: { likedBy: userId } }
            );

            // 🎮 Award points to comment author for receiving a like (non-blocking)
            if (comment.userId !== userId) {
                PointsService.awardPoints(comment.userId, 'COMMENT_RECEIVED_LIKE', {
                    commentId: commentId,
                    articleId: comment.articleId,
                    description: 'Your comment received a like'
                }).catch(err => console.error('⚠️ Failed to award comment like points:', err.message));
            }

            // Send notification to comment author (if not liking their own comment)
            if (comment.userId !== userId) {
                try {
                    const likerUser = await User.findOne({ supabase_id: userId });
                    const likerName = likerUser ? (likerUser.name || likerUser.email) : 'Someone';

                    await NotificationService.sendCommentLikeNotification(
                        comment.userId,
                        userId,
                        likerName,
                        commentId,
                        comment.articleId
                    );
                } catch (notificationError) {
                    console.error('Error sending comment like notification:', notificationError);
                    // Don't fail the request if notification fails
                }
            }
        } else if (action === 'dislike') {
            await Comment.updateOne(
                { _id: commentId },
                { $addToSet: { dislikedBy: userId } }
            );
        }

        // 3) re-fetch authoritative counts & userReact
        const updated = await Comment.findById(commentId);
        const likes = updated.likedBy.length;
        const dislikes = updated.dislikedBy.length;
        let userReact = null;
        if (updated.likedBy.includes(userId)) userReact = 'like';
        else if (updated.dislikedBy.includes(userId)) userReact = 'dislike';

        return res.json({ likes, dislikes, userReact });

    } catch (err) {
        console.error('POST /comments/:id/react error:', err);
        return res.status(500).json({ message: 'Failed to react to comment' });
    }
});

// GET /comments/:id/react
router.get('/:id/react', auth, async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.sub; // Use consistent property name

        const comment = await Comment.findById(id);
        if (!comment) {
            return res.status(404).json({ message: 'Comment not found' });
        }

        // Determine user reaction
        let userReact = null;
        if (comment.likedBy.includes(userId)) {
            userReact = 'like';
        } else if (comment.dislikedBy.includes(userId)) {
            userReact = 'dislike';
        }

        res.json({
            likes: comment.likedBy.length,
            dislikes: comment.dislikedBy.length,
            userReact,
        });
    } catch (error) {
        console.error('GET /comments/:id/react error:', error.message);
        res.status(500).json({ message: 'Failed to fetch reactions' });
    }
});
// in comments.js, just after your react routes

// 1) Add a reply
// POST /comments/:id/reply
router.post('/:id/reply', auth, async (req, res) => {
    const commentId = req.params.id;
    const { reply } = req.body;
    if (!reply || !reply.trim()) {
        return res.status(400).json({ message: 'Reply text is required' });
    }

    // Fetch the parent comment to get the original author
    let parentComment;
    try {
        parentComment = await Comment.findById(commentId);
        if (!parentComment) {
            return res.status(404).json({ message: 'Comment not found' });
        }
    } catch (err) {
        console.error('Error fetching parent comment:', err);
        return res.status(500).json({ message: 'Failed to fetch comment' });
    }

    // Build reply entry
    const userId = req.user.sub;
    const username = req.user.email;
    const newReply = { userId, username, reply, createdAt: new Date() };

    // Save the reply
    let updatedComment;
    try {
        updatedComment = await Comment.findByIdAndUpdate(
            commentId,
            { $push: { replies: newReply } },
            { new: true }
        );
    } catch (err) {
        console.error('Error saving reply:', err);
        return res.status(500).json({ message: 'Failed to add reply' });
    }

    // Invalidate cached comment list so the next GET reflects the new reply.
    try {
        if (updatedComment?.articleId) {
            await redis.del(`${ARTICLE_COMMENTS_CACHE_PREFIX}${updatedComment.articleId}`);
        }
        if (updatedComment?.reelId) {
            await redis.del(`${REEL_COMMENTS_CACHE_PREFIX}${updatedComment.reelId}`);
        }
    } catch (cacheError) {
        console.error('Cache invalidation error:', cacheError.message);
    }

    // Send notification to the original commenter (if not replying to their own comment)
    if (parentComment.userId !== userId) {
        try {
            const replierUser = await User.findOne({ supabase_id: userId });
            const replierName = replierUser ? (replierUser.name || replierUser.email) : 'Someone';

            await NotificationService.sendCommentReplyNotification(
                parentComment.userId,
                userId,
                replierName,
                newReply.reply,
                commentId,
                parentComment.articleId
            );
        } catch (err) {
            console.error('Error sending reply notification:', err);
            // Don't block response on notification failure
        }
    }

    // Check for mentions in the reply and send notifications
    try {
        const replierUser = await User.findOne({ supabase_id: userId });
        const replierName = replierUser ? (replierUser.name || replierUser.email) : username;

        await NotificationService.sendMentionNotifications(
            newReply.reply,
            userId,
            replierName,
            'reply',
            commentId,
            parentComment.articleId
        );
    } catch (mentionError) {
        console.error('Error sending mention notifications for reply:', mentionError);
        // Don't fail the request if mention notifications fail
    }

    return res.status(201).json(updatedComment);
});

// 2) Delete your own reply
// DELETE /comments/:commentId/reply/:replyId
router.delete('/:commentId/reply/:replyId', auth, async (req, res) => {
    const { commentId, replyId } = req.params;
    const userId = req.user.sub;

    try {
        // only pull out the reply subdoc if it belongs to you
        const updated = await Comment.findOneAndUpdate(
            {
                _id: commentId,
                'replies._id': replyId,
                'replies.userId': userId
            },
            {
                $pull: { replies: { _id: replyId } }
            },
            { new: true }
        );

        if (!updated) {
            return res.status(404).json({ message: 'Reply not found or not yours' });
        }

        // Invalidate cached comment list so the deletion is reflected immediately.
        try {
            if (updated.articleId) {
                await redis.del(`${ARTICLE_COMMENTS_CACHE_PREFIX}${updated.articleId}`);
            }
            if (updated.reelId) {
                await redis.del(`${REEL_COMMENTS_CACHE_PREFIX}${updated.reelId}`);
            }
        } catch (cacheError) {
            console.error('Cache invalidation error:', cacheError.message);
        }

        return res.json(updated);
    } catch (err) {
        console.error('DELETE /comments/:commentId/reply/:replyId error:', err);
        return res.status(500).json({ message: 'Failed to delete reply' });
    }
});
router.get('/:id/comments', async (req, res) => {
    try {
        const userId = req.params.id; // This is the Supabase ID
        const cacheKey = `user:comments:${userId}`;

        // Try cache first for instant response
        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                console.log(`⚡ User comments cache HIT for ${userRef(userId)}`);
                return res.json(JSON.parse(cached));
            }
        } catch (cacheError) {
            console.error('Redis get error:', cacheError.message);
        }

        // Verify user exists (use lean for performance)
        const user = await User.findOne({ supabase_id: userId }).select('_id').lean();
        if (!user) return res.status(404).send({ message: 'User not found' });

        // Fetch comments using userId (which stores Supabase ID)
        // OPTIMIZATION: Limit results and select only needed fields
        const comments = await Comment
            .find({ userId: userId })
            .select('_id comment articleId createdAt')
            .sort({ createdAt: -1 })
            .limit(100) // Limit to prevent excessive data loading
            .lean();

        // Fetch article titles for comments with articleIds
        const Article = require('../models/Article');
        const articleIds = comments
            .filter(c => c.articleId)
            .map(c => c.articleId);

        // Only fetch if there are articleIds
        let articleMap = {};
        if (articleIds.length > 0) {
            const articles = await Article
                .find({ _id: { $in: articleIds } })
                .select('_id title')
                .lean();

            articles.forEach(a => {
                articleMap[a._id.toString()] = a.title;
            });
        }

        // Map comments to frontend format
        const mappedComments = comments.map(c => ({
            _id: c._id,
            text: c.comment,
            articleId: c.articleId,
            articleTitle: articleMap[c.articleId] || 'Unknown Article',
            createdAt: c.createdAt
        }));

        const response = {
            count: mappedComments.length,
            comments: mappedComments
        };

        // Cache the result
        try {
            await redis.set(cacheKey, JSON.stringify(response), 'EX', COMMENT_CACHE_TTL);
        } catch (cacheError) {
            console.error('Redis set error:', cacheError.message);
        }

        res.json(response);
    } catch (err) {
        console.error('Error fetching user comments:', err);
        res.status(500).send({ message: 'Server error' });
    }
});


module.exports = router;
