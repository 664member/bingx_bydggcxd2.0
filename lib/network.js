// Installs a single catch-all route that serves everything from local fixtures
// or the recorded HAR. Nothing is allowed to reach the real network.
const { isApiRequest, jsonHeaders } = require('./api-fixtures');

function isHttp(url) {
    return /^https?:\/\//i.test(url);
}

async function fulfillCorsPreflight(route, request) {
    const requestedHeaders = request.headers()['access-control-request-headers'] || '*';
    await route.fulfill({
        status: 204,
        headers: {
            'access-control-allow-origin': 'https://bingx.com',
            'access-control-allow-credentials': 'true',
            'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
            'access-control-allow-headers': requestedHeaders,
            'access-control-max-age': '86400',
        },
    });
}

function installOfflineRoutes(context, options) {
    const { har, fixtures, fontAssets, log = [] } = options;

    return context.route('**/*', async (route) => {
        const request = route.request();
        const url = request.url();
        const method = request.method();

        if (!isHttp(url)) {
            log.push({ kind: 'non-http', method, url });
            await route.abort().catch(() => {});
            return;
        }

        if (method === 'OPTIONS') {
            log.push({ kind: 'preflight', method, url });
            await fulfillCorsPreflight(route, request).catch(() => {});
            return;
        }

        const fixture = fixtures.match(url, method);
        if (fixture) {
            log.push({ kind: 'fixture', method, url });
            await route.fulfill(fixture).catch(() => {});
            return;
        }

        const font = fontAssets && fontAssets.match(url);
        if (font) {
            log.push({ kind: 'font', method, url });
            await route.fulfill(font).catch(() => {});
            return;
        }

        const record = har.find(url, method);
        if (record) {
            log.push({ kind: 'har', method, url });
            await har.fulfill(route, record).catch(async () => {
                log.push({ kind: 'har-error', method, url });
                await route.abort().catch(() => {});
            });
            return;
        }

        let parsed;
        try { parsed = new URL(url); } catch { parsed = null; }
        if (
            method === 'GET' &&
            parsed &&
            parsed.hostname === 'static-app.bb-os.com' &&
            /^\/fe-common\/svgAssets\/[a-z0-9_-]+\.svg$/i.test(parsed.pathname)
        ) {
            // Toolbar-only SVGs can be requested lazily after the modal opens.
            // They are outside the poster; a tiny local placeholder keeps the
            // renderer deterministic and avoids even attempted external loads.
            log.push({ kind: 'fixture', method, url });
            await route.fulfill({
                status: 200,
                contentType: 'image/svg+xml',
                body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"></svg>',
            }).catch(() => {});
            return;
        }

        if (isApiRequest(url)) {
            // Uncaptured API calls must not leak to the real server. A benign
            // empty envelope keeps most callers from crashing.
            log.push({ kind: 'api-fallback', method, url });
            await route.fulfill({
                status: 200,
                headers: jsonHeaders(),
                body: JSON.stringify({ code: 0, msg: '', data: null, timestamp: Date.now() }),
            }).catch(() => {});
            return;
        }

        log.push({ kind: 'blocked', method, url });
        await route.abort().catch(() => {});
    });
}

module.exports = { installOfflineRoutes };
