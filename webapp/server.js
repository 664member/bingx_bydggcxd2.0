// Small dependency-free web UI/API for generating posters. Bind to localhost by
// default and put a TLS reverse proxy in front when deploying publicly.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizePosition } = require('../lib/position');
const { generateShareImage, closeRenderer } = require('../scripts/replay-fully-offline-v2');
const { BackgroundLibrary } = require('../lib/backgrounds');
const { TelegramApi } = require('../lib/telegram-api');
const { AdminStore } = require('../lib/admin-store');
const { ProfileStore } = require('../lib/poster-profiles');
const { resolveImageSource, saveImageBuffer, toStoredPath } = require('../lib/image-assets');

const ROOT = path.resolve(__dirname, '..');
const localConfigPath = path.join(ROOT, 'config', 'webapp.json');
const exampleConfigPath = path.join(ROOT, 'config', 'webapp.example.json');
const config = JSON.parse(fs.readFileSync(
    fs.existsSync(localConfigPath) ? localConfigPath : exampleConfigPath,
    'utf8',
));
const PORT = Number(process.env.WEBAPP_PORT || config.port || 3001);
const HOST = process.env.WEBAPP_HOST || config.host || '127.0.0.1';
const MAX_BODY = 24 * 1024 * 1024;
const identity = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'identity.json'), 'utf8'));
const botConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'telegram.json'), 'utf8'));
const botToken = process.env.TELEGRAM_BOT_TOKEN || botConfig.token;
const telegram = new TelegramApi(botToken);
const admins = new AdminStore({
    file: path.join(ROOT, 'data', 'admins.json'),
    ownerId: botConfig.ownerId,
    seed: botConfig.initialAdmins || [],
});
const profiles = new ProfileStore({
    dir: path.join(ROOT, 'data', 'profiles'),
    identity,
});
let busy = false;
const backgrounds = new BackgroundLibrary({
    configPath: path.join(ROOT, 'config', 'backgrounds.json'),
    cacheDir: path.join(ROOT, 'fixtures', 'backgrounds'),
});

function reply(res, status, body, type = 'application/json; charset=utf-8') {
    res.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    });
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > MAX_BODY) {
                reject(new Error('Request too large'));
                req.destroy();
            }
        });
        req.on('end', () => {
            try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid JSON')); }
        });
        req.on('error', reject);
    });
}

function getTelegramUser(req, body = {}) {
    const initData = req.headers['x-telegram-init-data'] || body.initData;
    if (!initData || typeof initData !== 'string') throw Object.assign(new Error('Откройте генератор через кнопку в Telegram.'), { status: 401 });
    const params = new URLSearchParams(initData);
    const receivedHash = params.get('hash');
    const authDate = Number(params.get('auth_date'));
    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash) ||
        !Number.isFinite(authDate) || Date.now() / 1000 - authDate > 86400 || authDate > Date.now() / 1000 + 60) {
        throw Object.assign(new Error('Данные авторизации Telegram устарели. Закройте и снова откройте WebApp.'), { status: 401 });
    }

    const checkString = [...params.entries()]
        .filter(([key]) => key !== 'hash')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expectedHash = crypto.createHmac('sha256', secretKey).update(checkString).digest();
    const actualHash = Buffer.from(receivedHash, 'hex');
    if (actualHash.length !== expectedHash.length || !crypto.timingSafeEqual(actualHash, expectedHash)) {
        throw Object.assign(new Error('Не удалось проверить Telegram-авторизацию.'), { status: 401 });
    }

    let user;
    try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
    if (!user || !Number.isSafeInteger(Number(user.id))) {
        throw Object.assign(new Error('Telegram не передал данные пользователя.'), { status: 401 });
    }
    if (!admins.has(Number(user.id))) {
        throw Object.assign(new Error('У вас нет доступа к генератору.'), { status: 403 });
    }
    return Number(user.id);
}

function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function quickDataFromWebInput(input, options) {
    const backgroundIndex = input.backgroundIndex === 'random' ? null : Number(input.backgroundIndex);
    return {
        symbol: input.symbol,
        side: input.side,
        leverage: input.leverage,
        entryPrice: input.entryPrice,
        lastPrice: input.lastPrice,
        volume: input.volume,
        commission: input.commission,
        duration: input.duration,
        backgroundIndex,
        saveBackground: input.backgroundIndex !== 'random',
        options,
        overrides: {
            title: input.title,
            pnlAsset: input.asset,
            statusText: input.statusText,
            email: input.email,
            referral: input.referral,
            time: input.time,
            language: input.language,
            avatar: input.avatarPath,
            qr: input.qrPath,
        },
    };
}

function saveImageDataUrl(dataUrl, userId, prefix) {
    if (!dataUrl) return null;
    const match = String(dataUrl).match(/^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=\r\n]+)$/i);
    if (!match) throw new Error(`Файл ${prefix === 'avatar' ? 'аватара' : 'QR-кода'} имеет неверный формат.`);
    const saved = saveImageBuffer(Buffer.from(match[1].replace(/\s/g, ''), 'base64'), {
        dir: path.join(ROOT, 'data', 'assets', String(userId)),
        prefix,
    });
    return toStoredPath(saved.file);
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/') {
        return reply(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/app.js') {
        return reply(res, 200, fs.readFileSync(path.join(__dirname, 'app.js')), 'text/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/background') {
        try {
            const kind = url.searchParams.get('kind');
            const rawIndex = url.searchParams.get('index');
            if (!['positive', 'negative'].includes(kind)) {
                return reply(res, 400, JSON.stringify({ error: 'Invalid background kind' }));
            }
            const index = rawIndex === 'random' ? null : Number(rawIndex);
            if (index !== null && (!Number.isInteger(index) || index < 1 || index > 7)) {
                return reply(res, 400, JSON.stringify({ error: 'Background index must be 1–7 or random' }));
            }
            const item = await backgrounds.ensure(kind, index);
            res.writeHead(200, {
                'content-type': 'image/png',
                'cache-control': 'public, max-age=3600',
                'x-content-type-options': 'nosniff',
            });
            return fs.createReadStream(item.file).pipe(res);
        } catch (error) {
            return reply(res, 500, JSON.stringify({ error: error.message || 'Could not load background' }));
        }
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
        try {
            const userId = getTelegramUser(req);
            const profileStore = profiles.get(userId);
            const profile = profileStore.reload();
            return reply(res, 200, JSON.stringify({
                lastPosition: profile.lastPosition,
                defaults: {
                    title: profile.title,
                    asset: profile.pnlAsset,
                    statusText: profile.statusText,
                    email: profile.email,
                    referral: profile.referral,
                    time: profile.time,
                    volume: profile.volume,
                    commission: profile.commission,
                    backgroundIndex: profile.backgroundIndex,
                    language: profile.language,
                    options: profile.options,
                    hasAvatar: Boolean(profile.avatar),
                    hasQr: Boolean(profile.qr),
                },
            }));
        } catch (error) {
            return reply(res, error.status || 401, JSON.stringify({ error: error.message }));
        }
    }
    if (req.method === 'GET' && url.pathname === '/api/asset') {
        try {
            const userId = getTelegramUser(req);
            const field = url.searchParams.get('field');
            if (!['avatar', 'qr'].includes(field)) {
                return reply(res, 400, JSON.stringify({ error: 'Неизвестный тип изображения.' }));
            }
            const profile = profiles.get(userId).get();
            if (!profile[field]) return reply(res, 404, JSON.stringify({ error: 'Изображение не задано.' }));
            const dataUrl = await resolveImageSource(profile[field], {
                cacheDir: path.join(ROOT, 'data', 'assets', String(userId)),
                assetDir: path.join(ROOT, 'data', 'assets', String(userId)),
                prefix: field,
            });
            const match = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/s);
            if (!match) return reply(res, 404, JSON.stringify({ error: 'Не удалось прочитать изображение.' }));
            const image = Buffer.from(match[2], 'base64');
            res.writeHead(200, {
                'content-type': match[1],
                'content-length': image.length,
                'cache-control': 'private, no-store',
                'x-content-type-options': 'nosniff',
            });
            return res.end(image);
        } catch (error) {
            return reply(res, error.status || 400, JSON.stringify({ error: error.message }));
        }
    }
    if (req.method === 'POST' && url.pathname === '/api/generate') {
        let ownsBusy = false;
        try {
            const input = await readBody(req);
            const userId = getTelegramUser(req, input);
            if (busy) return reply(res, 429, JSON.stringify({ error: 'Генератор занят, повторите через несколько секунд.' }));
            busy = true;
            ownsBusy = true;
            const profile = profiles.get(userId);
            const currentProfile = profile.reload();
            const assetDir = path.join(ROOT, 'data', 'assets', String(userId));
            const avatarPath = input.avatarDataUrl
                ? saveImageDataUrl(input.avatarDataUrl, userId, 'avatar')
                : (input.clearAvatar ? null : currentProfile.avatar);
            const qrPath = input.qrDataUrl
                ? saveImageDataUrl(input.qrDataUrl, userId, 'qr')
                : (input.clearQr ? null : currentProfile.qr);
            const avatarDataUrl = avatarPath
                ? await resolveImageSource(avatarPath, { cacheDir: assetDir, assetDir, prefix: 'avatar' })
                : null;
            const qrDataUrl = qrPath
                ? await resolveImageSource(qrPath, { cacheDir: assetDir, assetDir, prefix: 'qr' })
                : null;
            const locale = input.language === 'en' ? 'en' : 'ru';
            const position = normalizePosition({
                symbol: input.symbol,
                side: input.side,
                leverage: input.leverage,
                entryPrice: input.entryPrice,
                lastPrice: input.lastPrice,
                volume: input.volume,
                commission: input.commission,
                duration: input.duration,
                backgroundIndex: input.backgroundIndex === 'random' ? null : input.backgroundIndex,
                typeLabel: input.title || undefined,
                statusText: input.statusText || undefined,
                pnlAsset: input.asset || undefined,
                email: input.email || undefined,
                referral: input.referral || undefined,
                time: input.time || undefined,
                language: locale,
                avatarDataUrl,
                qrDataUrl,
            });
            const result = await generateShareImage({
                position,
                showRoi: input.showRoi !== false,
                showPnl: input.showPnl !== false,
                showPersonalInfo: input.showPersonalInfo !== false,
                showInviteCode: input.showInviteCode !== false,
                showHoldingDuration: input.showHoldingDuration !== false,
                screenshot: false,
                verbose: false,
            });
            let showRoi = input.showRoi !== false;
            let showPnl = input.showPnl !== false;
            if (!showRoi && !showPnl) showRoi = true;
            const options = {
                roi: showRoi,
                pnl: showPnl,
                personal: input.showPersonalInfo !== false,
                ref: input.showInviteCode !== false,
                hold: input.showHoldingDuration !== false,
            };
            const lastInput = {
                ...input,
                avatarPath: input.clearAvatar ? '' : avatarPath,
                qrPath: input.clearQr ? '' : qrPath,
            };
            const lastPosition = quickDataFromWebInput(lastInput, options);
            profile.set({
                volume: position.volume,
                commission: position.commission,
                title: position.typeLabel,
                pnlAsset: position.pnlAsset,
                statusText: position.statusText,
                email: position.email,
                referral: position.referral,
                time: input.time || null,
                backgroundIndex: lastPosition.backgroundIndex,
                language: locale,
                options,
                avatar: avatarPath,
                qr: qrPath,
                lastPosition,
            });
            const caption = [
                `${escapeHtml(position.displaySymbol)} · ${escapeHtml(position.sideText)} · ${escapeHtml(position.leverage)}`,
                `ROI ${escapeHtml(position.roiText)} · PNL ${escapeHtml(position.pnlText)} ${escapeHtml(position.pnlAsset)} (без комиссий)`,
                `Комиссии входа/выхода: ${escapeHtml(position.feesText)} ${escapeHtml(position.pnlAsset)} · оценка после комиссий: ${escapeHtml(position.netPnlText)} ${escapeHtml(position.pnlAsset)}`,
            ].join('\n');
            await telegram.sendDocument(userId, result.png, {
                caption,
                filename: `${position.displaySymbol}-poster.png`,
            });
            const png = fs.readFileSync(result.png);
            res.writeHead(200, {
                'content-type': 'image/png',
                'content-length': png.length,
                'content-disposition': `attachment; filename="${position.displaySymbol}-poster.png"`,
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff',
            });
            return res.end(png);
        } catch (error) {
            return reply(res, error.status || 400, JSON.stringify({ error: error.message || 'Не удалось создать изображение' }));
        } finally {
            if (ownsBusy) busy = false;
        }
    }
    return reply(res, 404, JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, HOST, () => {
    console.log(`Poster WebApp listening on http://${HOST}:${PORT}`);
    console.log(`Public URL: ${process.env.WEBAPP_PUBLIC_URL || config.publicUrl}`);
});

async function shutdown() {
    server.close();
    await closeRenderer();
    process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
