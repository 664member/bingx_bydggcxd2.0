// Indexes a Playwright HAR file so responses can be served deterministically
// from disk instead of hitting the real network.
const fs = require('fs');

// Headers that must not be copied from the recorded response:
// - the body we serve is already decoded, so length/encoding are wrong
// - set-cookie would overwrite the locally revived auth cookies
const STRIPPED_HEADERS = new Set([
    'content-length',
    'content-encoding',
    'transfer-encoding',
    'connection',
    'keep-alive',
    'set-cookie',
]);

function safeUrl(raw) {
    try { return new URL(raw); } catch { return null; }
}

function headerMap(headers) {
    const out = {};
    for (const header of headers || []) {
        if (!header || !header.name) continue;
        const name = String(header.name).toLowerCase();
        if (STRIPPED_HEADERS.has(name)) continue;
        out[name] = String(header.value);
    }
    return out;
}

function decodeBody(content) {
    if (!content || content.text == null || content.text === '') return Buffer.alloc(0);
    if (content.encoding === 'base64') return Buffer.from(content.text, 'base64');
    return Buffer.from(content.text, 'utf8');
}

class HarIndex {
    constructor(harPath) {
        const har = JSON.parse(fs.readFileSync(harPath, 'utf8'));
        this.harPath = harPath;
        this.urls = new Set();
        this.byExact = new Map();   // "METHOD url"
        this.byPath = new Map();    // "METHOD pathname"

        for (const entry of har.log.entries) {
            const request = entry.request || {};
            const response = entry.response || {};
            const url = request.url || '';
            const method = (request.method || 'GET').toUpperCase();
            if (!url || response.status === -1 || response.status === 0) continue;

            const parsed = safeUrl(url);
            if (!parsed) continue;

            const content = response.content || {};
            const length = (content.text || '').length || Number(content.size) || 0;
            const record = { method, url, entry, length };

            this.urls.add(url);
            this._keepLargest(this.byExact, `${method} ${url}`, record);
            this._keepLargest(this.byPath, `${method} ${parsed.pathname}`, record);
        }
    }

    _keepLargest(map, key, record) {
        const current = map.get(key);
        if (!current || record.length > current.length) map.set(key, record);
    }

    find(rawUrl, rawMethod = 'GET') {
        const method = String(rawMethod).toUpperCase();
        const parsed = safeUrl(rawUrl);
        if (!parsed) return null;

        return this.byExact.get(`${method} ${rawUrl}`)
            || this.byPath.get(`${method} ${parsed.pathname}`)
            || null;
    }

    fulfill(route, record) {
        const response = record.entry.response;
        const status = response.status;
        const headers = headerMap(response.headers);
        if (!headers['content-type'] && response.content && response.content.mimeType) {
            headers['content-type'] = response.content.mimeType;
        }
        if (!headers['access-control-allow-origin']) {
            // Static assets under bin.bb-os.com are normally CORS-enabled.
            headers['access-control-allow-origin'] = '*';
        }

        const body = decodeBody(response.content);
        const options = { status, headers };
        if (status !== 204 && status !== 304) options.body = body;
        return route.fulfill(options);
    }
}

module.exports = { HarIndex, headerMap, decodeBody, STRIPPED_HEADERS };
