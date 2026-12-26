/**
 * Response compression for the API.
 *
 * Cloud Run does not compress on our behalf, so every JSON response used to
 * go out raw: ~95 KB for a 20-article feed page, ~56 KB for the sources list.
 * Feed payloads are mostly article text and shrink to roughly a third, which
 * matters most on the mobile connections the app is used on.
 *
 * Only gzip (or deflate) is ever sent — never brotli. The Android app sets
 * `Accept-Encoding: gzip, deflate, br` itself on some requests, and when an
 * app sets that header React Native's Android networking decodes gzip but
 * hands brotli to JavaScript as raw bytes: the response parses as garbage.
 * (That broke feed page 2 and the other axios-client calls on Android while
 * brotli was on.) Installed app versions keep sending the header, so the
 * server must not act on the `br` in it. gzip is decoded everywhere: OkHttp
 * and React Native on Android, NSURLSession on iOS, browsers.
 *
 * Clients that send no Accept-Encoding still get the plain body.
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

/**
 * An Accept-Encoding value with brotli taken out, so the compression
 * library's negotiation can only land on gzip, deflate or identity.
 * `*` ("anything") would also be answered with brotli, so it becomes gzip.
 */
function withoutBrotli(acceptEncoding) {
  if (typeof acceptEncoding !== 'string') return acceptEncoding;
  const tokens = acceptEncoding.split(',').map((t) => t.trim()).filter(Boolean);
  const name = (t) => t.split(';')[0].trim().toLowerCase();
  const kept = tokens.filter((t) => name(t) !== 'br' && name(t) !== '*');
  const wildcard = tokens.find((t) => name(t) === '*');
  if (wildcard && !/;\s*q=0(\.0*)?\s*$/i.test(wildcard) && !kept.some((t) => name(t) === 'gzip')) {
    kept.push('gzip');
  }
  return kept.join(', ');
}

function responseCompression() {
  const compress = compression({ threshold: 1024, filter: shouldCompress });
  return (req, res, next) => {
    const offered = req.headers['accept-encoding'];
    if (offered !== undefined) req.headers['accept-encoding'] = withoutBrotli(offered);
    compress(req, res, next);
  };
}

module.exports = { responseCompression, shouldCompress, withoutBrotli };
