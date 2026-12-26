/**
 * Article opinion polls: one per article, written by the LLM.
 *
 * Two callers:
 *   - routes/polls.js, when a reader opens an article (must always answer,
 *     so it falls back to a generic question if the LLM fails);
 *   - the feed pre-generation queue (utils/pollPrewarm.js), which writes
 *     polls for stories on a reader's first feed page before they are
 *     opened. It never stores the generic fallback — a failed attempt is
 *     simply retried later, or handled by the route on open.
 */

const Poll = require('../models/Poll');
const Article = require('../models/Article');
const { chatCompletionJSON } = require('./openaiClient');

const POLL_MODEL = 'gpt-4o-mini';

const FALLBACK_QUESTIONS = {
    english: {
        question: 'What’s your take on this story?',
        options: [
            { id: 'a', label: 'Great news' },
            { id: 'b', label: 'Concerning' },
            { id: 'c', label: 'Not sure yet' },
        ],
    },
    arabic: {
        question: 'ما رأيك في هذا الخبر؟',
        options: [
            { id: 'a', label: 'خبر رائع' },
            { id: 'b', label: 'مقلق' },
            { id: 'c', label: 'لست متأكداً بعد' },
        ],
    },
    farsi: {
        question: 'نظر شما درباره این خبر چیست؟',
        options: [
            { id: 'a', label: 'خبر خوبی است' },
            { id: 'b', label: 'نگران‌کننده' },
            { id: 'c', label: 'هنوز مطمئن نیستم' },
        ],
    },
};

function fallbackFor(language) {
    return FALLBACK_QUESTIONS[language] || FALLBACK_QUESTIONS.english;
}

/** Strip HTML/markdown-ish noise and cap length for the prompt */
function excerpt(text, max = 1500) {
    return String(text || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

/** Turn the LLM's JSON into { question, options: [{id,label}] }; throws when unusable. */
function parsePollContent(content) {
    const parsed = JSON.parse(content);
    const labels = Array.isArray(parsed.options)
        ? parsed.options
            .map((o) => String(o && typeof o === 'object' ? o.label || o.text || '' : o ?? '').trim())
            .filter(Boolean)
        : [];

    if (!parsed.question || labels.length < 2) {
        throw new Error('LLM returned unusable poll content');
    }

    return {
        question: String(parsed.question).trim(),
        options: labels.slice(0, 4).map((label, i) => ({ id: 'abcd'[i], label: label.slice(0, 60) })),
    };
}

/** Ask the LLM for a poll. Rejects when the call fails or the answer is unusable. */
async function generatePollContent(article) {
    const language = article.language || 'english';
    const { content } = await chatCompletionJSON({
        model: POLL_MODEL,
        temperature: 0.6,
        max_tokens: 250,
        response_format: { type: 'json_object' },
        timeout: 12000,
        messages: [
            {
                role: 'system',
                content:
                    'You write one-tap reader polls for a Gulf news app. Given an article, produce ONE short, neutral opinion or prediction question a reader can answer instantly, with 2-4 mutually exclusive answer options (max 5 words each). Never take sides on sensitive political, religious or ethnic topics — for those, ask about impact or interest instead. Write the question and options in the SAME language as the article. Respond as JSON: {"question": string, "options": [string, ...]}',
            },
            {
                role: 'user',
                content: `Language: ${language}\nTitle: ${article.title}\n\n${excerpt(article.content)}`,
            },
        ],
    });
    return { ...parsePollContent(content), origin: 'generated' };
}

// articleId → the LLM call in progress. A reader who opens a story while its
// poll is being pre-generated waits for that call instead of paying for a
// second one. Per instance; across instances the unique index on articleId
// settles it.
const inFlight = new Map();

/** Resolves to the generated content, or null when the LLM failed. */
function generateOnce(articleId, article) {
    const key = String(articleId);
    const running = inFlight.get(key);
    if (running) return running;
    const call = generatePollContent(article)
        .catch((err) => {
            console.warn('⚠️ Poll generation failed:', err.message);
            return null;
        })
        .finally(() => inFlight.delete(key));
    inFlight.set(key, call);
    return call;
}

/**
 * Write the poll for an article that has none.
 * → { poll, reason: 'created' | 'no-article' | 'generation-failed' }
 */
async function createPoll(articleId, { allowFallback }) {
    const article = await Article.findById(articleId)
        .select('title content language category')
        .lean();
    if (!article) return { poll: null, reason: 'no-article' };

    let content = await generateOnce(articleId, article);
    if (!content) {
        if (!allowFallback) return { poll: null, reason: 'generation-failed' };
        content = { ...fallbackFor(article.language || 'english'), origin: 'fallback' };
    }

    let poll;
    try {
        poll = await Poll.create({
            articleId,
            question: content.question,
            options: content.options.map((o) => ({ ...o, votes: 0 })),
            language: article.language || 'english',
            category: article.category,
            origin: content.origin,
        });
    } catch (createErr) {
        // E11000: someone else created it first — use theirs
        if (createErr.code !== 11000) throw createErr;
        poll = await Poll.findOne({ articleId });
    }
    return { poll, reason: 'created' };
}

/** For a reader opening the article: always ends with a poll if the article exists. */
async function findOrCreatePoll(articleId) {
    const poll = await Poll.findOne({ articleId });
    if (poll) return { poll, reason: 'found' };
    return createPoll(articleId, { allowFallback: true });
}

/**
 * For the pre-generation queue. Resolves true when nothing is left to do for
 * the story (it has a poll, or it no longer exists), false when the LLM failed.
 */
async function pregeneratePoll(articleId) {
    if (await Poll.exists({ articleId })) return true;
    const started = Date.now();
    const { poll, reason } = await createPoll(articleId, { allowFallback: false });
    if (poll) console.log(`🗳️ poll pre-generated for ${articleId} in ${Date.now() - started}ms`);
    return !!poll || reason === 'no-article';
}

/** Of these article ids, the ones that already have a poll (as strings). */
async function articlesWithPolls(articleIds) {
    if (!articleIds.length) return [];
    const rows = await Poll.find({ articleId: { $in: articleIds } }).select('articleId').lean();
    return rows.map((row) => String(row.articleId));
}

module.exports = {
    findOrCreatePoll,
    pregeneratePoll,
    articlesWithPolls,
    // exported for tests
    parsePollContent,
    fallbackFor,
    excerpt,
};
