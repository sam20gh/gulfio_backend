/**
 * Article opinion polls: one per article, written by the LLM.
 *
 * Two callers:
 *   - routes/polls.js, when a reader opens an article (falls back to a
 *     generic question if the LLM call fails);
 *   - the feed pre-generation queue (utils/pollPrewarm.js), which writes
 *     polls for stories on a reader's first feed page before they are
 *     opened. It never stores the generic fallback — a failed attempt is
 *     simply retried later, or handled by the route on open.
 *
 * Not every story gets a poll. When the LLM finds no natural question, or
 * what it writes fails the checks in parsePollContent, the story gets a
 * switched-off record instead: the reader sees no poll, and the LLM is not
 * asked again.
 */

const Poll = require('../models/Poll');
const Article = require('../models/Article');
const { chatCompletionJSON } = require('./openaiClient');

const POLL_MODEL = 'gpt-4o-mini';

// Stored on the switched-off record of a story that gets no poll.
const NO_POLL_QUESTION = '(no poll)';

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

// How much of the story the LLM reads. The opening paragraphs carry the news;
// keeping this short pays for the longer instructions below, so a poll costs
// no more than it did.
const EXCERPT_CHARS = 900;

/** Strip HTML/markdown-ish noise and cap length for the prompt */
function excerpt(text, max = EXCERPT_CHARS) {
    return String(text || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

/** Some sources prefix every title with a site breadcrumb ("Home » …"). */
function cleanTitle(title) {
    return String(title || '')
        .replace(/^[^»]{1,25}»\s*/, '')
        .trim();
}

const LANGUAGE_NAMES = { english: 'English', arabic: 'Arabic', farsi: 'Persian (Farsi)', urdu: 'Urdu' };

// Style samples, shown only for the article's own language.
const STYLE_EXAMPLES = {
    english: [
        ['Where do rising prices hit you hardest?', ['Groceries', 'Rent', 'Fuel', 'School fees']],
        ['Who takes the Riyadh derby?', ['Al Hilal', 'Al Nassr', 'A draw']],
        ['Would you ride a flying taxi in Dubai?', ['Yes, on day one', 'After others try it', 'No, I’ll stay grounded']],
    ],
    arabic: [
        ['أين تشعر بارتفاع الأسعار أكثر؟', ['الغذاء', 'الإيجار', 'الوقود', 'رسوم المدارس']],
        ['من يحسم ديربي الرياض؟', ['الهلال', 'النصر', 'التعادل']],
        ['هل تجرّب التاكسي الطائر في دبي؟', ['نعم، من أول يوم', 'بعد أن يجرّبه غيري', 'لا، أفضّل الأرض']],
    ],
    farsi: [
        ['گرانی بیشتر کجای خرج خانه را سخت کرده؟', ['گوشت و مرغ', 'میوه و سبزی', 'لبنیات', 'اجاره خانه']],
        ['استقلال از بازی با خیبر چند امتیاز می‌گیرد؟', ['سه امتیاز', 'یک امتیاز', 'دست خالی برمی‌گردد']],
        ['نمایشگر خمیده آیفون جدید را می‌پسندید؟', ['بله، می‌خرم', 'قشنگ است ولی گران', 'صفحه تخت بهتر است']],
    ],
};

/** The instructions for one article. Exported so the prompt can be tested and measured. */
function buildPollMessages(article) {
    const language = String(article.language || 'english').toLowerCase();
    const languageName = LANGUAGE_NAMES[language] || language;
    const examples = (STYLE_EXAMPLES[language] || STYLE_EXAMPLES.english)
        .map(([question, options]) => JSON.stringify({ question, options }))
        .join('\n');

    const system = [
        `You write the one-tap poll under a story in a Gulf news app, in natural everyday ${languageName} as a native editor would (never translated-sounding).`,
        'First decide whether to skip. Skip when the story is about religious belief, worship or mourning rituals, sects, a death or obituary, a horoscope, a routine notice or schedule, or is an opinion column with no clear news.',
        'Otherwise write ONE question readers answer from their own opinion or experience: what they prefer, what they would do, whether they back a decision, or who they expect to win. Name the specific person, team, product or decision.',
        'Never a quiz: if the article gives the answer, or only insiders could know it (causes, culprits, dates, numbers, what happens next in a court or investigation), do not ask it. Never ask vaguely if something "will have an effect", "is important", "will continue" or "will succeed".',
        'Options: 2-4, max 5 words, the same kind of answer, clearly different, specific to the story. No "don\'t know / unclear / depends / other". Not a bare yes/no: give each answer a short reason.',
        'Accidents, disasters, attacks, crime: ask only how readers themselves feel, are affected or prepare. Politics: ask what readers expect next, with neutral options; never judge or mock a person, group or faith.',
        // The word JSON must appear: the API rejects a json_object request without it.
        'Answer in JSON. To skip: {"skip":true}. Otherwise: {"question":"...","options":["..."]}.',
        `Style samples (never reuse their wording):\n${examples}`,
    ].join('\n');

    return [
        { role: 'system', content: system },
        { role: 'user', content: `${cleanTitle(article.title)}\n\n${excerpt(article.content)}` },
    ];
}

// Stories decided without asking the LLM at all: too little text to ask about,
// or a kind of story that never makes a poll.
const MIN_STORY_CHARS = 200;
const NEVER_POLLED_TITLE = /horoscope|zodiac|فال |طالع[\s\u200c]?بینی|أبراج|برجك|حظك اليوم/i;

/** A reason to give this story no poll without calling the LLM, or ''. */
function skipBeforeAsking(article) {
    if (NEVER_POLLED_TITLE.test(String(article.title || ''))) return 'kind of story that is never polled';
    if (excerpt(article.content, MIN_STORY_CHARS + 1).length < MIN_STORY_CHARS) return 'too little text';
    return '';
}

// Answers that say nothing. A poll made of them is noise, so they are removed
// and the poll is dropped if fewer than two real answers remain.
const FILLER_PATTERNS = [
    // English
    "^(i )?(do ?n[o']?t|dont) know",
    '^not sure',
    '^unsure',
    '^unclear',
    '^(it )?depends',
    '^no opinion',
    '^other$',
    '^maybe$',
    '^too (early|soon)',
    '^hard to say',
    '^unknown$',
    '^wait and see',
    // Persian
    'نمی[\\s\\u200c]?دانم',
    'نامشخص',
    'نامعلوم',
    'معلوم نیست',
    'مشخص نیست',
    'بستگی',
    'بسته به',
    'باید منتظر',
    'باید دید',
    'نظری ندارم',
    'نظر خاصی ندارم',
    'هنوز زود',
    'غیر[\\s\\u200c]?قابل پیش[\\s\\u200c]?بینی',
    'زمان نشان',
    'مطمئن نیستم$',
    // Arabic
    'لا [أا]عرف',
    'لا [أا]دري',
    'غير مت[أا]كد',
    'لست مت[أا]كد',
    'غير واضح',
    'غير معروف',
    'يعتمد',
    'لا ر[أا]ي',
    '^ربما$',
    'من المبكر',
];
const FILLER_OPTION = new RegExp(FILLER_PATTERNS.join('|'), 'i');

// Stand-in answers ("Team A", "تیم الف", "الخيار 1"): the story did not give the
// LLM the real names, so the question cannot be answered and the poll is dropped.
const PLACEHOLDER_OPTION = new RegExp(
    [
        '^(team|option|choice|player|club|candidate|answer)\\s*[a-d1-4]$',
        '^(تیم|گزینه|بازیکن|باشگاه|نامزد|پاسخ)[\\s\\u200c]*(الف|ب|ج|د|[1-4۱-۴])$',
        '^(ال)?(فريق|خيار|لاعب|نادي|مرشح)\\s*(أ|ا|ب|ج|د|[1-4١-٤])$',
    ].join('|'),
    'i'
);

const ARABIC_SCRIPT = /[\u0600-\u06FF]/;
const SCRIPT_LANGUAGES = new Set(['arabic', 'farsi', 'urdu']);
const MAX_QUESTION_CHARS = 110;

/** Collapse stray spacing, and fix Arabic-keyboard letters that slip into Persian. */
function tidy(text, language) {
    let out = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (language === 'farsi') out = out.replace(/ي/g, 'ی').replace(/ك/g, 'ک');
    return out;
}

const comparable = (text) => text.toLowerCase().replace(/[\s\u200c.,،!؟?]+/g, '');

/**
 * Turn the LLM's JSON into { question, options: [{id,label}] }, or
 * { skip: true, reason } when the story should carry no poll: the LLM said so,
 * or what it wrote fails the checks below. Throws only when the answer is not
 * usable at all.
 */
function parsePollContent(content, language = 'english') {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') throw new Error('LLM returned unusable poll content');
    if (parsed.skip === true) return { skip: true, reason: 'no natural question' };

    const question = tidy(parsed.question, language);
    const labels = Array.isArray(parsed.options)
        ? parsed.options
            .map((o) => tidy(o && typeof o === 'object' ? o.label || o.text || '' : o, language))
            .filter(Boolean)
        : [];
    if (!question || labels.length < 2) throw new Error('LLM returned unusable poll content');

    const seen = new Set();
    const real = labels.filter((label) => {
        const key = comparable(label);
        if (!key || seen.has(key) || FILLER_OPTION.test(label)) return false;
        seen.add(key);
        return true;
    });
    if (labels.some((label) => PLACEHOLDER_OPTION.test(label))) return { skip: true, reason: 'placeholder answers' };
    if (real.length < 2) return { skip: true, reason: 'fewer than two real answers' };
    if (question.length > MAX_QUESTION_CHARS) return { skip: true, reason: 'question too long' };

    // The poll must be in the article's language, not the prompt's.
    const hasScript = ARABIC_SCRIPT.test([question, ...real].join(' '));
    if (SCRIPT_LANGUAGES.has(language) && !hasScript) return { skip: true, reason: 'wrong language' };
    if (language === 'english' && hasScript) return { skip: true, reason: 'wrong language' };

    return {
        question,
        options: real.slice(0, 4).map((label, i) => ({ id: 'abcd'[i], label: label.slice(0, 60) })),
    };
}

/**
 * Decide the poll for an article. Resolves the poll, or { skip, reason } for a
 * story that should have none. Rejects when the LLM call fails or its answer
 * is unusable.
 */
async function generatePollContent(article) {
    const language = String(article.language || 'english').toLowerCase();
    const early = skipBeforeAsking(article);
    if (early) return { skip: true, reason: early };

    const { content } = await chatCompletionJSON({
        model: POLL_MODEL,
        temperature: 0.5,
        max_tokens: 160,
        response_format: { type: 'json_object' },
        timeout: 12000,
        messages: buildPollMessages(article),
    });
    const poll = parsePollContent(content, language);
    return poll.skip ? poll : { ...poll, origin: 'generated' };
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
 * `poll.status` is 'disabled' when the story was given no poll.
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

    // A story with no natural question still gets a record, switched off, so
    // it is decided once.
    const record = content.skip
        ? { question: NO_POLL_QUESTION, options: [], origin: 'skipped', status: 'disabled' }
        : {
            question: content.question,
            options: content.options.map((o) => ({ ...o, votes: 0 })),
            origin: content.origin,
        };

    let poll;
    try {
        poll = await Poll.create({
            articleId,
            language: article.language || 'english',
            category: article.category,
            ...record,
        });
    } catch (createErr) {
        // E11000: someone else created it first — use theirs
        if (createErr.code !== 11000) throw createErr;
        poll = await Poll.findOne({ articleId });
    }
    if (content.skip) console.log(`🗳️ no poll for ${articleId}: ${content.reason}`);
    return { poll, reason: 'created' };
}

/** For a reader opening the article: ends with a poll record if the article exists. */
async function findOrCreatePoll(articleId) {
    const poll = await Poll.findOne({ articleId });
    if (poll) return { poll, reason: 'found' };
    return createPoll(articleId, { allowFallback: true });
}

/**
 * For the pre-generation queue. Resolves true when nothing is left to do for
 * the story (it has a poll record, or it no longer exists), false when the LLM
 * call failed.
 */
async function pregeneratePoll(articleId) {
    if (await Poll.exists({ articleId })) return true;
    const started = Date.now();
    const { poll, reason } = await createPoll(articleId, { allowFallback: false });
    if (poll && poll.status === 'active') {
        console.log(`🗳️ poll pre-generated for ${articleId} in ${Date.now() - started}ms`);
    }
    return !!poll || reason === 'no-article';
}

/** Of these article ids, the ones that already have a poll record (as strings). */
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
    buildPollMessages,
    skipBeforeAsking,
    cleanTitle,
    fallbackFor,
    excerpt,
    EXCERPT_CHARS,
};
