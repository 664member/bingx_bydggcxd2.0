const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const { HarIndex } = require('../lib/har-index');
const { createApiFixtures } = require('../lib/api-fixtures');
const { buildAuthState } = require('../lib/auth-state');
const { createFontAssets } = require('../lib/font-assets');
const { installOfflineRoutes } = require('../lib/network');
const { BackgroundLibrary } = require('../lib/backgrounds');
const { normalizePosition } = require('../lib/position');

const ROOT = path.resolve(__dirname, '..');
const ROW_SELECTOR = '#__nuxt > div > div:nth-child(2) > div:nth-child(1) > div.content-wrapper.common-scroll-bar.x-scroll.ready > div > div > section:nth-child(5) > div > div.table-container > div > div.list-table-wrap > div.table-wrap.dark-theme-scroll-bar.hide-vertical > table > tbody > tr > td:nth-child(3) > div > div > span';
const ACTIVE_POSTER = '.poster-carousel__item.is-active';
const MAX_METRIC_WIDTH = 220;

function stamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const random = Math.random().toString(36).slice(2, 6);
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds()).padStart(3, '0')}-${random}`;
}

function loadIdentity() {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'identity.json'), 'utf8'));
}

function createLogger(verbose) {
    return (...args) => { if (verbose) console.log(...args); };
}

let defaultBackgrounds = null;

function getBackgroundLibrary() {
    if (!defaultBackgrounds) {
        defaultBackgrounds = new BackgroundLibrary({
            configPath: path.join(ROOT, 'config', 'backgrounds.json'),
            cacheDir: path.join(ROOT, 'fixtures', 'backgrounds'),
        });
    }
    return defaultBackgrounds;
}

async function resolveBackground(position, options, log) {
    if (options.background && /^https?:\/\//i.test(options.background) && !options.backgrounds) {
        return { kind: null, index: null, url: options.background, file: null, dataUrl: null };
    }

    const library = options.backgrounds || getBackgroundLibrary();

    const kind = position.backgroundKind;
    const requestedIndex = options.backgroundIndex ?? position.backgroundIndex;
    const item = await library.ensure(kind, requestedIndex);
    log(`Фон: ${kind} #${item.index}`);
    return {
        kind,
        index: item.index,
        url: item.url,
        file: item.file,
        dataUrl: library.dataUrl(item),
    };
}

async function openShareModal(page, log) {
    await page.waitForSelector('table tbody tr', { timeout: actionTimeoutMs() });

    let rect = null;
    for (let attempt = 0; attempt < 10; attempt++) {
        const read = () => page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
        }, ROW_SELECTOR);

        const first = await read();
        await page.waitForTimeout(500);
        const second = await read();
        if (first && second && ['x', 'y', 'w', 'h'].every((key) => first[key] === second[key])) {
            rect = second;
            break;
        }
        if (second) rect = second;
    }
    if (!rect) throw new Error('Не удалось получить стабильные координаты строки позиции');

    await page.mouse.move(50, 50);
    await page.waitForTimeout(100);
    await page.mouse.move(rect.x + rect.w / 2, rect.y + rect.h / 2, { steps: 10 });
    await page.waitForTimeout(300);
    await page.mouse.down();
    await page.waitForTimeout(500);
    await page.mouse.up();

    await page.waitForSelector(`${ACTIVE_POSTER} article.order-share-poster`, { timeout: actionTimeoutMs() });
    log('Модал открыт');
}

async function setCheckbox(page, labels, index, desired) {
    const options = page.locator('.share-poster-modal .order-share-options__item');
    let item = null;
    for (const label of labels) {
        const candidate = options.filter({ hasText: label }).first();
        if (await candidate.count()) { item = candidate; break; }
    }
    if (!item) item = options.nth(index);
    if (!(await item.count())) return { ok: false, reason: 'option not found' };

    const input = item.locator('input');
    const before = await input.isChecked();
    if (before !== desired) {
        await item.click();
        await page.waitForTimeout(200);
    }
    return { ok: true, before, after: await input.isChecked() };
}

async function applyPosterOptions(page, options, log) {
    const plan = [
        { key: 'showRoi', labels: ['ROI'], index: 0, desired: options.showRoi !== false },
        { key: 'showPnl', labels: ['Прибыль', 'PnL', 'PNL'], index: 1, desired: options.showPnl !== false },
        { key: 'showPersonalInfo', labels: ['Личная информация', 'Personal'], index: 2, desired: options.showPersonalInfo !== false },
        { key: 'showInviteCode', labels: ['Реферальный код', 'Referral'], index: 3, desired: options.showInviteCode !== false },
        { key: 'showHoldingDuration', labels: ['Длительность удержания', 'Duration'], index: 4, desired: options.showHoldingDuration !== false },
    ];

    // The modal refuses to disable both ROI and PnL.
    if (!plan[0].desired && !plan[1].desired) plan[0].desired = true;

    // Enable required metrics first: the modal refuses to turn off the last
    // active metric, so disabling ROI before enabling PNL silently fails.
    const ordered = [...plan].sort((a, b) => Number(b.desired) - Number(a.desired));
    for (const step of ordered) {
        const result = await setCheckbox(page, step.labels, step.index, step.desired);
        log(`Опция ${step.key}: ${result.ok ? `${result.before} → ${result.after}` : result.reason}`);
        if (!result.ok || result.after !== step.desired) {
            throw new Error(`Не удалось установить опцию ${step.key}: ${JSON.stringify(result)}`);
        }
    }
    await page.waitForTimeout(300);
}

function applyPosterDom(position, background, options) {
    return pageEvaluate(position, background, options);
}

// Kept as a separate function so the browser payload stays easy to read.
function pageEvaluate(position, background, options) {
    return ({ position, background, options }) => {
        const root = document.querySelector('.poster-carousel__item.is-active');
        if (!root) return { ok: false, error: 'no active poster' };
        const article = root.querySelector('article.order-share-poster');
        if (!article) return { ok: false, error: 'no article' };

        const setText = (selector, value) => {
            const el = root.querySelector(selector);
            if (!el || value === undefined || value === null) return false;
            el.textContent = String(value);
            return true;
        };
        const setPrice = (index, value) => {
            const div = root.querySelectorAll('.order-share-poster__prices > div')[index];
            if (!div) return false;
            const dd = div.querySelector('dd');
            if (!dd) return false;
            dd.textContent = String(value);
            return true;
        };
        const setImage = (selector, value) => {
            if (!value) return false;
            const img = root.querySelector(selector);
            if (!img) return false;
            if (img.getAttribute('src') !== value) img.src = value;
            img.removeAttribute('srcset');
            return true;
        };

        // 1. Order title: "Бессрочн." by default.
        setText('.order-share-poster__symbol-main strong', position.displaySymbol);
        setText('.order-share-poster__symbol-main span', position.typeLabel);

        // 2. Side, leverage and trade status (span:nth-child(5)).
        setText('.order-share-poster__side', position.sideText);
        setText('.order-share-poster__trade-info span:nth-of-type(2)', position.leverage);
        setText('.order-share-poster__trade-info span:nth-child(5)', position.statusText);
        const priceLabels = position.language === 'en'
            ? ['Entry price', 'Last price', 'Holding duration']
            : ['Цена входа', 'Последняя цена', 'Длительность удержания'];
        root.querySelectorAll('.order-share-poster__prices > div dt').forEach((el, index) => {
            if (priceLabels[index]) el.textContent = priceLabels[index];
        });
        setText(
            '.order-share-poster__referral > div > span',
            position.language === 'en' ? 'Referral code' : 'Реферальный код',
        );
        if (position.language === 'en') {
            setText('.order-share-poster__symbol-main span', position.typeLabel || 'Perp');
            setText('.order-share-poster__trade-info span:nth-child(5)', position.statusText || 'Active');
            setText('.order-share-poster__side', position.side === 'long' ? 'Long' : 'Short');
        }

        // 3. ROI and PNL (calculated, never supplied by the user).
        if (options.showRoi !== false) setText('.order-share-poster__roi bdi', position.roiText);
        if (options.showPnl !== false) {
            setText('.order-share-poster__pnl-value bdi', position.pnlText);
            setText('.order-share-poster__pnl-main > span', position.pnlAsset);
            const demo = root.querySelector('.order-share-poster__pnl-demo');
            if (demo) {
                demo.textContent = position.demoLabel;
                demo.style.display = position.isDemo ? '' : 'none';
            }
        }

        setPrice(0, position.entryPrice);
        setPrice(1, position.lastPrice);
        if (options.showHoldingDuration !== false) setPrice(2, position.duration);

        // 4. Personal info, referral code and the two optional images.
        // The timestamp is an independently editable poster field; keep it
        // synchronized even when email/avatar are hidden.
        setText('.order-share-poster__user-meta time, .order-share-poster__time-only', position.time);
        if (options.showPersonalInfo !== false) {
            setText('.order-share-poster__user-meta strong', position.email);
            setImage('.order-share-poster__avatar-image, .order-share-poster__avatar img', position.avatarDataUrl);
        }
        if (options.showInviteCode !== false) {
            setText('.order-share-poster__referral strong', position.referral);
            setImage('.order-share-poster__referral img', position.qrDataUrl);
        }

        const bg = article.querySelector('img.order-share-poster__background');
        if (bg && background.dataUrl) {
            bg.src = background.dataUrl;
            bg.removeAttribute('srcset');
        }

        article.classList.toggle('is-positive', position.isPositive);
        article.classList.toggle('is-up-side', position.isLong);
        article.classList.remove('is-negative', 'is-down-side');

        const fit = (el) => {
            if (!el) return null;
            el.style.transform = 'scale(1)';
            const width = el.offsetWidth || 0;
            const scale = width > 220 ? 220 / width : 1;
            el.style.transform = `scale(${scale})`;
            return { width, scale };
        };
        fit(root.querySelector('.order-share-poster__roi'));
        fit(root.querySelector('.order-share-poster__pnl'));

        return {
            ok: true,
            symbol: root.querySelector('.order-share-poster__symbol-main strong')?.textContent,
            title: root.querySelector('.order-share-poster__symbol-main span')?.textContent,
            status: root.querySelector('.order-share-poster__trade-info span:nth-child(5)')?.textContent,
            roi: root.querySelector('.order-share-poster__roi bdi')?.textContent,
            pnl: root.querySelector('.order-share-poster__pnl-value bdi')?.textContent,
            asset: root.querySelector('.order-share-poster__pnl-main > span')?.textContent,
            priceLabels: [...root.querySelectorAll('.order-share-poster__prices > div dt')]
                .map((el) => el.textContent).join('|'),
            referralLabel: root.querySelector('.order-share-poster__referral > div > span')?.textContent,
            priceCount: root.querySelectorAll('.order-share-poster__prices > div').length,
            classes: article.className,
            backgroundLoaded: bg ? bg.complete && bg.naturalWidth > 0 : null,
        };
    };
}

// Reads back the values the poster actually shows, so we can detect a Vue
// re-render that would otherwise silently revert our DOM edits.
function readPosterState() {
    const root = document.querySelector('.poster-carousel__item.is-active');
    if (!root) return null;
    const article = root.querySelector('article.order-share-poster');
    const bg = article ? article.querySelector('img.order-share-poster__background') : null;
    const srcOf = (selector) => {
        const img = article ? article.querySelector(selector) : null;
        return img ? (img.getAttribute('src') || img.src) : null;
    };
    return {
        symbol: root.querySelector('.order-share-poster__symbol-main strong')?.textContent ?? null,
        title: root.querySelector('.order-share-poster__symbol-main span')?.textContent ?? null,
        side: root.querySelector('.order-share-poster__side')?.textContent ?? null,
        leverage: root.querySelector('.order-share-poster__trade-info span:nth-of-type(2)')?.textContent ?? null,
        status: root.querySelector('.order-share-poster__trade-info span:nth-child(5)')?.textContent ?? null,
        roi: root.querySelector('.order-share-poster__roi bdi')?.textContent ?? null,
        pnl: root.querySelector('.order-share-poster__pnl-value bdi')?.textContent ?? null,
        asset: root.querySelector('.order-share-poster__pnl-main > span')?.textContent ?? null,
        entryPrice: root.querySelectorAll('.order-share-poster__prices > div')[0]?.querySelector('dd')?.textContent ?? null,
        lastPrice: root.querySelectorAll('.order-share-poster__prices > div')[1]?.querySelector('dd')?.textContent ?? null,
        duration: root.querySelectorAll('.order-share-poster__prices > div')[2]?.querySelector('dd')?.textContent ?? null,
        email: root.querySelector('.order-share-poster__user-meta strong')?.textContent ?? null,
            time: root.querySelector('.order-share-poster__user-meta time, .order-share-poster__time-only')?.textContent ?? null,
        referral: root.querySelector('.order-share-poster__referral strong')?.textContent ?? null,
        priceLabels: [...root.querySelectorAll('.order-share-poster__prices > div dt')]
            .map((el) => el.textContent).join('|'),
        referralLabel: root.querySelector('.order-share-poster__referral > div > span')?.textContent ?? null,
        avatarSrc: srcOf('.order-share-poster__avatar-image, .order-share-poster__avatar img'),
        qrSrc: srcOf('.order-share-poster__referral img'),
        backgroundSrc: bg ? (bg.currentSrc || bg.src) : null,
        backgroundLoaded: bg ? bg.complete && bg.naturalWidth > 0 : null,
    };
}

function imageTimeoutMs() {
    return Number(process.env.POSTER_IMAGE_TIMEOUT_MS || 60000);
}

function actionTimeoutMs() {
    return Number(process.env.POSTER_ACTION_TIMEOUT_MS || 45000);
}

function idleCloseMs() {
    return Number(process.env.POSTER_IDLE_MS || 300000);
}

async function pruneScreenshots(dir, protectedFiles = []) {
    const protectedPaths = new Set(protectedFiles.map((file) => path.resolve(file)));
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const files = await Promise.all(entries
        .filter((entry) => entry.isFile() && /\.png$/i.test(entry.name))
        .map(async (entry) => {
            const file = path.join(dir, entry.name);
            return { file, mtime: (await fs.promises.stat(file)).mtimeMs };
        }));
    files.sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file));
    const keep = new Set(protectedPaths);
    for (const item of files) {
        if (keep.size >= 2) break;
        keep.add(path.resolve(item.file));
    }
    for (const item of files) {
        if (!keep.has(path.resolve(item.file))) await fs.promises.unlink(item.file);
    }
}

// A single warm browser is reused between renders. Chromium startup and the
// offline page replay dominate the render time, so keeping the prepared page
// alive makes repeated bot renders much faster on a weak VPS.
let renderSession = null;
let renderLock = Promise.resolve();
let activeRenders = 0;
let idleTimer = null;

function withRenderLock(task) {
    const run = renderLock.then(task, task);
    renderLock = run.catch(() => {});
    return run;
}

function cancelIdleClose() {
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
}

function scheduleIdleClose() {
    cancelIdleClose();
    const ms = idleCloseMs();
    if (!(ms > 0)) return;
    idleTimer = setTimeout(() => {
        idleTimer = null;
        if (activeRenders !== 0) return;
        withRenderLock(() => closeSession()).catch(() => {});
    }, ms);
    if (idleTimer.unref) idleTimer.unref();
}

async function waitForPosterImages(page, position, options, log) {
    const selectors = [];
    if (options.showPersonalInfo !== false && position.avatarDataUrl) {
        selectors.push('.order-share-poster__avatar-image, .order-share-poster__avatar img');
    }
    if (options.showInviteCode !== false && position.qrDataUrl) {
        selectors.push('.order-share-poster__referral img');
    }
    if (!selectors.length) return true;

    try {
        await page.waitForFunction((list) => {
            const root = document.querySelector('.poster-carousel__item.is-active');
            if (!root) return false;
            return list.every((selector) => {
                const img = root.querySelector(selector);
                return Boolean(img && img.complete && img.naturalWidth > 0);
            });
        }, selectors, { timeout: imageTimeoutMs(), polling: 100 });
        log('Картинки аватара/QR загружены');
        return true;
    } catch {
        log('Не дождался картинок аватара/QR, проверю постер ещё раз');
        return false;
    }
}

async function waitForBackground(page, log) {
    try {
        await page.waitForFunction(() => {
            const bg = document.querySelector('.poster-carousel__item.is-active .order-share-poster__background');
            return bg && bg.complete && bg.naturalWidth > 0;
        }, { timeout: imageTimeoutMs(), polling: 100 });
        log('Фон загружен');
        return true;
    } catch {
        log('Не дождался фона, проверю постер ещё раз');
        return false;
    }
}

async function pageHasPoster(page) {
    try {
        return await page.evaluate(() =>
            Boolean(document.querySelector('.poster-carousel__item.is-active article.order-share-poster')));
    } catch {
        return false;
    }
}

async function preparePage(session, log) {
    const { page } = session;
    log('Открываю страницу...');
    await page.goto('https://bingx.com/ru/perpetual/BTC-USDT', {
        waitUntil: 'load',
        timeout: actionTimeoutMs(),
    }).catch(() => {});

    const authCheck = await page.evaluate(() => ({
        hasUserToken: document.cookie.split('; ').some((x) => x.startsWith('user_token=')),
        hasUid: document.cookie.split('; ').some((x) => x.startsWith('uid=')),
        hasLoginButton: /Войти|Log in|Login/.test(document.body.innerText || ''),
    }));
    if (!authCheck.hasUserToken || !authCheck.hasUid || authCheck.hasLoginButton) {
        throw new Error(`Страница открылась не в авторизованном состоянии: ${JSON.stringify(authCheck)}`);
    }
    log('Авторизация подтверждена');

    await openShareModal(page, log);
    await page.evaluate(() => { if (document.fonts) return document.fonts.ready; });
}

async function createSession(options, log) {
    const authPath = options.authPath || path.join(ROOT, 'secrets', 'auth.json');
    const harPath = options.harPath || path.join(ROOT, 'artifacts', 'bingx-demo.har');
    const authState = buildAuthState({ authPath, identity: options.identity || loadIdentity(), now: Date.now() });
    const har = new HarIndex(harPath);
    const fixtures = createApiFixtures({
        positions: options.positions,
        personalInformation: options.personalInformation,
        permission: options.permission,
    });
    const fontAssets = createFontAssets(path.join(ROOT, 'fixtures', 'fonts'));

    const browser = await chromium.launch({
        headless: !options.headed,
        args: [
            '--force-color-profile=srgb',
            '--disable-lcd-text',
            '--font-render-hinting=none',
            '--disable-dev-shm-usage',
        ],
    });
    const context = await browser.newContext({
        storageState: authState.state,
        viewport: { width: 1440, height: 1000 },
        deviceScaleFactor: 1,
        acceptDownloads: true,
        serviceWorkers: 'block',
    });

    await context.routeWebSocket(/.*/, async (ws) => { try { ws.close(); } catch (e) {} });

    const networkLog = [];
    await installOfflineRoutes(context, { har, fixtures, fontAssets, log: networkLog });

    await context.addInitScript(({ loginSessionId }) => {
        try { localStorage.setItem('swap_trading_mode', '"demo"'); } catch (e) {}
        try { localStorage.setItem('login_session_id', JSON.stringify(loginSessionId || '')); } catch (e) {}
        try {
            const OrigWS = window.WebSocket;
            window.WebSocket = function (url) {
                return { url, readyState: 3, send() {}, close() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; }, onopen: null, onmessage: null, onerror: null, onclose: null };
            };
            window.WebSocket.prototype = OrigWS.prototype;
        } catch (e) {}
    }, { loginSessionId: (options.identity || loadIdentity()).loginSessionId });

    const page = await context.newPage();
    page.setDefaultTimeout(actionTimeoutMs());
    const session = {
        browser,
        context,
        page,
        networkLog,
        headed: Boolean(options.headed),
        createdAt: Date.now(),
        renderCount: 0,
    };
    try {
        await preparePage(session, log);
    } catch (error) {
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
        throw error;
    }
    return session;
}

async function closeSession(session = renderSession) {
    if (!session) return;
    if (renderSession === session) renderSession = null;
    await session.context.close().catch(() => {});
    await session.browser.close().catch(() => {});
}

async function closeRenderer() {
    cancelIdleClose();
    await withRenderLock(() => closeSession());
}

async function ensurePageReady(session, log) {
    if (session.page.isClosed()) throw new Error('Страница рендера закрыта');
    if (await pageHasPoster(session.page)) return;
    log('Постер не найден, открываю окно заново');
    try {
        await openShareModal(session.page, log);
    } catch {
        await preparePage(session, log);
    }
}

async function renderOnPage(session, position, background, posterOptions, options, runStamp, log) {
    const { page } = session;

    await applyPosterOptions(page, posterOptions, log);

    const result = await page.evaluate(pageEvaluate(position, background, posterOptions), { position, background, options: posterOptions });
    if (!result.ok) throw new Error(`Не удалось изменить постер: ${result.error}`);
    log('Постер заполнен:', JSON.stringify(result));

    if (background.dataUrl) await waitForBackground(page, log);
    await waitForPosterImages(page, position, posterOptions, log);

    await page.waitForTimeout(400);

    const expected = {
        symbol: position.displaySymbol,
        title: position.typeLabel,
        side: position.language === 'en'
            ? (position.side === 'long' ? 'Long' : 'Short')
            : position.sideText,
        leverage: position.leverage,
        status: position.statusText,
        roi: posterOptions.showRoi === false ? null : position.roiText,
        pnl: posterOptions.showPnl === false ? null : position.pnlText,
        asset: posterOptions.showPnl === false ? null : position.pnlAsset,
        entryPrice: position.entryPrice,
        lastPrice: position.lastPrice,
        duration: posterOptions.showHoldingDuration === false ? null : position.duration,
        priceLabels: (position.language === 'en'
            ? ['Entry price', 'Last price', 'Holding duration']
            : ['Цена входа', 'Последняя цена', 'Длительность удержания'])
            .slice(0, posterOptions.showHoldingDuration === false ? 2 : 3)
            .join('|'),
        referralLabel: posterOptions.showInviteCode === false
            ? null
            : (position.language === 'en' ? 'Referral code' : 'Реферальный код'),
        email: posterOptions.showPersonalInfo === false ? null : position.email,
        time: position.time,
        referral: posterOptions.showInviteCode === false ? null : position.referral,
        avatarSrc: posterOptions.showPersonalInfo === false ? null : position.avatarDataUrl,
        qrSrc: posterOptions.showInviteCode === false ? null : position.qrDataUrl,
        backgroundSrc: background.dataUrl || null,
    };
    const expectedKeys = Object.keys(expected);
    const matches = (state) => Boolean(state) &&
        expectedKeys.every((key) => expected[key] === null || state[key] === expected[key]) &&
        (posterOptions.showRoi !== false || state.roi === null) &&
        (posterOptions.showPnl !== false || state.pnl === null);

    let state = await page.evaluate(readPosterState);
    if (!matches(state)) {
        log('Постер перерисовался после правок, применяю значения повторно');
        await page.evaluate(pageEvaluate(position, background, posterOptions), { position, background, options: posterOptions });
        if (background.dataUrl) await waitForBackground(page, log);
        await waitForPosterImages(page, position, posterOptions, log);
        await page.waitForTimeout(300);
        state = await page.evaluate(readPosterState);
    }
    if (!matches(state)) {
        const bad = expectedKeys.filter((key) => expected[key] !== null && state && state[key] !== expected[key]);
        const summary = Object.fromEntries(Object.entries(state || {}).map(([key, value]) => {
            if (typeof value === 'string' && value.startsWith('data:')) {
                return [key, `[изображение скрыто, ${value.length} символов]`];
            }
            return [key, typeof value === 'string' && value.length > 160 ? `${value.slice(0, 157)}...` : value];
        }));
        throw new Error(`Постер не сохранил значения (${bad.join(', ')}): ${JSON.stringify(summary)}`);
    }
    log('Значения постера проверены');

    const screenshotsDir = options.screenshotsDir || path.join(ROOT, 'screenshots');
    await fs.promises.mkdir(screenshotsDir, { recursive: true });

    const screenshotPath = options.screenshotPath || path.join(screenshotsDir, `offline-v2-modified-${runStamp}.png`);
    if (options.screenshot !== false) {
        await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    const pngPath = options.outputPath || path.join(screenshotsDir, `offline-v2-${runStamp}.png`);
    log('Сохраняю проверенный DOM постера в PNG...');
    const poster = page.locator('[data-local-poster-capture]');
    try {
        // Capture a clone outside the carousel: scaling in place leaves it
        // clipped by the modal, producing a screenshot of the surrounding UI.
        await page.evaluate(() => {
            const source = document.querySelector('.poster-carousel__item.is-active article.order-share-poster');
            if (!source) throw new Error('Постер для снимка не найден');
            const clone = source.cloneNode(true);
            clone.setAttribute('data-local-poster-capture', '');
            clone.style.setProperty('position', 'fixed', 'important');
            clone.style.setProperty('left', '0', 'important');
            clone.style.setProperty('top', '0', 'important');
            clone.style.setProperty('transform', 'none', 'important');
            clone.style.setProperty('zoom', '3', 'important');
            clone.style.setProperty('z-index', '2147483647', 'important');
            // Match the site's original export: square corners and untruncated
            // identity text, including a timestamp on a single line.
            clone.style.setProperty('border-radius', '0', 'important');
            for (const el of clone.querySelectorAll('.order-share-poster__user-meta, .order-share-poster__user-meta strong, .order-share-poster__user-meta time')) {
                el.style.setProperty('overflow', 'visible', 'important');
                el.style.setProperty('text-overflow', 'clip', 'important');
                el.style.setProperty('white-space', 'nowrap', 'important');
            }
            const userMeta = clone.querySelector('.order-share-poster__user-meta');
            if (userMeta) userMeta.style.setProperty('transform', 'translateY(-6px)', 'important');
            document.body.appendChild(clone);
        });
        await poster.locator('img').evaluateAll((images) =>
            Promise.all(images.map((img) => img.decode().catch(() => {}))));
        const captureState = await poster.evaluate((el) => ({
            roi: el.querySelector('.order-share-poster__roi bdi')?.textContent ?? null,
            pnl: el.querySelector('.order-share-poster__pnl-value bdi')?.textContent ?? null,
            width: el.getBoundingClientRect().width,
            height: el.getBoundingClientRect().height,
        }));
        if ((expected.roi !== null && captureState.roi !== expected.roi) ||
            (expected.pnl !== null && captureState.pnl !== expected.pnl) ||
            (posterOptions.showRoi === false && captureState.roi !== null) ||
            (posterOptions.showPnl === false && captureState.pnl !== null) ||
            Math.round(captureState.width) !== 960 || Math.round(captureState.height) !== 1176) {
            throw new Error(`Неверное содержимое постера для снимка: ${JSON.stringify(captureState)}`);
        }
        await poster.screenshot({ path: pngPath, scale: 'css', timeout: imageTimeoutMs() });
    } finally {
        await poster.evaluate((el) => el.remove()).catch(() => {});
    }
    log('PNG сохранён:', pngPath);
    const savedInDirectory = [pngPath, ...(options.screenshot === false ? [] : [screenshotPath])]
        .filter((file) => path.dirname(path.resolve(file)) === path.resolve(screenshotsDir));
    await pruneScreenshots(screenshotsDir, savedInDirectory);

    const counts = {};
    for (const item of session.networkLog) counts[item.kind] = (counts[item.kind] || 0) + 1;
    log('Сеть:', JSON.stringify(counts));

    session.renderCount += 1;
    return {
        ok: true,
        png: pngPath,
        screenshot: options.screenshot === false ? null : screenshotPath,
        position,
        background: { kind: background.kind, index: background.index, url: background.url },
        posterLabels: {
            prices: state.priceLabels.split('|'),
            referral: state.referralLabel,
        },
        network: counts,
        networkLog: session.networkLog.slice(),
        reusedBrowser: session.renderCount > 1,
        renderCount: session.renderCount,
    };
}

async function renderAttempt(position, background, options, log) {
    const headed = Boolean(options.headed);
    let session = renderSession;
    if (session && session.headed !== headed) {
        await closeSession(session);
        session = null;
    }
    if (!session) {
        session = await createSession(options, log);
        renderSession = session;
    }

    session.networkLog.length = 0;
    const runStamp = stamp();
    try {
        await ensurePageReady(session, log);
        return await renderOnPage(session, position, background, options.posterOptions, options, runStamp, log);
    } catch (error) {
        await closeSession(session);
        throw error;
    }
}

async function generateShareImage(options = {}) {
    const verbose = options.verbose !== false;
    const log = createLogger(verbose);
    const identity = options.identity || loadIdentity();
    const position = normalizePosition(options.position || options.values || {}, identity);
    if (options.typeLabel) position.typeLabel = options.typeLabel;
    const background = await resolveBackground(position, options, log);

    const posterOptions = {
        showRoi: options.showRoi,
        showPnl: options.showPnl,
        showPersonalInfo: options.showPersonalInfo,
        showInviteCode: options.showInviteCode,
        showHoldingDuration: options.showHoldingDuration,
    };
    // The modal refuses to disable both metrics. Keep the effective state in
    // sync so the DOM edit/verification also applies the ROI value.
    if (posterOptions.showRoi === false && posterOptions.showPnl === false) {
        posterOptions.showRoi = true;
        log('ROI и PNL нельзя выключить одновременно: ROI включён');
    }
    const attemptOptions = { ...options, identity, posterOptions };

    activeRenders += 1;
    cancelIdleClose();
    try {
        return await withRenderLock(async () => {
            if (options.fresh) await closeSession();
            try {
                return await renderAttempt(position, background, attemptOptions, log);
            } catch (error) {
                log('Рендер не удался, перезапускаю браузер:', error.message);
                await closeSession();
                return await renderAttempt(position, background, attemptOptions, log);
            }
        });
    } finally {
        activeRenders -= 1;
        if (activeRenders === 0) scheduleIdleClose();
    }
}

if (require.main === module) {
    const headed = process.argv.includes('--headed');
    const quick = process.argv.find((arg) => arg.startsWith('--json='));
    const jsonFile = process.argv.find((arg) => arg.startsWith('--json-file='));
    let position;
    try {
        if (jsonFile) {
            const raw = fs.readFileSync(jsonFile.slice('--json-file='.length), 'utf8').replace(/^\uFEFF/, '');
            position = JSON.parse(raw);
        } else if (quick) {
            position = JSON.parse(quick.slice('--json='.length));
        }
    } catch (error) {
        console.error('FATAL: --json / --json-file must be valid JSON');
        process.exit(1);
    }
    generateShareImage({ headed, position })
        .then(async (r) => {
            console.log('\n=== ГОТОВО ===', JSON.stringify({ ok: r.ok, png: r.png, background: r.background }, null, 2));
            await closeRenderer();
        })
        .catch(async (e) => {
            console.error('FATAL:', e.message);
            await closeRenderer();
            process.exit(1);
        });
}

module.exports = { generateShareImage, closeRenderer, ROOT };
