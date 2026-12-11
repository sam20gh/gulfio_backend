/**
 * Field rules for RSS items that every reader of a feed must agree on. Mirror of
 * scraper-job/utils/rssItem.js (the production RSS scraper); used here by Studio's
 * test scrape and Diagnose panel. Keep the two copies in sync.
 *
 *   parseFeedDate      pubDate → Date, including localized dates (24.ae sends Hijri:
 *                      "الجمعة, 2 رجب 1448 14:05:17 +0400"). Returns null, never an
 *                      Invalid Date — Mongoose rejects those and the whole item is lost.
 *   isImageMedia       media:content / enclosure that is an image. Many feeds mark it
 *                      with type="image/jpeg" only, not medium="image".
 *   articlePageReason  why the feed text isn't the story, so the article page must be read.
 */

const { looksTruncated } = require('./rssTeaser');

// Below this a description reads as a stub.
const SHORT_TEXT = 200;
// A feed with no full-body field (content:encoded / atom content) whose description is
// shorter than this carries a summary — 24.ae's are 150–400 chars of lead paragraph.
const SUMMARY_MAX = 600;

/**
 * 'short' | 'teaser' | 'summary' when the article page should be read, else null.
 * `hasFullBody`: the item has content:encoded (RSS) or <content> (Atom).
 */
function articlePageReason(text, { hasFullBody = false } = {}) {
    const t = String(text || '').trim();
    if (looksTruncated(t)) return 'teaser';
    if (t.length < SHORT_TEXT) return 'short';
    if (!hasFullBody && t.length < SUMMARY_MAX) return 'summary';
    return null;
}

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif)$/i;

/** `m`: { url, type?, medium? } from media:content, media:thumbnail or enclosure. */
function isImageMedia(m) {
    if (!m || typeof m.url !== 'string' || !/^(https?:)?\/\//i.test(m.url.trim())) return false;
    const medium = String(m.medium || '').toLowerCase();
    if (medium) return medium === 'image';
    const type = String(m.type || '').toLowerCase();
    if (type) return type.startsWith('image/');
    try {
        return IMAGE_EXT.test(new URL(m.url.trim(), 'https://x.invalid').pathname);
    } catch {
        return false;
    }
}

// ─────────────────────────────── dates ───────────────────────────────

const DIGITS = { '٠': 0, '١': 1, '٢': 2, '٣': 3, '٤': 4, '٥': 5, '٦': 6, '٧': 7, '٨': 8, '٩': 9, '۰': 0, '۱': 1, '۲': 2, '۳': 3, '۴': 4, '۵': 5, '۶': 6, '۷': 7, '۸': 8, '۹': 9 };

/** Arabic letters folded so spelling variants compare equal (أ/إ/آ→ا, ى→ي, ة→ه, no diacritics). */
function foldArabic(s) {
    return s
        .replace(/[ً-ْـ]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/\s+/g, ' ')
        .trim();
}

const HIJRI_MONTHS = [
    ['محرم', 'المحرم'],
    ['صفر'],
    ['ربيع الاول', 'ربيع اول'],
    ['ربيع الاخر', 'ربيع الثاني', 'ربيع ثاني', 'ربيع اخر'],
    ['جمادي الاولي', 'جمادي الاول', 'جمادي اولي'],
    ['جمادي الاخره', 'جمادي الثانيه', 'جمادي الاخر', 'جمادي الثاني', 'جمادي اخره'],
    ['رجب'],
    ['شعبان'],
    ['رمضان'],
    ['شوال'],
    ['ذو القعده', 'ذي القعده'],
    ['ذو الحجه', 'ذي الحجه'],
];

const GREGORIAN_MONTHS = [
    ['يناير', 'كانون الثاني'],
    ['فبراير', 'شباط'],
    ['مارس', 'اذار'],
    ['ابريل', 'نيسان'],
    ['مايو', 'ايار'],
    ['يونيو', 'يونيه', 'حزيران'],
    ['يوليو', 'يوليه', 'تموز'],
    ['اغسطس', 'اب'],
    ['سبتمبر', 'ايلول'],
    ['اكتوبر', 'تشرين الاول'],
    ['نوفمبر', 'تشرين الثاني'],
    ['ديسمبر', 'كانون الاول'],
];

function monthIndex(table, name) {
    const n = foldArabic(name);
    const i = table.findIndex((names) => names.some((v) => foldArabic(v) === n));
    return i === -1 ? null : i + 1;
}

let hijriFormat;
function hijriParts(date) {
    if (hijriFormat === undefined) {
        hijriFormat = null;
        for (const cal of ['islamic-umalqura', 'islamic-civil']) {
            try {
                const f = new Intl.DateTimeFormat(`en-u-ca-${cal}-nu-latn`, { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric' });
                if (f.resolvedOptions().calendar === cal) { hijriFormat = f; break; }
            } catch { /* calendar not compiled into this ICU */ }
        }
    }
    if (!hijriFormat) return null;
    const out = {};
    for (const p of hijriFormat.formatToParts(date)) if (p.type === 'year' || p.type === 'month' || p.type === 'day') out[p.type] = Number(p.value);
    return out;
}

/** Hijri (Umm al-Qura) y/m/d → UTC midnight of the Gregorian day, or null. */
function hijriToGregorian(y, m, d) {
    // 1 Muharram 1 AH ≈ 19 July 622 (proleptic Gregorian); a mean lunar year is 354.367 days.
    const approx = Date.UTC(622, 6, 19) + Math.round((y - 1) * 354.36667 + (m - 1) * 29.5306 + (d - 1)) * 86400000;
    for (const delta of [0, -1, 1, -2, 2, -3, 3, -4, 4]) {
        const t = new Date(approx + delta * 86400000);
        const p = hijriParts(t);
        if (!p) return null;
        if (p.year === y && p.month === m && p.day === d) return t;
    }
    return null;
}

// "<weekday>, 2 رجب 1448 14:05:17 +0400" — weekday optional, time and zone optional.
const LOCALIZED = /(\d{1,2})\s+([^\d\s:+,][^\d:+,]*?)\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(?:([+-])(\d{2}):?(\d{2})|(GMT|UTC|Z)\b))?/i;

/**
 * A feed date as a Date, or null if it can't be read. Accepts Date objects (feedparser
 * hands back Invalid Date for formats it doesn't know), RFC 822 / ISO strings, and
 * Arabic dates in Hijri or Gregorian months with Arabic-Indic or Latin digits.
 */
function parseFeedDate(value) {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    if (typeof value !== 'string' || !value.trim()) return null;
    const raw = value.trim();

    const direct = new Date(raw);
    if (!Number.isNaN(direct.getTime()) && /\d{4}/.test(raw)) return direct;

    const s = raw.replace(/[٠-٩۰-۹]/g, (c) => String(DIGITS[c])).replace(/،/g, ',');
    const m = LOCALIZED.exec(s);
    if (!m) return null;
    const [, dd, monthName, yyyy, hh = '0', mi = '0', ss = '0', sign, oh, om] = m;
    const day = Number(dd);
    const year = Number(yyyy);
    let dateUtc;
    if (year < 1600) {
        const month = monthIndex(HIJRI_MONTHS, monthName);
        if (!month) return null;
        dateUtc = hijriToGregorian(year, month, day);
    } else {
        const month = monthIndex(GREGORIAN_MONTHS, monthName);
        if (!month) return null;
        dateUtc = new Date(Date.UTC(year, month - 1, day));
    }
    if (!dateUtc) return null;

    const offsetMin = sign ? (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om)) : 0;
    const t = dateUtc.getTime() + ((Number(hh) * 60 + Number(mi)) * 60 + Number(ss)) * 1000 - offsetMin * 60000;
    const out = new Date(t);
    return Number.isNaN(out.getTime()) ? null : out;
}

module.exports = { articlePageReason, isImageMedia, parseFeedDate, SHORT_TEXT, SUMMARY_MAX };
