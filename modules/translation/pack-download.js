/**
 * Language pack download — a plain HTTPS GET of one pack file.
 *
 * Sends no case data and no identifiers: no cookies, no query string, no
 * licence key, no version, a generic User-Agent. Follows redirects (GitHub
 * release assets redirect to their storage host), only over https. The file
 * is written to <dest> (a .part file); the Pack Manager then puts it through
 * the same checks as a pack installed from a file.
 *
 * Network errors keep their Node error code (ENOTFOUND, ECONNREFUSED, …) so
 * the Pack Manager can show the "Install from file" hint.
 */
'use strict';

const USER_AGENT = 'VIPER-language-packs';
const MAX_REDIRECTS = 6;
const IDLE_TIMEOUT_MS = 60 * 1000;

function makeDownloader(deps) {
    const d = deps || {};
    const https = d.https || require('https');
    const fs = d.fs || require('fs');

    function err(message, code) { const e = new Error(message); e.code = code; return e; }

    return function download(url, dest, opts) {
        const o = opts || {};
        const maxBytes = o.maxBytes || Infinity;
        return new Promise((resolve, reject) => {
            let settled = false;
            let req = null;
            const finish = (e) => {
                if (settled) return;
                settled = true;
                if (o.signal && onAbort) o.signal.removeEventListener('abort', onAbort);
                if (e) reject(e); else resolve();
            };
            const onAbort = () => {
                try { if (req) req.destroy(err('Download cancelled', 'CANCELLED')); } catch (_) {}
                finish(err('Download cancelled', 'CANCELLED'));
            };
            if (o.signal) {
                if (o.signal.aborted) return finish(err('Download cancelled', 'CANCELLED'));
                o.signal.addEventListener('abort', onAbort);
            }

            const get = (u, hops) => {
                let parsed;
                try { parsed = new URL(u); } catch (_) { return finish(err('Bad download address', 'FAILED')); }
                if (parsed.protocol !== 'https:') return finish(err('Refusing a non-https download address', 'FAILED'));
                req = https.get(u, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/octet-stream' } }, (res) => {
                    const sc = res.statusCode || 0;
                    if (sc >= 300 && sc < 400 && res.headers.location) {
                        res.resume();
                        if (hops >= MAX_REDIRECTS) return finish(err('Too many redirects', 'FAILED'));
                        let next;
                        try { next = new URL(res.headers.location, u).toString(); } catch (_) { return finish(err('Bad redirect', 'FAILED')); }
                        return get(next, hops + 1);
                    }
                    if (sc !== 200) {
                        res.resume();
                        return finish(err('The server answered HTTP ' + sc + (sc === 404 ? ' (pack not published yet)' : ''), 'HTTP_' + sc));
                    }
                    const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
                    if (total && total > maxBytes) { res.resume(); return finish(err('The file on the server is larger than expected', 'TOO_LARGE')); }
                    const ws = fs.createWriteStream(dest);
                    let got = 0;
                    res.on('data', (c) => {
                        got += c.length;
                        if (got > maxBytes) { res.destroy(); ws.destroy(); return finish(err('The file on the server is larger than expected', 'TOO_LARGE')); }
                        if (typeof o.onProgress === 'function') { try { o.onProgress({ received: got, total }); } catch (_) {} }
                    });
                    res.on('error', (e) => { ws.destroy(); finish(e); });
                    ws.on('error', (e) => finish(e));
                    ws.on('finish', () => finish(null));
                    res.pipe(ws);
                });
                req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(err('The download timed out', 'ETIMEDOUT')));
                req.on('error', (e) => finish(e));
            };
            get(url, 0);
        });
    };
}

module.exports = { makeDownloader, USER_AGENT };
