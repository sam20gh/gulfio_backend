const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Poll = require('../models/Poll');
const PollVote = require('../models/PollVote');
const auth = require('../middleware/auth');
const optionalAuth = require('../middleware/optionalAuth');
const PointsService = require('../services/pointsService');
const { findOrCreatePoll } = require('../services/pollService');

function serializePoll(poll, userVote) {
    return {
        _id: poll._id,
        articleId: poll.articleId,
        question: poll.question,
        options: poll.options.map((o) => ({ id: o.id, label: o.label, votes: o.votes })),
        totalVotes: poll.totalVotes,
        userVote: userVote ? userVote.optionId : null,
    };
}

/**
 * GET /api/polls/article/:articleId
 * Returns the article's poll, generating it if it has not been written yet.
 * Guests (admin key, no JWT) get the poll without userVote.
 */
// Public read so signed-out readers see the poll; userVote is only filled when a token is sent.
router.get('/article/:articleId', optionalAuth, async (req, res) => {
    const { articleId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(articleId)) {
        return res.status(400).json({ message: 'Invalid article id' });
    }

    try {
        // Usually already written while the story sat in the reader's feed
        // (see utils/pollPrewarm.js); otherwise generated here, on first open.
        const { poll, reason } = await findOrCreatePoll(articleId);
        if (reason === 'no-article') return res.status(404).json({ message: 'Article not found' });

        if (!poll || poll.status !== 'active') {
            return res.status(404).json({ message: 'No poll for this article' });
        }

        const userId = req.user?.sub;
        const userVote = userId ? await PollVote.findOne({ pollId: poll._id, userId }).lean() : null;

        res.json(serializePoll(poll, userVote));
    } catch (error) {
        console.error('❌ Poll fetch error:', error);
        res.status(500).json({ message: 'Error fetching poll', error: error.message });
    }
});

/**
 * POST /api/polls/:pollId/vote  { optionId }
 * One vote per user per poll; re-voting a different option moves the vote.
 * First vote awards POLL_VOTE points (returned for the in-app "+N" bubble).
 */
router.post('/:pollId/vote', auth, async (req, res) => {
    const userId = req.user?.sub;
    if (!userId) return res.status(401).json({ message: 'Sign in to vote' });

    const { pollId } = req.params;
    const { optionId } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(pollId) || !optionId) {
        return res.status(400).json({ message: 'Missing poll or option' });
    }

    try {
        const poll = await Poll.findById(pollId);
        if (!poll || poll.status !== 'active') {
            return res.status(404).json({ message: 'Poll not found' });
        }
        if (!poll.options.some((o) => o.id === optionId)) {
            return res.status(400).json({ message: 'Unknown option' });
        }

        const existing = await PollVote.findOne({ pollId, userId });
        let award = null;

        if (!existing) {
            try {
                await PollVote.create({
                    pollId,
                    userId,
                    optionId,
                    articleId: poll.articleId,
                    category: poll.category,
                });
            } catch (createErr) {
                if (createErr.code !== 11000) throw createErr; // double-tap race: treat as existing
            }
            await Poll.updateOne(
                { _id: pollId },
                { $inc: { totalVotes: 1, 'options.$[opt].votes': 1 } },
                { arrayFilters: [{ 'opt.id': optionId }] }
            );

            award = await PointsService.awardPoints(userId, 'POLL_VOTE', {
                articleId: poll.articleId,
                category: poll.category,
            }).catch(() => null);
        } else if (existing.optionId !== optionId) {
            // Move the vote — counts shift, no extra points
            await PollVote.updateOne({ _id: existing._id }, { $set: { optionId } });
            await Poll.updateOne(
                { _id: pollId },
                { $inc: { 'options.$[oldOpt].votes': -1, 'options.$[newOpt].votes': 1 } },
                { arrayFilters: [{ 'oldOpt.id': existing.optionId }, { 'newOpt.id': optionId }] }
            );
        }
        // Same option again: idempotent no-op

        const updated = await Poll.findById(pollId);
        res.json({
            ...serializePoll(updated, { optionId }),
            pointsAwarded: award?.pointsAwarded ?? 0,
            action: award ? 'poll_vote' : undefined,
        });
    } catch (error) {
        console.error('❌ Poll vote error:', error);
        res.status(500).json({ message: 'Error saving vote', error: error.message });
    }
});

module.exports = router;
