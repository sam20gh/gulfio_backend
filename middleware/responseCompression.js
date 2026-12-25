/**
 * Response compression for the API.
 *
 * Cloud Run does not compress on our behalf, so every JSON response used to
 * go out raw: ~95 KB for a 20-article feed page, ~56 KB for the sources list.
 * Feed payloads are mostly article text and shrink to roughly a third, which
 * matters most on the mobile connections the app is used on.
 *
 * The client picks the encoding via Accept-Encoding (gzip on Android's
 * OkHttp, gzip or brotli on iOS); both are decoded transparently by the
 * platform HTTP stacks, so the app needs no change. Clients that send no
 * Accept-Encoding still get the plain body.
 *
 * Left alone:
 *   - bodies under 1 KB (not worth the CPU or the header overhead)
 *   - already-compressed media (audio, video, images) — by content type
 *   - Server-Sent Events (routes/aiAgent.js): compressing would buffer the
 *     stream and the chat reply would arrive all at once
 */
const compression = require('compression');

function shouldCompress(req, res) {
  const type = String(res.getHeader('Content-Type') || '');
  if (type.includes('text/event-stream')) return false;
  return compression.filter(req, res);
}

function responseCompression() {
  return compression({ threshold: 1024, filter: shouldCompress });
}

module.exports = { responseCompression, shouldCompress };
