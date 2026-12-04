// Builds a Playwright storage state whose "logged in" markers are always valid.
//
// The client decides isLogin from the presence of the user_token/uid cookies and
// keeps the session alive based on the tokenExpiredAt cookie + check-session.
// We therefore regenerate those values on every run instead of trusting the
// (by now expired) values captured in secrets/auth.json.
const fs = require('fs');

const DEFAULT_TOKEN_LIFETIME_MS = 5 * 24 * 60 * 60 * 1000;
const AUTH_DOMAIN = '.bingx.com';
const AUTH_ORIGIN = 'https://bingx.com';

function base64url(value) {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
    return buffer.toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

// The token is never verified client-side (it is only read from a cookie and
// copied into an Authorization header), so a structurally valid placeholder is
// enough and no real token has to be stored in the repository.
function syntheticToken(identity, expireAtMs) {
    const header = base64url(JSON.stringify({ alg: 'HS512', typ: 'JWT' }));
    const payload = base64url(JSON.stringify({
        sub: String(identity.uid || ''),
        exp: Math.floor(expireAtMs / 1000),
        jti: 'offline-local-session',
    }));
    return `${header}.${payload}.offline-local-signature`;
}

function cookieKey(cookie) {
    return `${cookie.name}|${cookie.domain || ''}|${cookie.path || '/'}`;
}

function upsertCookie(cookies, cookie) {
    const key = cookieKey(cookie);
    const index = cookies.findIndex((item) => cookieKey(item) === key);
    if (index >= 0) cookies[index] = cookie;
    else cookies.push(cookie);
}

function ensureOrigin(origins, originName) {
    let origin = origins.find((item) => item.origin === originName);
    if (!origin) {
        origin = { origin: originName, localStorage: [] };
        origins.push(origin);
    }
    if (!origin.localStorage) origin.localStorage = [];
    return origin;
}

function setLocalStorage(origin, name, value) {
    const index = origin.localStorage.findIndex((item) => item.name === name);
    const item = { name, value: String(value) };
    if (index >= 0) origin.localStorage[index] = item;
    else origin.localStorage.push(item);
}

function loadBaseState(authPath) {
    if (authPath && fs.existsSync(authPath)) {
        try {
            const state = JSON.parse(fs.readFileSync(authPath, 'utf8'));
            return {
                cookies: Array.isArray(state.cookies) ? state.cookies : [],
                origins: Array.isArray(state.origins) ? state.origins : [],
            };
        } catch {
            // fall through to a minimal state
        }
    }
    return { cookies: [], origins: [] };
}

function buildAuthState(options = {}) {
    const identity = options.identity;
    if (!identity || !identity.uid) throw new Error('buildAuthState: identity.uid is required');

    const now = options.now || Date.now();
    const lifetimeMs = options.tokenLifetimeMs || DEFAULT_TOKEN_LIFETIME_MS;
    const tokenExpireAt = now + lifetimeMs;
    const expires = Math.floor(tokenExpireAt / 1000); // cookie expires are in seconds
    const state = loadBaseState(options.authPath);

    const authCookies = [
        { name: 'user_token', value: syntheticToken(identity, tokenExpireAt) },
        { name: 'uid', value: String(identity.uid) },
        { name: 'tokenExpiredAt', value: String(tokenExpireAt) },
        { name: 'lastCheckSessionAt', value: String(now) },
        { name: 'sync_api_success', value: 'SUCCESS' },
        { name: 'AF_SYNC', value: String(now) },
        { name: 'device_level', value: 'high' },
    ];

    for (const cookie of authCookies) {
        upsertCookie(state.cookies, {
            name: cookie.name,
            value: cookie.value,
            domain: AUTH_DOMAIN,
            path: '/',
            expires,
            httpOnly: false, // must stay readable from document.cookie
            secure: true,
            sameSite: 'Lax',
        });
    }

    // Keep the UI in Russian and in demo mode, which matches the recorded data.
    if (!state.cookies.some((cookie) => cookie.name === 'locale' && cookie.domain === AUTH_DOMAIN)) {
        upsertCookie(state.cookies, {
            name: 'locale',
            value: 'ru',
            domain: AUTH_DOMAIN,
            path: '/',
            expires,
            httpOnly: false,
            secure: false,
            sameSite: 'Lax',
        });
    }

    const origin = ensureOrigin(state.origins, AUTH_ORIGIN);
    setLocalStorage(origin, 'login_session_id', JSON.stringify(identity.loginSessionId || ''));
    setLocalStorage(origin, 'AF_SESSION', String(now));
    setLocalStorage(origin, 'swap_trading_mode', JSON.stringify('demo'));

    return { state, tokenExpireAt, lifetimeMs, now };
}

module.exports = {
    buildAuthState,
    syntheticToken,
    DEFAULT_TOKEN_LIFETIME_MS,
    AUTH_DOMAIN,
    AUTH_ORIGIN,
};
