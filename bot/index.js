// Telegram bot: one command (/quick) creates a BingX-style poster.
// Only administrators can use it; admins can promote others.
const fs = require('fs');
const path = require('path');

const { TelegramApi } = require('../lib/telegram-api');
const { AdminStore } = require('../lib/admin-store');
const { normalizePosition, parseNumber } = require('../lib/position');
const { PosterProfile } = require('../lib/poster-profile');
const { ProfileStore } = require('../lib/poster-profiles');
const { resolveImageSource, saveImageBuffer, toStoredPath } = require('../lib/image-assets');
const { generateShareImage, closeRenderer } = require('../scripts/replay-fully-offline-v2');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config', 'telegram.json');
const WEBAPP_CONFIG_PATH = path.join(ROOT, 'config', 'webapp.json');
const WEBAPP_EXAMPLE_CONFIG_PATH = path.join(ROOT, 'config', 'webapp.example.json');
const WEBAPP_CONFIG = fs.existsSync(WEBAPP_CONFIG_PATH)
    ? JSON.parse(fs.readFileSync(WEBAPP_CONFIG_PATH, 'utf8'))
    : (fs.existsSync(WEBAPP_EXAMPLE_CONFIG_PATH)
        ? JSON.parse(fs.readFileSync(WEBAPP_EXAMPLE_CONFIG_PATH, 'utf8'))
        : {});
const WEBAPP_URL = process.env.WEBAPP_PUBLIC_URL !== undefined
    ? process.env.WEBAPP_PUBLIC_URL
    : (WEBAPP_CONFIG.publicUrl || '');
const ADMINS_PATH = path.join(ROOT, 'data', 'admins.json');
const PROFILES_DIR = path.join(ROOT, 'data', 'profiles');
const ASSETS_DIR = path.join(ROOT, 'data', 'assets');
const IDENTITY = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'identity.json'), 'utf8'));

const sessions = new Map();
const queue = createQueue();
const userChains = new Map();
const RESET_VALUES = new Set(['-', 'none', 'null', 'reset', 'default', 'сброс']);
// Telegram rejects messages longer than 4096 characters, so inline image
// sources above this limit must be sent as a file instead.
const MAX_INLINE_IMAGE_SOURCE = 3500;
const MAX_TEXT_SOURCE_BYTES = 2 * 1024 * 1024;

// Updates from the same user are handled in order, so two quick /set calls
// cannot overwrite each other. Different users still run concurrently.
function enqueueUser(userId, task) {
    const id = String(userId || 0);
    const previous = userChains.get(id) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    userChains.set(id, tail);
    tail.then(() => {
        if (userChains.get(id) === tail) userChains.delete(id);
    });
    return run;
}

function assetDirFor(userId) {
    return path.join(ASSETS_DIR, String(userId));
}

// Profile files may contain absolute paths from another machine (for example
// C:\... after moving the project to Linux). Convert them to portable relative
// paths, falling back to a file with the same name in the user's asset folder.
function normalizeStoredAssets(profiles) {
    for (const userId of profiles.list()) {
        const profile = profiles.get(userId);
        const current = profile.get();
        const patch = {};
        for (const field of ['avatar', 'qr']) {
            const value = current[field];
            if (!value || typeof value !== 'string') continue;
            if (/^(data:|https?:)/i.test(value)) continue;
            if (!path.isAbsolute(value)) continue;
            const basename = path.win32.isAbsolute(value) ? path.win32.basename(value) : path.basename(value);
            const inAssetDir = path.join(assetDirFor(userId), basename);
            if (fs.existsSync(inAssetDir)) {
                patch[field] = toStoredPath(inAssetDir);
            } else if (path.isAbsolute(value) && fs.existsSync(value)) {
                patch[field] = toStoredPath(value);
            }
        }
        if (Object.keys(patch).length) profile.set(patch);
    }
}

function createQueue() {
    let tail = Promise.resolve();
    const task = (run) => {
        const result = tail.then(run, run);
        tail = result.catch(() => {});
        return result;
    };
    task.pending = 0;
    const wrapped = (run) => {
        task.pending += 1;
        return task(async () => {
            try { return await run(); }
            finally { task.pending -= 1; }
        });
    };
    wrapped.pending = () => task.pending;
    return wrapped;
}

function key(chatId, userId) {
    return `${chatId}:${userId}`;
}

function loadConfig() {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!config.token) throw new Error('config/telegram.json: token is missing');
    if (!config.ownerId) throw new Error('config/telegram.json: ownerId is missing');
    return config;
}

function esc(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function safeErrorMessage(error, limit = 700) {
    const raw = String(error && error.message ? error.message : error)
        .replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=\s]+/gi, '[изображение скрыто]')
        .replace(/\s+/g, ' ')
        .trim();
    return raw.length > limit ? `${raw.slice(0, limit - 1)}…` : raw;
}

function row(...buttons) {
    return buttons;
}

function btn(text, data) {
    return { text, callback_data: data };
}

function webAppBtn(text) {
    if (/^https:\/\//i.test(WEBAPP_URL)) return { text, web_app: { url: WEBAPP_URL } };
    return null;
}

function tokenize(text) {
    const tokens = [];
    // key="value with spaces" stays one token; standalone quoted values are
    // unquoted so duration and other free-form fields work as before.
    const re = /([a-zA-Zа-яА-Я_]+)=(?:"([^"]*)"|'([^']*)'|(\S+))|"([^"]*)"|'([^']*)'|(\S+)/g;
    let match;
    while ((match = re.exec(text))) {
        if (match[1] !== undefined) {
            tokens.push(`${match[1]}=${match[2] ?? match[3] ?? match[4] ?? ''}`);
        } else {
            tokens.push(match[5] ?? match[6] ?? match[7]);
        }
    }
    return tokens;
}

function mainMenu() {
    const appButton = webAppBtn('🌐 Открыть WebApp');
    return [
        row(btn('ℹ️ Формат /quick', 'menu:help')),
        ...(appButton ? [row(appButton)] : []),
        row(btn('⚙️ Оформление', 'menu:settings')),
        row(btn('🌐 Язык постера', 'menu:language')),
        row(btn('👥 Администраторы', 'menu:admins')),
    ];
}

function welcomeText() {
    return [
        '<b>BingX Poster Bot</b>',
        '',
        'Скриншот создаётся одной командой <code>/quick</code>.',
        'Нажмите «ℹ️ Формат /quick» или отправьте <code>/help</code>.',
        '',
        'Оформление и чекбоксы: <code>/settings</code>.',
        'У каждого пользователя свои настройки.',
    ].join('\n');
}

function quickHelpText() {
    return [
        '<b>Пример команды /quick</b>',
        '<code>/quick BTCUSDT long 10X 58883.3 59235.6 1000 0.05% "0D 4H 35M 5S" 3 title=Perp asset=USDT status=Active email=user@example.com time="2026-12-02 08:11:06" ref=ABC123 locale=en roi=1 pnl=1 personal=1 refshow=1 hold=1</code>',
        '',
        '<b>Формат:</b> <code>/quick SYMBOL SIDE LEVERAGE ENTRY LAST VOLUME COMMISSION DURATION BACKGROUND</code>',
        '',
        '<b>Объём</b> — средства пользователя (маржа) в USDT. По умолчанию <code>1000</code>.',
        '<b>Комиссия</b> — процент за вход и выход от номинала позиции. По умолчанию <code>0.05%</code>.',
        'Комиссию можно указать как <code>0.05%</code> или <code>commission=0.05</code>.',
        'Вместо объёма можно указать маржу: <code>margin=100</code> (то же самое, что объём).',
        '',
        'Обязательные поля: тикер, сторона, плечо (например <code>20X</code>), цена входа, последняя цена, объём, комиссия, длительность и фон (1–7 или <code>random</code>).',
        'Дополнительно: <code>title=Perp asset=USDT status=Active email=user@example.com time="2026-12-02 08:11:06" ref=ABC123</code>, <code>locale=ru|en</code>, <code>roi=1 pnl=1 personal=1 refshow=1 hold=1</code>.',
        'ROI и PNL <b>считаются автоматически</b> как нереализованные показатели BingX, без вычета комиссий. Комиссии за вход и выход показываются отдельно; оценка после них учитывает номинал по каждой цене. Объём — маржа, плечо умножает размер позиции.',
        'Суффикс плеча <code>x</code>/<code>X</code> отображается как введён.',
        '',
        '<b>Дополнительные поля</b> (в любом месте строки):',
        '<code>title=Бессрочн. asset=USDT status=Активна email=mo***6@gmail.com time="2026-12-02 08:11:06" ref=07PPCZ avatar=&lt;URL&gt; qr=&lt;URL&gt; bg=3</code>',
        'Указанные дополнительные поля сохраняются в вашем оформлении. <code>bg=random</code> — случайный фон.',
        '',
        '<b>Чекбоксы</b>: <code>roi=0|1 pnl=0|1 personal=0|1 refshow=0|1 hold=0|1</code>',
        '',
        '<b>Аватар и QR</b> лучше отправлять файлом: <code>/avatar</code> и <code>/qr</code>.',
        'Длинную data-ссылку можно сохранить в <code>.txt</code> и отправить файлом с подписью <code>/qr</code> или <code>/avatar</code> — в сообщение она может не влезть.',
        '',
        '<b>Команды:</b>',
        '<code>/start</code>, <code>/menu</code> — главное меню; <code>/quick</code> — повторить последнюю генерацию; <code>/help</code> — эта справка.',
        '<code>/webapp</code> — открыть генератор; <code>/lang</code> — выбрать язык; <code>/settings</code> — оформление; <code>/set</code> — изменить настройки.',
        '<code>/avatar</code>, <code>/qr</code> — заменить изображения; <code>/reset</code> — сбросить оформление; <code>/admins</code> — администраторы; <code>/id</code> — ваш Telegram ID; <code>/cancel</code> — отмена.',
        '',
        'Личные постоянные настройки: <code>/settings</code>, <code>/set ключ=значение</code>, <code>/reset</code>.',
    ].join('\n');
}

function setHelpText() {
    return [
        '<b>/set</b> — ваши личные постоянные настройки постера.',
        '',
        '<code>/set title=Бессрочн. asset=USDT status=Активна email=mo***6@gmail.com ref=07PPCZ</code>',
        '<code>/set time="2026-12-02 08:11:06"</code>',
        '<code>/set bg=3</code> или <code>/set bg=random</code>',
        '<code>/set volume=1000 commission=0.05%</code>',
        '<code>/set avatar=https://example.com/avatar.png</code>',
        '<code>/set qr=https://example.com/qr.png</code>',
        'Длинную data-ссылку для QR/аватара пришлите <code>.txt</code>-файлом с подписью <code>/qr</code> или <code>/avatar</code>.',
        '<code>/set options=11111</code> — ROI, PNL, личное, рефкод, длительность.',
        '<code>/set roi=0</code>, <code>/set pnl=0</code>, <code>/set personal=0</code>,',
        '<code>/set refshow=0</code>, <code>/set hold=0</code>.',
        '',
        'Сбросить поле: <code>/set avatar=-</code>, <code>/set qr=-</code>, <code>/set time=-</code>.',
        'Сбросить всё: <code>/reset</code>.',
    ].join('\n');
}

const QUICK_FIELDS = new Map([
    ['bg', 'backgroundIndex'],
    ['background', 'backgroundIndex'],
    ['фон', 'backgroundIndex'],
    ['duration', 'duration'],
    ['dur', 'duration'],
    ['volume', 'volume'],
    ['vol', 'volume'],
    ['qty', 'volume'],
    ['size', 'volume'],
    ['margin', 'margin'],
    ['commission', 'commission'],
    ['fee', 'commission'],
    ['комиссия', 'commission'],
    ['title', 'title'],
    ['type', 'title'],
    ['asset', 'pnlAsset'],
    ['pnl_asset', 'pnlAsset'],
    ['status', 'statusText'],
    ['email', 'email'],
    ['user', 'email'],
    ['time', 'time'],
    ['ref', 'referral'],
    ['refcode', 'referral'],
    ['referral', 'referral'],
    ['avatar', 'avatar'],
    ['qr', 'qr'],
    ['locale', 'language'],
]);

const OPTION_ALIASES = new Map([
    ['roi', 'roi'],
    ['show_roi', 'roi'],
    ['showroi', 'roi'],
    ['pnl', 'pnl'],
    ['show_pnl', 'pnl'],
    ['showpnl', 'pnl'],
    ['personal', 'personal'],
    ['show_personal', 'personal'],
    ['showpersonal', 'personal'],
    ['refshow', 'ref'],
    ['show_ref', 'ref'],
    ['showref', 'ref'],
    ['invite', 'ref'],
    ['hold', 'hold'],
    ['show_hold', 'hold'],
    ['showhold', 'hold'],
    ['duration_show', 'hold'],
]);

const SET_FIELDS = new Map([
    ['title', 'title'],
    ['type', 'title'],
    ['asset', 'pnlAsset'],
    ['pnl_asset', 'pnlAsset'],
    ['status', 'statusText'],
    ['email', 'email'],
    ['user', 'email'],
    ['time', 'time'],
    ['ref', 'referral'],
    ['refcode', 'referral'],
    ['referral', 'referral'],
    ['avatar', 'avatar'],
    ['qr', 'qr'],
    ['bg', 'backgroundIndex'],
    ['background', 'backgroundIndex'],
    ['фон', 'backgroundIndex'],
    ['volume', 'volume'],
    ['vol', 'volume'],
    ['commission', 'commission'],
    ['fee', 'commission'],
    ['комиссия', 'commission'],
]);

function parseBool(value, keyName) {
    const raw = String(value).trim().toLowerCase();
    if (['1', 'on', 'true', 'yes', 'да', 'вкл', 'включить'].includes(raw)) return true;
    if (['0', 'off', 'false', 'no', 'нет', 'выкл', 'выключить'].includes(raw)) return false;
    throw new Error(`Параметр «${keyName}» должен быть 0 или 1`);
}

function isNumericToken(token) {
    return /^-?\d+(?:[.,]\d+)?$/.test(String(token).trim());
}

function isBackgroundToken(token) {
    return /^(random|рандом|случайный|[1-7])$/i.test(String(token).trim());
}

function parseBackground(value) {
    const raw = String(value).trim();
    if (/^(random|рандом|случайный)$/i.test(raw)) return null;
    const index = Number(raw);
    if (!Number.isInteger(index) || index < 1 || index > 7) {
        throw new Error('Фон: число 1–7 или random');
    }
    return index;
}

function isPercentToken(token) {
    return /^-?\d+(?:[.,]\d+)?%$/.test(String(token).trim());
}

// Parses /quick. VOLUME is the user's own funds (margin) in USDT. Leverage
// scales the position, so PNL and fees are calculated on notional = volume * leverage.
// COMMISSION is a percent charged for entry and exit on notional. Both are optional
// and fall back to the user's saved defaults. A bare positional commission requires
// a % sign to stay unambiguous; commission=0.05 also works.
function parseQuick(text) {
    const tokens = tokenize(text);
    if (!tokens.length) throw new Error('Пустая команда /quick');

    const positional = [];
    const raw = {};
    const options = {};

    for (const token of tokens) {
        const match = token.match(/^([a-zA-Zа-яА-Я_]+)=(.*)$/s);
        if (!match) {
            positional.push(token);
            continue;
        }
        const keyName = match[1].toLowerCase().replace(/-/g, '_');
        const value = match[2];

        if (OPTION_ALIASES.has(keyName)) {
            options[OPTION_ALIASES.get(keyName)] = parseBool(value, keyName);
            continue;
        }
        if (!QUICK_FIELDS.has(keyName)) {
            throw new Error(`Неизвестный параметр «${keyName}»`);
        }
        raw[QUICK_FIELDS.get(keyName)] = value;
    }

    if (positional.length < 5) {
        throw new Error('Нужно: SYMBOL SIDE LEVERAGE ENTRY LAST [VOLUME] [COMMISSION]');
    }

    const [symbol, side, leverage, entryPrice, lastPrice] = positional;
    let volume = raw.volume;
    let margin = raw.margin;
    let commission = raw.commission;
    let duration = raw.duration;
    let backgroundIndex = raw.backgroundIndex;

    const extras = positional.slice(5);

    // A token with a percent sign is always the commission.
    for (let i = extras.length - 1; i >= 0; i -= 1) {
        if (!isPercentToken(extras[i])) continue;
        if (commission !== undefined) {
            throw new Error('Комиссия указана больше одного раза');
        }
        commission = extras[i];
        extras.splice(i, 1);
    }

    if (volume === undefined && margin === undefined) {
        const index = extras.findIndex(isNumericToken);
        if (index >= 0) volume = extras.splice(index, 1)[0];
    }

    for (const token of extras) {
        if (backgroundIndex === undefined && isBackgroundToken(token)) {
            backgroundIndex = token;
            continue;
        }
        if (duration === undefined) {
            duration = token;
            continue;
        }
        if (backgroundIndex === undefined) {
            backgroundIndex = token;
            continue;
        }
        throw new Error(`Лишний параметр: ${token}`);
    }

    if (volume !== undefined && margin !== undefined) {
        throw new Error('Укажите что-то одно: объём или margin=');
    }
    if (backgroundIndex !== undefined) backgroundIndex = parseBackground(backgroundIndex);

    const overrides = {};
    for (const [field, value] of Object.entries(raw)) {
        if (['volume', 'margin', 'commission', 'duration', 'backgroundIndex'].includes(field)) continue;
        overrides[field] = value;
    }

    return {
        symbol,
        side,
        leverage,
        entryPrice,
        lastPrice,
        volume,
        margin,
        commission,
        duration,
        backgroundIndex,
        saveBackground: Object.prototype.hasOwnProperty.call(raw, 'backgroundIndex'),
        options,
        overrides,
    };
}

function pickText(value, fallback) {
    if (value === undefined || value === null) return fallback;
    const raw = String(value).trim();
    if (!raw || RESET_VALUES.has(raw.toLowerCase())) return fallback;
    return value;
}

function imageSource(data, profile, field) {
    const overrides = data.overrides || {};
    if (Object.prototype.hasOwnProperty.call(overrides, field)) {
        const raw = String(overrides[field]).trim();
        if (!raw || RESET_VALUES.has(raw.toLowerCase())) return null;
        return raw;
    }
    return profile[field];
}

function mergeQuick(data, profile) {
    const overrides = data.overrides || {};
    return {
        position: {
            symbol: data.symbol,
            side: data.side,
            leverage: data.leverage,
            language: pickText(overrides.language, profile.language || 'ru'),
            entryPrice: data.entryPrice,
            lastPrice: data.lastPrice,
            volume: data.volume ?? (data.margin === undefined ? profile.volume : undefined),
            margin: data.margin,
            commission: data.commission ?? profile.commission,
            duration: data.duration,
            backgroundIndex: data.backgroundIndex === undefined ? profile.backgroundIndex : data.backgroundIndex,
            typeLabel: pickText(overrides.title, (overrides.language || profile.language) === 'en' && profile.title === 'Бессрочн.' ? 'Perp' : profile.title),
            pnlAsset: pickText(overrides.pnlAsset, profile.pnlAsset),
            statusText: pickText(overrides.statusText, (overrides.language || profile.language) === 'en' && profile.statusText === 'Активна' ? 'Active' : profile.statusText),
            email: pickText(overrides.email, profile.email),
            time: pickText(overrides.time, profile.time),
            referral: pickText(overrides.referral, profile.referral),
        },
        options: { ...profile.options, ...(data.options || {}) },
    };
}

function buildPreview(data, profile = new PosterProfile({
    file: path.join(ROOT, 'data', 'profiles', '0.json'),
    identity: IDENTITY,
})) {
    const { position, options } = mergeQuick(data, profile.get ? profile.get() : profile);
    const normalized = normalizePosition(position, IDENTITY);
    const background = normalized.backgroundIndex
        ? `#${normalized.backgroundIndex}`
        : 'случайный';
    const onOff = (value) => (value ? 'вкл' : 'выкл');
    return {
        position: normalized,
        options,
        text: [
            '<b>Проверьте данные</b>',
            '',
            `Тикер: <b>${esc(normalized.displaySymbol)}</b>`,
            `Сторона: <b>${esc(normalized.sideText)}</b>`,
            `Плечо: <b>${esc(normalized.leverage)}</b>`,
            `Вход: ${esc(normalized.entryPrice)}`,
            `Последняя: ${esc(normalized.lastPrice)}`,
            `Объём: ${esc(normalized.volumeText)} USDT`,
            `Комиссия: ${esc(normalized.commissionText)} (вход и выход)`,
            `ROI без комиссии: <b>${esc(normalized.roiText)}</b>`,
            `PNL без комиссии: <b>${esc(normalized.pnlText)} ${esc(normalized.pnlAsset)}</b>`,
            `Комиссии входа и выхода: ${esc(normalized.feesText)} ${esc(normalized.pnlAsset)}`,
            `Оценка PNL после комиссий: <b>${esc(normalized.netPnlText)} ${esc(normalized.pnlAsset)}</b> (ROI ${esc(normalized.netRoiText)})`,
            `Длительность: ${esc(normalized.duration)}`,
            `Фон: ${normalized.backgroundKind === 'positive' ? 'положительный' : 'отрицательный'} ${background}`,
            `Чекбоксы: ROI ${onOff(options.roi)}, PNL ${onOff(options.pnl)}, личное ${onOff(options.personal)}, рефкод ${onOff(options.ref)}, длительность ${onOff(options.hold)}`,
        ].join('\n'),
    };
}

function settingsText(profile) {
    const current = profile.get();
    const on = (value) => (value ? '✅' : '⬜');
    const short = (value, fallback = 'по умолчанию') => {
        if (value === undefined || value === null || value === '') return fallback;
        const raw = String(value);
        if (raw.startsWith('data:')) return 'data URL (загружено)';
        return raw.length > 64 ? `${raw.slice(0, 61)}...` : raw;
    };
    const text = [
        '<b>⚙️ Ваше оформление постера</b>',
        '',
        `Заголовок: <code>${esc(current.title)}</code>`,
        `Актив PNL: <code>${esc(current.pnlAsset)}</code>`,
        `Статус: <code>${esc(current.statusText)}</code>`,
        `Email: <code>${esc(current.email)}</code>`,
        `Время: <code>${esc(current.time || 'текущее по МСК')}</code>`,
        `Рефкод: <code>${esc(current.referral)}</code>`,
        `Фон: <code>${current.backgroundIndex == null ? 'случайный' : esc(current.backgroundIndex)}</code>`,
        `Объём: <code>${esc(current.volume)} USDT</code>`,
        `Комиссия: <code>${esc(current.commission)}%</code>`,
        `Аватар: <code>${esc(short(current.avatar))}</code>`,
        `QR: <code>${esc(short(current.qr))}</code>`,
        '',
        `${on(current.options.roi)} ROI`,
        `${on(current.options.pnl)} Прибыль`,
        `${on(current.options.personal)} Личная информация`,
        `${on(current.options.ref)} Реферальный код`,
        `${on(current.options.hold)} Длительность удержания`,
        '',
        'Нажмите чекбокс, чтобы включить/выключить поле.',
        'Изменить текст: <code>/set</code>. Картинки: <code>/avatar</code> и <code>/qr</code>.',
    ].join('\n');
    const keyboard = [
        [btn(`${on(current.options.roi)} ROI`, 'opt:roi'), btn(`${on(current.options.pnl)} Прибыль`, 'opt:pnl')],
        [btn(`${on(current.options.personal)} Личное`, 'opt:personal'), btn(`${on(current.options.ref)} Рефкод`, 'opt:ref')],
        [btn(`${on(current.options.hold)} Длительность`, 'opt:hold')],
        [btn('🖼 Аватар', 'img:avatar'), btn('🔳 QR', 'img:qr')],
        [btn('♻️ Сбросить оформление', 'settings:reset')],
    ];
    return { text, keyboard };
}

function adminMenu(store) {
    const admins = store.list();
    const lines = ['<b>👥 Администраторы</b>', ''];
    for (const id of admins) {
        lines.push(`• <code>${id}</code>${id === store.ownerId ? ' — владелец' : ''}`);
    }
    const keyboard = [
        [btn('➕ Добавить', 'admin:add'), btn('➖ Удалить', 'admin:remove')],
        [btn('⬅️ В меню', 'menu:home')],
    ];
    return { text: lines.join('\n'), keyboard };
}

async function sendSettings(api, profile, chatId, messageId) {
    const menu = settingsText(profile);
    if (messageId) {
        try {
            await api.editMessageText(chatId, messageId, menu.text, menu.keyboard);
            return;
        } catch {
            // Fall back to a new message if the old one cannot be edited.
        }
    }
    await api.sendMessage(chatId, menu.text, menu.keyboard);
}

async function renderQuick(api, chatId, userId, data, profile) {
    const current = profile.get();
    const { position: base, options } = mergeQuick(data, current);
    if (!options.roi && !options.pnl) {
        options.roi = true;
        await api.sendMessage(chatId, 'ℹ️ ROI и PNL нельзя выключить одновременно — ROI оставлен включённым.');
    }

    const pending = queue.pending();
    await api.sendMessage(chatId,
        pending > 0
            ? `⏳ Генерирую... В очереди ещё ${pending}.`
            : '⏳ Генерирую скриншот, это занимает около 15 секунд.');
    await api.sendChatAction(chatId, 'upload_photo');

    try {
        const cacheDir = assetDirFor(userId);
        const [avatarDataUrl, qrDataUrl] = await Promise.all([
            resolveImageSource(imageSource(data, current, 'avatar'), {
                cacheDir,
                assetDir: cacheDir,
                prefix: 'avatar',
            }),
            resolveImageSource(imageSource(data, current, 'qr'), {
                cacheDir,
                assetDir: cacheDir,
                prefix: 'qr',
            }),
        ]);

        const position = { ...base, avatarDataUrl, qrDataUrl };
        await queue(async () => {
            const result = await generateShareImage({
                position,
                showRoi: options.roi,
                showPnl: options.pnl,
                showPersonalInfo: options.personal,
                showInviteCode: options.ref,
                showHoldingDuration: options.hold,
                screenshot: false,
                verbose: false,
            });

            const normalized = result.position;
            const caption = [
                '<b>Готово</b>',
                `${esc(normalized.displaySymbol)} · ${esc(normalized.sideText)} · ${esc(normalized.leverage)} · объём ${esc(normalized.volumeText)} USDT`,
                `ROI <b>${esc(normalized.roiText)}</b> · PNL <b>${esc(normalized.pnlText)} ${esc(normalized.pnlAsset)}</b> (без комиссий)`,
                `Комиссия ${esc(normalized.commissionText)} · вход/выход ${esc(normalized.feesText)} ${esc(normalized.pnlAsset)} · оценка после комиссий ${esc(normalized.netPnlText)} ${esc(normalized.pnlAsset)}`,
                `Фон: ${result.background.kind === 'positive' ? 'положительный' : 'отрицательный'} #${result.background.index}`,
            ].join('\n');

            await api.sendDocument(chatId, result.png, {
                caption,
                filename: `${normalized.displaySymbol}-poster.png`,
            });
        });
        await api.sendMessage(chatId, 'Что дальше?', mainMenu());
    } catch (error) {
        const message = safeErrorMessage(error);
        console.error('render failed:', message);
        await api.sendMessage(chatId, `⚠️ Не удалось сгенерировать скриншот:\n<code>${esc(message)}</code>`, mainMenu());
    } finally {
        sessions.delete(key(chatId, userId));
    }
}

async function handleSet(api, profile, chatId, userId, text) {
    const tokens = tokenize(text.slice('/set'.length));
    if (!tokens.length) {
        await api.sendMessage(chatId, setHelpText());
        return;
    }
    try {
        const patch = {};
        const options = {};
        for (const token of tokens) {
            const match = token.match(/^([a-zA-Zа-яА-Я_]+)=(.*)$/s);
            if (!match) throw new Error('Формат: /set ключ=значение');
            const keyName = match[1].toLowerCase().replace(/-/g, '_');
            const value = match[2];

            if (keyName === 'options') {
                if (!/^[01]{5}$/.test(value)) {
                    throw new Error('options=11111, где порядок: ROI, PNL, личное, рефкод, длительность');
                }
                ['roi', 'pnl', 'personal', 'ref', 'hold']
                    .forEach((optionKey, index) => { options[optionKey] = value[index] === '1'; });
                continue;
            }
            if (OPTION_ALIASES.has(keyName)) {
                options[OPTION_ALIASES.get(keyName)] = parseBool(value, keyName);
                continue;
            }
            if (!SET_FIELDS.has(keyName)) {
                throw new Error(`Неизвестный параметр «${keyName}»`);
            }
            const field = SET_FIELDS.get(keyName);
            const shouldReset = RESET_VALUES.has(String(value).trim().toLowerCase());

            if (field === 'backgroundIndex') {
                patch.backgroundIndex = shouldReset ? null : parseBackground(value);
                continue;
            }
            if (field === 'volume') {
                if (shouldReset) {
                    patch.volume = 1000;
                } else {
                    const numeric = parseNumber(value, 'объём');
                    if (numeric === null || numeric <= 0) throw new Error('Объём должен быть больше нуля');
                    patch.volume = numeric;
                }
                continue;
            }
            if (field === 'commission') {
                if (shouldReset) {
                    patch.commission = 0.05;
                } else {
                    const numeric = parseNumber(value, 'комиссия');
                    if (numeric === null || numeric < 0) throw new Error('Комиссия должна быть больше или равна нулю');
                    patch.commission = numeric;
                }
                continue;
            }
            if ((field === 'avatar' || field === 'qr') && !shouldReset && value.length > MAX_INLINE_IMAGE_SOURCE) {
                throw new Error(
                    'Ссылка слишком длинная для одного сообщения Telegram. ' +
                    'Отправьте картинку файлом через /qr или /avatar, либо пришлите .txt с этой ссылкой и подписью /qr или /avatar.',
                );
            }

            patch[field] = shouldReset ? null : value;
        }

        const cacheDir = assetDirFor(userId);
        for (const field of ['avatar', 'qr']) {
            if (patch[field]) {
                await resolveImageSource(patch[field], { cacheDir, assetDir: cacheDir, prefix: field });
                patch[field] = toStoredPath(patch[field]);
            }
        }
        if (Object.keys(options).length) {
            const nextOptions = { ...profile.get().options, ...options };
            if (!nextOptions.roi && !nextOptions.pnl) {
                throw new Error('ROI и PNL нельзя выключить одновременно');
            }
            patch.options = options;
        }
        profile.set(patch);
        await api.sendMessage(chatId, '✅ Ваши настройки сохранены.');
        await sendSettings(api, profile, chatId);
    } catch (error) {
        await api.sendMessage(chatId, `⚠️ ${esc(error.message)}\n\n${setHelpText()}`);
    }
}

async function setImageFromSource(api, profile, chatId, userId, target, source) {
    try {
        const cacheDir = assetDirFor(userId);
        if (source !== null) {
            await resolveImageSource(source, { cacheDir, assetDir: cacheDir, prefix: target });
        }
        profile.set({ [target]: source === null ? null : toStoredPath(source) });
        sessions.delete(key(chatId, userId));
        const title = target === 'avatar' ? 'Аватар' : 'QR-код';
        await api.sendMessage(chatId, `✅ ${title} обновлён.`);
        await sendSettings(api, profile, chatId);
    } catch (error) {
        await api.sendMessage(chatId, `⚠️ ${esc(error.message)}\n\nОтправьте ссылку, путь, data URL, .txt-файл с ссылкой или /cancel.`);
    }
}

async function handleImageCommand(api, profile, chatId, userId, target, arg) {
    const value = String(arg || '').trim();
    if (value) {
        if (value.length > MAX_INLINE_IMAGE_SOURCE) {
            await api.sendMessage(chatId,
                '⚠️ Ссылка слишком длинная для одного сообщения Telegram.\n\n' +
                'Отправьте картинку файлом через /qr или /avatar, либо пришлите .txt с этой ссылкой и подписью /qr или /avatar.');
            return;
        }
        const source = RESET_VALUES.has(value.toLowerCase()) ? null : value;
        return setImageFromSource(api, profile, chatId, userId, target, source);
    }
    sessions.set(key(chatId, userId), { step: 'await_image', target });
    const title = target === 'avatar' ? 'аватар' : 'QR-код';
    const command = target === 'avatar' ? '/avatar' : '/qr';
    await api.sendMessage(chatId,
        `Отправьте ${title} фото или файлом (PNG/JPG/WEBP), либо пришлите короткую ссылку.\n\n` +
        `Если data-ссылка длинная, сохраните её в .txt и отправьте этот файл с подписью ${command}.\n\n` +
        '/cancel — отмена.');
}

function extractImageFile(message) {
    if (Array.isArray(message.photo) && message.photo.length) {
        return message.photo[message.photo.length - 1];
    }
    if (message.document) {
        const mime = String(message.document.mime_type || '');
        const name = String(message.document.file_name || '');
        if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) {
            return message.document;
        }
    }
    return null;
}

// A text file is a workaround for long data URLs: Telegram does not allow
// pasting a QR data URL into a normal chat message when it exceeds 4096 chars.
function extractTextSource(message) {
    if (!message.document) return null;
    const mime = String(message.document.mime_type || '').toLowerCase();
    const name = String(message.document.file_name || '');
    if (mime === 'text/plain' || /\.(txt|text)$/i.test(name)) return message.document;
    return null;
}

async function handleUploadedImage(api, profile, chatId, userId, message) {
    const session = sessions.get(key(chatId, userId));
    const caption = String(message.caption || '').trim();
    const captionCommand = caption.split(/\s+/)[0].toLowerCase();
    let target = null;
    if (captionCommand === '/avatar') target = 'avatar';
    else if (captionCommand === '/qr') target = 'qr';
    else if (session && session.step === 'await_image') target = session.target;

    if (!target) {
        await api.sendMessage(chatId,
            'Чтобы заменить картинку, отправьте её с подписью <code>/avatar</code> или <code>/qr</code>.\n' +
            'Длинную data-ссылку можно прислать <code>.txt</code>-файлом с такой же подписью.');
        return;
    }

    const imageFile = extractImageFile(message);
    const textFile = imageFile ? null : extractTextSource(message);
    if (!imageFile && !textFile) {
        await api.sendMessage(chatId,
            '⚠️ Это не картинка. Нужен PNG, JPG, WEBP, GIF или BMP, либо .txt с длинной ссылкой.');
        return;
    }

    try {
        const file = imageFile || textFile;
        const info = await api.getFile(file.file_id);
        if (!info || !info.file_path) throw new Error('Telegram не вернул путь к файлу');
        const buffer = await api.downloadFile(info.file_path);

        if (textFile) {
            if (buffer.length > MAX_TEXT_SOURCE_BYTES) {
                throw new Error('Текстовый файл слишком большой (максимум 2 МБ)');
            }
            const raw = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
            if (!raw) throw new Error('Текстовый файл пустой');
            const source = /^data:image\//i.test(raw) ? raw.replace(/\s+/g, '') : raw;
            const cacheDir = assetDirFor(userId);
            const resolved = await resolveImageSource(source, {
                cacheDir,
                assetDir: cacheDir,
                prefix: target,
            });
            if (!resolved) throw new Error('В файле нет ссылки на картинку');
            if (!/^data:/i.test(resolved)) {
                return setImageFromSource(api, profile, chatId, userId, target, raw);
            }
            const comma = resolved.indexOf(',');
            const saved = saveImageBuffer(Buffer.from(resolved.slice(comma + 1), 'base64'), {
                dir: assetDirFor(userId),
                prefix: target,
            });
            return setImageFromSource(api, profile, chatId, userId, target, saved.file);
        }

        const saved = saveImageBuffer(buffer, { dir: assetDirFor(userId), prefix: target });
        profile.set({ [target]: toStoredPath(saved.file) });
        sessions.delete(key(chatId, userId));
        const title = target === 'avatar' ? 'Аватар' : 'QR-код';
        await api.sendMessage(chatId, `✅ ${title} обновлён.`);
        await sendSettings(api, profile, chatId);
    } catch (error) {
        await api.sendMessage(chatId, `⚠️ Не удалось сохранить картинку: ${esc(error.message)}`);
    }
}

async function handleAdminAdd(api, store, chatId, userId, text) {
    try {
        const id = store.add(text.trim());
        sessions.delete(key(chatId, userId));
        await api.sendMessage(chatId, `✅ <code>${id}</code> теперь администратор.`);
        const menu = adminMenu(store);
        await api.sendMessage(chatId, menu.text, menu.keyboard);
    } catch (error) {
        await api.sendMessage(chatId, `⚠️ ${esc(error.message)}\n\nВведите Telegram ID числом или /cancel.`);
    }
}

async function handleMessage(api, store, profiles, message) {
    const chatId = message.chat.id;
    const userId = message.from && message.from.id;
    if (!userId) return;
    const text = (message.text || '').trim();

    if (text === '/id') {
        await api.sendMessage(chatId, `Ваш Telegram ID: <code>${userId}</code>`);
        return;
    }

    if (!store.has(userId)) {
        await api.sendMessage(chatId,
            `⛔ Доступ только для администраторов.\n\nВаш Telegram ID: <code>${userId}</code>\nПопросите администратора добавить вас.`);
        return;
    }

    const profile = profiles.get(userId);
    profile.reload();

    if (message.photo || message.document) {
        return handleUploadedImage(api, profile, chatId, userId, message);
    }

    if (!text) {
        await api.sendMessage(chatId, 'Отправьте команду. Скриншот создаётся через /quick.', mainMenu());
        return;
    }

    // Any command except starting/continuing an image upload cancels the
    // previous "waiting for image" state.
    if (text.startsWith('/') && !text.startsWith('/avatar') && !text.startsWith('/qr')) {
        sessions.delete(key(chatId, userId));
    }

    if (text === '/start' || text === '/menu') {
        sessions.delete(key(chatId, userId));
        await api.sendMessage(chatId, welcomeText(), mainMenu());
        return;
    }

    if (text === '/help') {
        await api.sendMessage(chatId, quickHelpText());
        return;
    }

    if (text === '/quick') {
        const lastPosition = profile.get().lastPosition;
        if (lastPosition) return renderQuick(api, chatId, userId, lastPosition, profile);
        await api.sendMessage(chatId, quickHelpText());
        return;
    }

    if (text === '/lang' || text === '/language') {
        await api.sendMessage(chatId, 'Выберите язык для текста постера:', [
            [btn('🇷🇺 Русский', 'language:ru'), btn('🇬🇧 Английский (для постера)', 'language:en')],
        ]);
        return;
    }

    if (text === '/webapp') {
        const button = webAppBtn('🌐 Открыть WebApp');
        await api.sendMessage(chatId,
            button
                ? 'Откройте генератор постеров:'
                : '⚠️ Укажите HTTPS publicUrl в config/webapp.json.',
            button ? [[button]] : undefined);
        return;
    }

    if (text === '/cancel') {
        sessions.delete(key(chatId, userId));
        await api.sendMessage(chatId, 'Отменено.', mainMenu());
        return;
    }

    if (text === '/settings' || text === '/design' || text === '/options') {
        await sendSettings(api, profile, chatId);
        return;
    }

    if (text === '/reset') {
        profile.reset();
        await api.sendMessage(chatId, '✅ Оформление сброшено.');
        await sendSettings(api, profile, chatId);
        return;
    }

    if (text === '/set') {
        await api.sendMessage(chatId, setHelpText());
        return;
    }

    if (text.startsWith('/set ')) {
        return handleSet(api, profile, chatId, userId, text);
    }

    if (text === '/avatar' || text.startsWith('/avatar ')) {
        return handleImageCommand(api, profile, chatId, userId, 'avatar', text.slice('/avatar'.length));
    }

    if (text === '/qr' || text.startsWith('/qr ')) {
        return handleImageCommand(api, profile, chatId, userId, 'qr', text.slice('/qr'.length));
    }

    if (text === '/admins' || text === '/admin') {
        const menu = adminMenu(store);
        await api.sendMessage(chatId, menu.text, menu.keyboard);
        return;
    }

    if (text.startsWith('/quick ')) {
        let data;
        try {
            data = parseQuick(text.slice('/quick'.length));
            if (data.overrides.language && !['ru', 'en'].includes(String(data.overrides.language).toLowerCase())) {
                throw new Error('locale должен быть ru или en');
            }
            if (data.overrides.language) data.overrides.language = String(data.overrides.language).toLowerCase();
            const patch = {};
            for (const [field, value] of Object.entries(data.overrides)) {
                const reset = !String(value).trim() || RESET_VALUES.has(String(value).trim().toLowerCase());
                patch[field] = reset ? profile.defaults[field] : value;
            }
            if (data.saveBackground) patch.backgroundIndex = data.backgroundIndex;
            const prospective = { ...profile.get(), ...patch };
            normalizePosition(mergeQuick(data, prospective).position, IDENTITY);
            for (const field of ['avatar', 'qr']) {
                if (patch[field]) {
                    if (patch[field].length > MAX_INLINE_IMAGE_SOURCE) {
                        throw new Error('Ссылка слишком длинная; отправьте изображение или .txt через /qr или /avatar.');
                    }
                    const cacheDir = assetDirFor(userId);
                    await resolveImageSource(patch[field], { cacheDir, assetDir: cacheDir, prefix: field });
                    patch[field] = toStoredPath(patch[field]);
                }
            }
            if (Object.keys(patch).length) profile.set(patch);
            profile.set({ lastPosition: data });
        } catch (error) {
            await api.sendMessage(chatId, `⚠️ ${esc(error.message)}\n\n${quickHelpText()}`);
            return;
        }
        return renderQuick(api, chatId, userId, data, profile);
    }

    const session = sessions.get(key(chatId, userId));

    if (session && session.step === 'admin_add') {
        return handleAdminAdd(api, store, chatId, userId, text);
    }

    if (session && session.step === 'await_image') {
        const source = RESET_VALUES.has(text.toLowerCase()) ? null : text;
        return setImageFromSource(api, profile, chatId, userId, session.target, source);
    }

    await api.sendMessage(chatId, 'Не понял команду. Скриншот создаётся через /quick.', mainMenu());
}

async function handleCallback(api, store, profiles, callback) {
    const userId = callback.from && callback.from.id;
    const chatId = callback.message && callback.message.chat && callback.message.chat.id;
    const messageId = callback.message && callback.message.message_id;
    const data = callback.data || '';

    if (!userId || !chatId) return api.answerCallback(callback.id);
    if (!store.has(userId)) {
        await api.answerCallback(callback.id, 'Нет доступа');
        return;
    }

    const profile = profiles.get(userId);
    profile.reload();

    if (data === 'menu:home') {
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        await api.sendMessage(chatId, welcomeText(), mainMenu());
        return;
    }

    if (data === 'menu:help') {
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        await api.sendMessage(chatId, quickHelpText(), [
            [btn('⚙️ Оформление', 'menu:settings')],
            [btn('⬅️ В меню', 'menu:home')],
        ]);
        return;
    }

    if (data === 'menu:language') {
        await api.answerCallback(callback.id);
        await api.sendMessage(chatId, 'Выберите язык для текста постера:', [
            [btn('🇷🇺 Русский', 'language:ru'), btn('🇬🇧 Английский (для постера)', 'language:en')],
        ]);
        return;
    }

    if (data === 'language:ru' || data === 'language:en') {
        const language = data.split(':')[1];
        profile.set({ language });
        await api.answerCallback(callback.id, language === 'en' ? 'Язык постера изменён на английский' : 'Язык постера изменён на русский');
        if (messageId) await api.clearMarkup(chatId, messageId);
        await api.sendMessage(chatId, welcomeText(), mainMenu());
        return;
    }

    if (data === 'menu:settings') {
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        await sendSettings(api, profile, chatId);
        return;
    }

    if (data === 'menu:admins') {
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        const menu = adminMenu(store);
        await api.sendMessage(chatId, menu.text, menu.keyboard);
        return;
    }

    if (data.startsWith('opt:')) {
        const optionKey = data.split(':')[1];
        try {
            const current = profile.get().options;
            const next = { ...current, [optionKey]: !current[optionKey] };
            if (optionKey in current && !next.roi && !next.pnl) {
                await api.answerCallback(callback.id, 'ROI и PNL нельзя выключить одновременно');
                return;
            }
            profile.toggleOption(optionKey);
            await api.answerCallback(callback.id, 'Обновлено');
            await sendSettings(api, profile, chatId, messageId);
        } catch (error) {
            await api.answerCallback(callback.id, error.message);
        }
        return;
    }

    if (data === 'settings:reset') {
        profile.reset();
        await api.answerCallback(callback.id, 'Сброшено');
        await sendSettings(api, profile, chatId, messageId);
        return;
    }

    if (data === 'img:avatar' || data === 'img:qr') {
        const target = data === 'img:qr' ? 'qr' : 'avatar';
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        await handleImageCommand(api, profile, chatId, userId, target, '');
        return;
    }

    if (data === 'admin:add') {
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        sessions.set(key(chatId, userId), { step: 'admin_add' });
        await api.sendMessage(chatId, 'Отправьте Telegram ID нового администратора.\n\nУзнать ID можно командой <code>/id</code>.');
        return;
    }

    if (data === 'admin:remove') {
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        const admins = store.list().filter((id) => id !== store.ownerId);
        if (!admins.length) {
            await api.sendMessage(chatId, 'Кроме владельца администраторов нет.', mainMenu());
            return;
        }
        await api.sendMessage(chatId, 'Кого удалить?', [
            ...admins.map((id) => [btn(`❌ ${id}`, `admin:rm:${id}`)]),
            [btn('⬅️ Назад', 'menu:admins')],
        ]);
        return;
    }

    if (data.startsWith('admin:rm:')) {
        const target = Number(data.split(':')[2]);
        await api.answerCallback(callback.id);
        if (messageId) await api.clearMarkup(chatId, messageId);
        await api.sendMessage(chatId, `Удалить <code>${target}</code> из администраторов?`, [
            [btn('✅ Удалить', `admin:rmok:${target}`), btn('❌ Отмена', 'menu:admins')],
        ]);
        return;
    }

    if (data.startsWith('admin:rmok:')) {
        const target = Number(data.split(':')[2]);
        try {
            store.remove(target);
            await api.answerCallback(callback.id, 'Удалён');
            if (messageId) await api.clearMarkup(chatId, messageId);
            await api.sendMessage(chatId, `✅ <code>${target}</code> больше не администратор.`);
            const menu = adminMenu(store);
            await api.sendMessage(chatId, menu.text, menu.keyboard);
        } catch (error) {
            await api.answerCallback(callback.id, error.message);
        }
        return;
    }

    await api.answerCallback(callback.id, 'Эта кнопка уже неактуальна');
    if (messageId) await api.clearMarkup(chatId, messageId);
}

async function handleUpdate(api, store, profiles, update) {
    const from = update.message ? update.message.from : (update.callback_query && update.callback_query.from);
    const userId = from && from.id;
    return enqueueUser(userId, async () => {
        try {
            if (update.message) return await handleMessage(api, store, profiles, update.message);
            if (update.callback_query) return await handleCallback(api, store, profiles, update.callback_query);
        } catch (error) {
            console.error('update failed:', error.stack || error.message);
        }
    });
}

async function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
    const config = loadConfig();
    const token = process.env.TELEGRAM_BOT_TOKEN || config.token;
    const api = new TelegramApi(token);
    const store = new AdminStore({
        file: ADMINS_PATH,
        ownerId: config.ownerId,
        seed: config.initialAdmins || [],
    });
    const profiles = new ProfileStore({ dir: PROFILES_DIR, identity: IDENTITY });
    normalizeStoredAssets(profiles);

    if (process.argv.includes('--check')) {
        const me = await api.getMe();
        console.log(`OK @${me.username} (id ${me.id})`);
        console.log(`owner ${store.ownerId}; admins ${store.list().join(', ')}`);
        console.log(`profiles ${PROFILES_DIR}`);
        return;
    }

    const me = await api.getMe();
    console.log(`Bot @${me.username} started; admins: ${store.list().join(', ')}`);

    let running = true;
    const stop = () => { running = false; };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    // Polling must not wait for a poster render: other admins keep receiving
    // replies while Chromium is busy. Renders are serialized by the renderer.
    const pending = new Set();
    let offset = 0;
    while (running) {
        try {
            const updates = await api.getUpdates(offset, 50);
            for (const update of updates) {
                offset = Math.max(offset, update.update_id + 1);
                const task = handleUpdate(api, store, profiles, update)
                    .catch((error) => console.error('update failed:', error.stack || error.message))
                    .finally(() => pending.delete(task));
                pending.add(task);
            }
        } catch (error) {
            if (!running) break;
            console.error('polling failed:', error.message);
            await sleep(error.code === 409 ? 10000 : 3000);
        }
    }
    await Promise.allSettled([...pending]);
    await closeRenderer();
    console.log('Bot stopped.');
}

if (require.main === module) {
    main().catch((error) => {
        console.error('FATAL:', error.stack || error.message);
        process.exit(1);
    });
}

module.exports = {
    main,
    parseQuick,
    buildPreview,
    mergeQuick,
    settingsText,
    handleMessage,
    handleCallback,
    handleUpdate,
    sessions,
    queue,
};
