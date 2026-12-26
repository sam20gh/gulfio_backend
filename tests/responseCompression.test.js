/**
 * Response compression tests. Starts a throwaway Express app on a local port
 * with the real middleware — no Mongo, no Redis, no outside network.
 * Run: node tests/responseCompression.test.js
 */

const http = require('http');
const zlib = require('zlib');
const express = require('express');
const { responseCompression, withoutBrotli } = require('../middleware/responseCompression');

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

// A feed-like payload: 20 articles of Farsi text, ~90 KB.
const paragraph = 'خبرگزاری‌ها گزارش دادند که مذاکرات تازه‌ای در منطقه خلیج فارس آغاز شده است و انتظار می‌رود ادامه یابد. ';
const feed = Array.from({ length: 20 }, (_, i) => ({
  _id: `id-${i}`,
  title: `عنوان خبر شماره ${i}`,
  content: `${i} ${paragraph.repeat(24)}`,
  language: 'farsi',
}));
const feedJson = JSON.stringify(feed);
const audio = Buffer.alloc(8192, 7);

const app = express();
app.use(responseCompression());
app.get('/feed', (req, res) => res.json(feed));
app.get('/small', (req, res) => res.json({ ok: true }));
app.get('/audio', (req, res) => res.set('Content-Type', 'audio/mpeg').send(audio));
app.get('/no-transform', (req, res) => res.set('Cache-Control', 'no-transform').json(feed));
app.get('/sse', (req, res) => {
  // Same headers as routes/aiAgent.js, minus no-transform so the
  // event-stream check itself is what is being tested.
  res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.flushHeaders();
  res.write(`event: first\ndata: ${'x'.repeat(4096)}\n\n`);
  setTimeout(() => {
    res.write('event: second\ndata: {}\n\n');
    res.end();
  }, 300);
});

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      let firstChunkAt = null;
      res.on('data', (c) => {
        if (firstChunkAt === null) firstChunkAt = Date.now() - started;
        chunks.push(c);
      });
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          firstChunkAt,
          endedAt: Date.now() - started,
        })
      );
    });
    req.on('error', reject);
  });
}

const server = app.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  try {
    console.log('large JSON');
    {
      const r = await request(port, '/feed', { 'Accept-Encoding': 'gzip' });
      assert(r.headers['content-encoding'] === 'gzip', 'gzip when the client asks for gzip (Android / OkHttp)');
      assert(zlib.gunzipSync(r.body).toString() === feedJson, '…and it decodes to the exact original body');
      assert(r.body.length < feedJson.length / 3, `…at under a third of the size (${Buffer.byteLength(feedJson)} → ${r.body.length} bytes)`);
      assert(/accept-encoding/i.test(r.headers.vary || ''), '…with Vary: Accept-Encoding so caches keep the variants apart');
    }
    {
      // The header the Android app sets itself; React Native then decodes
      // gzip but not brotli, so brotli here means an unreadable response.
      const r = await request(port, '/feed', { 'Accept-Encoding': 'gzip, deflate, br' });
      assert(r.headers['content-encoding'] === 'gzip', 'gzip, not brotli, when the client offers "gzip, deflate, br" (the app on Android)');
      assert(zlib.gunzipSync(r.body).toString() === feedJson, '…and it decodes to the exact original body');
    }
    for (const offered of ['br', 'br;q=1.0, gzip;q=0.5', 'BR, gzip', '*', 'br, *', 'gzip, deflate, br, zstd']) {
      const r = await request(port, '/feed', { 'Accept-Encoding': offered });
      const enc = r.headers['content-encoding'];
      const body = enc === 'gzip' ? zlib.gunzipSync(r.body).toString() : r.body.toString();
      assert(enc !== 'br' && (enc === 'gzip' || enc === undefined) && body === feedJson, `never brotli for "${offered}" (sent ${enc || 'plain'})`);
    }
    {
      const r = await request(port, '/feed', { 'Accept-Encoding': 'br' });
      assert(!r.headers['content-encoding'], 'a brotli-only client gets the plain body');
    }
    {
      const r = await request(port, '/feed');
      assert(!r.headers['content-encoding'] && r.body.toString() === feedJson, 'plain body when the client sends no Accept-Encoding');
    }
    {
      const r = await request(port, '/feed', { 'Accept-Encoding': 'identity' });
      assert(!r.headers['content-encoding'] && r.body.toString() === feedJson, 'plain body when the client asks for identity');
    }

    console.log('withoutBrotli');
    {
      assert(withoutBrotli('gzip, deflate, br') === 'gzip, deflate', 'drops br from a list');
      assert(withoutBrotli('br') === '', 'br alone leaves nothing');
      assert(withoutBrotli('gzip;q=0.8, br;q=1') === 'gzip;q=0.8', 'keeps the other entries and their weights');
      assert(withoutBrotli('*') === 'gzip', 'a wildcard becomes gzip');
      assert(withoutBrotli('gzip;q=0.5, *') === 'gzip;q=0.5', 'a wildcard next to gzip adds nothing');
      assert(withoutBrotli('*;q=0') === '', 'a refused wildcard stays refused');
      assert(withoutBrotli('identity') === 'identity' && withoutBrotli('gzip') === 'gzip', 'values without br are unchanged');
      assert(withoutBrotli(undefined) === undefined, 'a missing header stays missing');
    }

    console.log('conditional requests');
    {
      const first = await request(port, '/feed', { 'Accept-Encoding': 'gzip' });
      assert(Boolean(first.headers.etag), 'compressed responses still carry an ETag');
      const again = await request(port, '/feed', { 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag });
      assert(again.status === 304 && again.body.length === 0, 'a matching If-None-Match still gets 304 with no body');
    }

    console.log('left alone');
    {
      const r = await request(port, '/small', { 'Accept-Encoding': 'gzip' });
      assert(!r.headers['content-encoding'] && r.body.toString() === '{"ok":true}', 'bodies under 1 KB');
    }
    {
      const r = await request(port, '/audio', { 'Accept-Encoding': 'gzip' });
      assert(!r.headers['content-encoding'] && r.body.equals(audio), 'audio (already compressed media)');
    }
    {
      const r = await request(port, '/no-transform', { 'Accept-Encoding': 'gzip' });
      assert(!r.headers['content-encoding'], 'responses marked Cache-Control: no-transform');
    }

    console.log('server-sent events');
    {
      const r = await request(port, '/sse', { 'Accept-Encoding': 'gzip' });
      assert(!r.headers['content-encoding'], 'an event stream is not compressed');
      assert(r.body.toString().includes('event: first') && r.body.toString().includes('event: second'), '…and arrives intact');
      assert(r.firstChunkAt !== null && r.endedAt - r.firstChunkAt >= 200, `…with the first event delivered before the stream ends (first at ${r.firstChunkAt} ms, end at ${r.endedAt} ms)`);
    }
  } catch (e) {
    failed++;
    console.error('  ✗ unexpected error:', e);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed === 0 ? 0 : 1);
});
