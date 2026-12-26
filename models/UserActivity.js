const mongoose = require('mongoose');

const userActivitySchema = new mongoose.Schema({
    userId: { type: String, required: true },
    eventType: { type: String, enum: ['view', 'like', 'dislike', 'save', 'unsave', 'follow', 'read_time'], required: true },
    articleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Article' }, // For articles
    reelId: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' }, // For reels/videos
    contentType: { type: String, enum: ['article', 'reel'], default: 'article' }, // Track content type
    duration: { type: Number }, // in seconds
    timestamp: { type: Date, default: Date.now },
    // P3-1: A/B treatment ID at the moment the event was logged. Lets
    // engagement analysis JOIN events back to the personalization
    // variant the user was in. 'control' when no experiment is active.
    treatment: { type: String, default: 'control' },
});
userActivitySchema.index({ userId: 1 });
// The videos feed reads "reels this viewer watched in the last 14 days, newest first"
// on every page — this serves it without touching other people's records.
userActivitySchema.index({ userId: 1, contentType: 1, eventType: 1, timestamp: -1 });
userActivitySchema.index({ articleId: 1 });
userActivitySchema.index({ reelId: 1 });
userActivitySchema.index({ contentType: 1, timestamp: -1 });
userActivitySchema.index({ timestamp: -1 });
userActivitySchema.index({ eventType: 1, timestamp: -1 });
userActivitySchema.index({ treatment: 1, timestamp: -1 });

userActivitySchema.index({ timestamp: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 }); // 90 days

module.exports = mongoose.model('UserActivity', userActivitySchema);
