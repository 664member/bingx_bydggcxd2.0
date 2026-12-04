// Deterministic API fixtures for the offline renderer.
//
// The page only trusts what the API returns, so these responses fully define the
// local "authorized" state. check-session always returns a future token expiry,
// which keeps the client-side expiry detector from ever logging us out.
const fs = require('fs');
const path = require('path');

const FIXTURES_DIR = path.join(__dirname, '..', 'fixtures');
const DEFAULT_TOKEN_LIFETIME_MS = 5 * 24 * 60 * 60 * 1000; // mirrors the site's 5-day token

const cache = new Map();

function readFixture(name) {
    if (!cache.has(name)) {
        cache.set(name, JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')));
    }
    // Deep clone so callers can mutate without poisoning the cache.
    return JSON.parse(JSON.stringify(cache.get(name)));
}

function jsonHeaders() {
    return {
        'content-type': 'application/json; charset=utf-8',
        'access-control-allow-origin': 'https://bingx.com',
        'access-control-allow-credentials': 'true',
        'cache-control': 'no-store',
        'timing-allow-origin': '*',
    };
}

const SPECS = {
    '/api/user-service/v3/check-session': {
        method: 'GET',
        build: ({ now, tokenExpireAt }) => ({
            code: 0,
            timestamp: now,
            data: { tokenExpireAt },
        }),
    },
    '/api/user-service/v1/permission/info': {
        method: 'GET',
        build: ({ permission }) => permission,
    },
    '/api/user-service/v1/user/personal/information': {
        method: 'GET',
        build: ({ personalInformation }) => personalInformation,
    },
    '/api/swap/v1/proxy/account/positions/complex/get': {
        method: 'GET',
        build: ({ positions }) => positions,
    },
    '/api/swap/v1/proxy/accounts/info/new/get': {
        method: 'GET',
        build: ({ accountInfo }) => accountInfo,
    },
    '/api/swap/v1/proxy/trading/strategy/get': {
        method: 'GET',
        build: ({ strategy }) => strategy,
    },
    '/api/swap/v2/proxy/account/preference/get': {
        method: 'GET',
        build: ({ preference }) => preference,
    },
    '/api/asset-manager/v1/assets/balance': {
        method: 'GET',
        build: ({ balance }) => balance,
    },
};

function normalizePathname(pathname) {
    const trimmed = String(pathname || '/').replace(/\/+$/, '');
    return trimmed || '/';
}

function createApiFixtures(options = {}) {
    const lifetimeMs = options.tokenLifetimeMs || DEFAULT_TOKEN_LIFETIME_MS;

    const staticBodies = {
        permission: options.permission || readFixture('permission.json'),
        personalInformation: options.personalInformation || readFixture('personal-information.json'),
        positions: options.positions || readFixture('positions.json'),
        accountInfo: options.accountInfo || readFixture('account-info.json'),
        strategy: options.strategy || readFixture('strategy.json'),
        preference: options.preference || readFixture('preference.json'),
        balance: options.balance || readFixture('balance.json'),
    };

    return {
        tokenLifetimeMs: lifetimeMs,
        tokenExpireAt(now = Date.now()) {
            return now + lifetimeMs;
        },
        // Returns { status, headers, body } or null when the URL is not mocked.
        match(rawUrl, rawMethod = 'GET') {
            let parsed;
            try { parsed = new URL(rawUrl); } catch { return null; }
            const spec = SPECS[normalizePathname(parsed.pathname)];
            if (!spec) return null;
            if (spec.method && spec.method !== String(rawMethod).toUpperCase()) return null;

            const now = Date.now();
            const payload = spec.build({
                now,
                tokenExpireAt: now + lifetimeMs,
                ...staticBodies,
            });
            return {
                status: 200,
                headers: jsonHeaders(),
                body: JSON.stringify(payload),
            };
        },
        // Exposed for diagnostics / tests.
        paths: Object.keys(SPECS),
        bodies: staticBodies,
    };
}

function isApiRequest(rawUrl) {
    let parsed;
    try { parsed = new URL(rawUrl); } catch { return false; }
    return /^api[-.]/.test(parsed.hostname)
        || parsed.pathname.startsWith('/api/')
        || parsed.pathname.includes('/api/');
}

module.exports = { createApiFixtures, isApiRequest, jsonHeaders, DEFAULT_TOKEN_LIFETIME_MS };
