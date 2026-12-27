/**
 * Stand-ins for personal details in log lines.
 *
 * Logs are read by more people and kept longer than the database, so they must
 * not carry what identifies a reader: account ids, emails, names, sign-in
 * tokens or push tokens. A log line still has to say WHICH reader it is about,
 * so that one reader's lines can be followed — `userRef` gives that.
 */

const crypto = require('crypto');

/**
 * A short tag that is always the same for the same user and does not reveal
 * the id: `u:3fa9c1d2`. To find one reader's lines, compute the tag from their
 * id (`node -e "console.log(require('./utils/logSafe').userRef('<id>'))"`) and
 * search the logs for it.
 */
function userRef(id) {
    if (id === undefined || id === null || id === '') return 'u:none';
    return 'u:' + crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 8);
}

/** The names of an object's fields, never their values: enough to see what a token carried. */
function fieldNames(value) {
    return value && typeof value === 'object' ? Object.keys(value).join(',') : String(typeof value);
}

/** The tail of a device push token: enough to tell two devices apart, not enough to use. */
function tokenRef(token) {
    const text = String(token || '');
    return text.length > 6 ? `…${text.replace(/\]$/, '').slice(-4)}` : '…';
}

module.exports = { userRef, fieldNames, tokenRef };
