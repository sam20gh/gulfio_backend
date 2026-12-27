/**
 * Personal details must stay out of the logs (no Mongo, no network).
 * Run: node tests/logSafe.test.js
 */

const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');

process.env.SUPABASE_JWT_SECRET = 'test-secret';
process.env.SUPABASE_JWT_ISSUER = 'https://example.test/auth/v1';
process.env.ADMIN_API_KEY = 'test-admin-key';

const { userRef, fieldNames, tokenRef } = require('../utils/logSafe');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) {
    passed++;
    console.log('  ✓', msg);
  } else {
    failed++;
    console.error('  ✗', msg);
  }
}

/** Run fn with console output captured; returns everything it printed as one string. */
async function capture(fn) {
  const lines = [];
  const names = ['log', 'info', 'warn', 'error'];
  const saved = names.map((n) => console[n]);
  const render = (a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack : JSON.stringify(a));
  names.forEach((n) => {
    console[n] = (...args) => lines.push(args.map(render).join(' '));
  });
  try {
    await fn();
  } finally {
    names.forEach((n, i) => {
      console[n] = saved[i];
    });
  }
  return lines.join('\n');
}

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

const READER = {
  sub: '3d2e9f10-aaaa-4bbb-8ccc-1234567890ab',
  email: 'reader@example.test',
  name: 'Sample Reader',
  phone: '+10000000000',
  session_id: 'session-abc-123',
  user_metadata: { full_name: 'Sample Reader' },
};
const PRIVATE = [READER.sub, READER.email, READER.name, READER.phone, READER.session_id, READER.sub.slice(0, 8)];
const leaks = (text) => PRIVATE.filter((value) => text.includes(value));

(async () => {
  console.log('\nlog stand-ins');
  {
    const tag = userRef(READER.sub);
    assert(/^u:[0-9a-f]{8}$/.test(tag), 'a user tag is "u:" and eight hex characters');
    assert(tag === userRef(READER.sub), 'the same user always gets the same tag');
    assert(tag !== userRef('3d2e9f10-aaaa-4bbb-8ccc-1234567890ac'), 'different users get different tags');
    assert(!READER.sub.includes(tag.slice(2)), 'the tag is not a piece of the id');
    assert(userRef(undefined) === 'u:none' && userRef(null) === 'u:none' && userRef('') === 'u:none', 'a missing id is tagged "u:none"');
    assert(/^u:[0-9a-f]{8}$/.test(userRef({ toString: () => '65f000000000000000000001' })), 'an object id is accepted');
    assert(fieldNames(READER) === 'sub,email,name,phone,session_id,user_metadata', 'field names are listed without values');
    assert(fieldNames(undefined) === 'undefined' && fieldNames('x') === 'string', 'a non-object is described by its type');
    const push = 'ExponentPushToken[AbCdEfGhIjKlMnOpQrStUv]';
    assert(tokenRef(push) === '…StUv', 'a push token is shown by its last four characters');
    assert(tokenRef('') === '…' && tokenRef(undefined) === '…', 'a missing push token is shown as "…"');
  }

  console.log('\nauth middleware');
  {
    const auth = require('../middleware/auth');
    const token = jwt.sign(READER, process.env.SUPABASE_JWT_SECRET, { algorithm: 'HS256', issuer: process.env.SUPABASE_JWT_ISSUER });
    const req = { headers: { authorization: `Bearer ${token}` } };
    let nexted = false;
    const printed = await capture(() => auth(req, fakeRes(), () => { nexted = true; }));
    assert(nexted && req.user && req.user.sub === READER.sub, 'a valid token still signs the request in');
    assert(printed === '', 'a successful sign-in check prints nothing');

    const res = fakeRes();
    const missing = await capture(() => auth({ headers: {} }, res, () => {}));
    assert(res.statusCode === 401 && /No token/.test(missing), 'a request with no token is still refused and logged');

    const adminReq = { headers: { 'x-api-key': 'test-admin-key' } };
    let adminNext = false;
    const adminPrinted = await capture(() => auth(adminReq, fakeRes(), () => { adminNext = true; }));
    assert(adminNext && adminPrinted === '', 'the admin key still passes, and prints nothing');
  }

  console.log('\nensureMongoUser middleware');
  {
    // Stand in for the User model: no database in this test.
    const userModelPath = require.resolve('../models/User');
    const store = { found: null, created: null, failWith: null };
    const lean = (value) => ({ lean: async () => value });
    require.cache[userModelPath] = {
      id: userModelPath,
      filename: userModelPath,
      loaded: true,
      exports: {
        findOne: () => {
          if (store.failWith) throw store.failWith;
          return lean(store.found);
        },
        create: async (data) => {
          store.created = { _id: '65f000000000000000000001', ...data };
          return store.created;
        },
        findById: () => lean(store.created),
      },
    };
    delete require.cache[require.resolve('../middleware/ensureMongoUser')];
    const ensureMongoUser = require('../middleware/ensureMongoUser');

    store.found = { _id: '65f000000000000000000002', supabase_id: READER.sub, language: 'farsi', city: 'Dubai' };
    let req = { user: { ...READER } };
    let nexted = false;
    let printed = await capture(() => ensureMongoUser(req, fakeRes(), () => { nexted = true; }));
    assert(nexted && req.mongoUser === store.found, 'a known reader is attached to the request');
    assert(printed === '', 'a known reader prints nothing');

    store.found = null;
    req = { user: { ...READER } };
    nexted = false;
    printed = await capture(() => ensureMongoUser(req, fakeRes(), () => { nexted = true; }));
    assert(nexted && store.created && store.created.email === READER.email, 'a new reader is still created with their details');
    assert(printed.includes(userRef(READER.sub)), 'creating a reader is logged with their tag');
    assert(leaks(printed).length === 0, 'creating a reader logs none of their details');

    store.failWith = new Error('database unavailable');
    const res = fakeRes();
    printed = await capture(() => ensureMongoUser({ user: { ...READER } }, res, () => {}));
    assert(res.statusCode === 500, 'a database failure still answers 500');
    assert(/database unavailable/.test(printed) && printed.includes(userRef(READER.sub)), 'the failure is logged with the reader tag');
    assert(leaks(printed).length === 0, 'the failure logs none of the reader\'s details');
    store.failWith = null;

    const noId = fakeRes();
    printed = await capture(() => ensureMongoUser({ user: { email: READER.email, name: READER.name } }, noId, () => {}));
    assert(noId.statusCode === 400 && /email,name/.test(printed), 'a token with no id is refused, logging field names');
    assert(leaks(printed).length === 0, 'a token with no id logs none of its values');
  }

  console.log('\nsource guard');
  {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const files = ['middleware/auth.js', 'middleware/ensureMongoUser.js', 'routes/debug.js'];
    const banned = /console\.\w+\([^;]*JSON\.stringify\(req\.(user|headers|body)/;
    assert(files.every((f) => !banned.test(read(f))), 'the sign-in middlewares and debug route never print the token, headers or body');
    assert(!/console\.\w+\([^;]*\.sub\b/.test(read('middleware/auth.js')), 'the auth middleware never prints the user id');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('FATAL', err);
  process.exit(2);
});
