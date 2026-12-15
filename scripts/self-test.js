// Fast checks for the parameter layer, background library, profiles and bot
// helpers. Run with --render to also produce real posters (cold + warm).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    normalizePosition,
    computeMetrics,
    parseNumber,
    formatMoscow,
    DEFAULT_VOLUME,
    DEFAULT_COMMISSION,
} = require('../lib/position');
const { BackgroundLibrary } = require('../lib/backgrounds');
const { AdminStore } = require('../lib/admin-store');
const { PosterProfile } = require('../lib/poster-profile');
const { ProfileStore } = require('../lib/poster-profiles');
const { resolveImageSource, saveImageBuffer, toStoredPath } = require('../lib/image-assets');
const { parseQuick, buildPreview, handleMessage, mergeQuick } = require('../bot/index');
const { TelegramApi } = require('../lib/telegram-api');

const ROOT = path.resolve(__dirname, '..');
const IDENTITY = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'identity.json'), 'utf8'));

const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
);

function pngDimensions(file) {
    const png = fs.readFileSync(file);
    assert.strictEqual(png.toString('hex', 0, 8), '89504e470d0a1a0a', 'expected PNG output');
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function testNumbers() {
    assert.strictEqual(parseNumber('1,28', 'roi'), 1.28);
    assert.strictEqual(parseNumber('58,883.3', 'price'), 58883.3);
    assert.strictEqual(parseNumber('58,883', 'price'), 58883);
    assert.strictEqual(parseNumber('0,123', 'roi'), 0.123);
    assert.strictEqual(parseNumber('-88.12', 'pnl'), -88.12);
    assert.strictEqual(parseNumber('20x', 'leverage'), 20);
    assert.strictEqual(parseNumber('12.5%', 'roi'), 12.5);
    assert.strictEqual(formatMoscow(new Date('2026-12-02T05:11:06Z')), '2026-12-02 08:11:06');
    assert.strictEqual(
        normalizePosition({ time: '2026-12-14 09:41:49' }, IDENTITY).time,
        '2026-12-14 09:41:49',
        'poster should display the exact date entered in WebApp',
    );
    console.log('numbers ok');
}

async function testTelegramPollingRetry() {
    const originalFetch = global.fetch;
    let attempts = 0;
    global.fetch = async () => {
        attempts += 1;
        if (attempts < 3) throw new TypeError('fetch failed');
        return {
            ok: true,
            async json() {
                return { ok: true, result: [] };
            },
        };
    };
    try {
        const api = new TelegramApi('test-token');
        const updates = await api.getUpdates(0, 0);
        assert.deepStrictEqual(updates, []);
        assert.strictEqual(attempts, 3);
    } finally {
        global.fetch = originalFetch;
    }
    console.log('telegram polling retry ok');
}

function testPositions() {
    // The user's reference example: 1000 USDT, +10%, 1x, 0% commission => 100.
    const example = normalizePosition({
        symbol: 'BTCUSDT', side: 'long', leverage: 1,
        entryPrice: 100, lastPrice: 110, volume: 1000, commission: 0,
    }, IDENTITY);
    assert.strictEqual(example.pnlText, '+100.00');
    assert.strictEqual(example.roiText, '+10.00%');
    assert.strictEqual(example.volume, 1000);
    assert.strictEqual(example.fees, 0);

    // PNL/ROI match unrealized exchange metrics and exclude fees.
    // Round-trip fee estimate uses the entry and exit notionals independently.
    const defaults = normalizePosition({
        symbol: 'BTCUSDT', side: 'long', leverage: 1,
        entryPrice: 100, lastPrice: 110,
    }, IDENTITY);
    assert.strictEqual(defaults.volume, DEFAULT_VOLUME);
    assert.strictEqual(defaults.commission, DEFAULT_COMMISSION);
    assert.strictEqual(defaults.pnlText, '+100.00');
    assert.strictEqual(defaults.roiText, '+10.00%');
    assert.strictEqual(defaults.fees, 1.05);
    assert.strictEqual(defaults.netPnlText, '+98.95');
    assert.strictEqual(defaults.netRoiText, '+9.90%');

    // Volume is the user's margin. Leverage scales PNL and fees.
    const positive = normalizePosition({
        symbol: 'eth-usdt', side: 'long', leverage: 10,
        entryPrice: '3,125.4', lastPrice: 3456.7, volume: 1000,
        duration: '1D 2H 3M 4S', backgroundIndex: 3,
    }, IDENTITY);
    assert.strictEqual(positive.displaySymbol, 'ETHUSDT');
    assert.strictEqual(positive.leverage, '10x');
    assert.strictEqual(normalizePosition({ leverage: '25X' }, IDENTITY).leverage, '25X');
    assert.strictEqual(normalizePosition({ leverage: '3.5x' }, IDENTITY).leverage, '3.5x');
    assert.strictEqual(normalizePosition({ language: 'en' }, IDENTITY).typeLabel, 'Perp');
    assert.strictEqual(positive.margin, 1000);
    assert.strictEqual(positive.notional, 10000);
    assert.strictEqual(positive.roiText, '+106.00%');
    assert.strictEqual(positive.pnlText, '+1,060.02');
    assert.strictEqual(positive.feesText, '+10.53');
    assert.strictEqual(positive.netPnlText, '+1,049.49');
    assert.strictEqual(positive.entryPrice, '3,125.4');
    assert.strictEqual(positive.backgroundKind, 'positive');
    assert.strictEqual(positive.isPositive, true);
    assert.strictEqual(positive.isLong, true);
    assert.strictEqual(positive.typeLabel, 'Бессрочн.');
    assert.strictEqual(positive.pnlAsset, 'USDT');

    const negative = normalizePosition({
        symbol: 'BTCUSDT', side: 'short', leverage: 10,
        entryPrice: 58883.3, lastPrice: 59235.6, volume: 1000,
        backgroundIndex: 7,
    }, IDENTITY);
    assert.strictEqual(negative.roiText, '-5.98%');
    assert.strictEqual(negative.pnlText, '-59.83');
    assert.strictEqual(negative.feesText, '+10.03');
    assert.strictEqual(negative.netPnlText, '-69.86');
    assert.strictEqual(negative.sideText, 'Шорт');
    assert.strictEqual(negative.backgroundKind, 'negative');
    assert.strictEqual(negative.isPositive, false);
    assert.strictEqual(negative.isLong, false);

    const precisePrice = normalizePosition({
        side: 'long', leverage: 1,
        entryPrice: '0.000000001',
        lastPrice: '0.00000000101',
        volume: 1000,
    }, IDENTITY);
    assert.strictEqual(precisePrice.entryPrice, '0.000000001');
    assert.strictEqual(precisePrice.lastPrice, '0.00000000101');
    assert.strictEqual(precisePrice.pnlText, '+10.00');
    assert.strictEqual(precisePrice.roiText, '+1.00%');
    const ultraPrecisePrice = normalizePosition({
        side: 'long', leverage: 1,
        entryPrice: '0.000000000000000001',
        lastPrice: '0.00000000000000000101',
        volume: 1000,
    }, IDENTITY);
    assert.strictEqual(ultraPrecisePrice.entryPrice, '0.000000000000000001');
    assert.strictEqual(ultraPrecisePrice.lastPrice, '0.00000000000000000101');

    // margin= is an alias for the user's own funds (same as volume).
    const byMargin = normalizePosition({
        symbol: 'BTCUSDT', side: 'long', leverage: 10,
        entryPrice: 100, lastPrice: 110, margin: 100, commission: 0,
    }, IDENTITY);
    assert.strictEqual(byMargin.volume, 100);
    assert.strictEqual(byMargin.margin, 100);
    assert.strictEqual(byMargin.notional, 1000);
    assert.strictEqual(byMargin.pnlText, '+100.00');
    assert.strictEqual(byMargin.roiText, '+100.00%');

    const seconds = normalizePosition({ duration: 93784, volume: 1000 }, IDENTITY);
    assert.strictEqual(seconds.duration, '1D 2H 3M 4S');

    const custom = normalizePosition({
        volume: 1000,
        typeLabel: 'Test title',
        pnlAsset: 'USDC',
        statusText: 'Закрыта',
        email: 'test@example.com',
        time: '2026-12-02 08:11:06',
        referral: 'ABC123',
    }, IDENTITY);
    assert.strictEqual(custom.typeLabel, 'Test title');
    assert.strictEqual(custom.pnlAsset, 'USDC');
    assert.strictEqual(custom.statusText, 'Закрыта');
    assert.strictEqual(custom.email, 'test@example.com');
    assert.strictEqual(custom.time, '2026-12-02 08:11:06');
    assert.strictEqual(custom.referral, 'ABC123');

    assert.throws(() => computeMetrics({
        side: 'long', entryPrice: 100, lastPrice: 110, volume: 1000, commission: -1, leverage: 1,
    }));
    console.log('positions ok');
}

function testBackgrounds() {
    const library = new BackgroundLibrary({
        configPath: path.join(ROOT, 'config', 'backgrounds.json'),
        cacheDir: path.join(ROOT, 'fixtures', 'backgrounds'),
    });
    assert.strictEqual(library.count('positive'), 7);
    assert.strictEqual(library.count('negative'), 7);
    for (const kind of ['positive', 'negative']) {
        for (const item of library.list(kind)) {
            assert.ok(fs.existsSync(item.file), `missing background ${kind}#${item.index}: ${item.file}`);
            assert.ok(fs.statSync(item.file).size > 1000);
        }
    }
    assert.strictEqual(library.resolve('positive', 3).index, 3);
    assert.throws(() => library.resolve('positive', 8));
    const item = library.resolve('positive', 1);
    const first = library.dataUrl(item);
    assert.ok(first.startsWith('data:image/'));
    assert.strictEqual(library.dataUrl(item), first, 'data URL should be cached');
    console.log('backgrounds ok');
}

function testAdminStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingx-admins-'));
    const file = path.join(dir, 'admins.json');
    try {
        const store = new AdminStore({ file, ownerId: 111, seed: [222] });
        const secondInstance = new AdminStore({ file, ownerId: 111, seed: [222] });
        assert.ok(store.has(111));
        assert.ok(store.has(222));
        store.add(333);
        assert.ok(secondInstance.has(333), 'other store instance should observe newly added admin');
        assert.ok(secondInstance.list().includes(333));
        store.remove(222);
        assert.ok(!secondInstance.has(222), 'other store instance should observe removed admin');
        assert.ok(!secondInstance.list().includes(222));
        secondInstance.add(444);
        assert.ok(store.has(444), 'store instance should observe admin added by another instance');
        secondInstance.remove(333);
        assert.ok(!store.has(333), 'store instance should observe admin removed by another instance');
        assert.throws(() => store.remove(111));
        const reloaded = new AdminStore({ file, ownerId: 111, seed: [222] });
        assert.ok(reloaded.has(444));
        assert.ok(!reloaded.has(333));
        assert.ok(!reloaded.has(222), 'removed seed admin should stay removed');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('admins ok');
}

function testProfile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingx-profile-'));
    const file = path.join(dir, 'profile.json');
    try {
        const profile = new PosterProfile({ file, identity: IDENTITY });
        assert.strictEqual(profile.get().title, 'Бессрочн.');
        assert.strictEqual(profile.get().email, IDENTITY.email);
        assert.strictEqual(profile.get().volume, 1000);
        assert.strictEqual(profile.get().commission, 0.05);
        profile.set({ title: 'Custom', pnlAsset: 'USDC', email: 'x@y.z', volume: 2500, commission: 0.1 });
        profile.toggleOption('roi');
        assert.strictEqual(profile.get().title, 'Custom');
        assert.strictEqual(profile.get().volume, 2500);
        assert.strictEqual(profile.get().commission, 0.1);
        assert.strictEqual(profile.get().options.roi, false);
        const reloaded = new PosterProfile({ file, identity: IDENTITY });
        assert.strictEqual(reloaded.get().title, 'Custom');
        assert.strictEqual(reloaded.get().volume, 2500);
        assert.strictEqual(reloaded.get().options.roi, false);
        reloaded.reset();
        assert.strictEqual(reloaded.get().title, 'Бессрочн.');
        assert.strictEqual(reloaded.get().volume, 1000);
        assert.strictEqual(reloaded.get().commission, 0.05);
        assert.strictEqual(reloaded.get().options.roi, true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('profile ok');
}

function testProfiles() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingx-profiles-'));
    try {
        const store = new ProfileStore({ dir, identity: IDENTITY });
        store.get(111).set({ title: 'User A', volume: 500 });
        store.get(222).set({ title: 'User B', volume: 2000, commission: 0.02 });
        assert.strictEqual(store.get(111).get().title, 'User A');
        assert.strictEqual(store.get(111).get().volume, 500);
        assert.strictEqual(store.get(222).get().title, 'User B');
        assert.strictEqual(store.get(222).get().volume, 2000);
        assert.strictEqual(store.get(222).get().commission, 0.02);
        assert.strictEqual(store.get(111).get().commission, 0.05);

        const reloaded = new ProfileStore({ dir, identity: IDENTITY });
        assert.strictEqual(reloaded.get(111).get().title, 'User A');
        assert.strictEqual(reloaded.get(222).get().title, 'User B');
        assert.deepStrictEqual(reloaded.list().sort(), [111, 222]);
        assert.throws(() => store.get('bad'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('profiles ok');
}

async function testImages() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingx-images-'));
    try {
        const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
        assert.strictEqual(await resolveImageSource(dataUrl), dataUrl);
        const saved = saveImageBuffer(TINY_PNG, { dir, prefix: 'avatar' });
        assert.ok(fs.existsSync(saved.file));
        const fromFile = await resolveImageSource(saved.file);
        assert.ok(fromFile.startsWith('data:image/png;base64,'));
        const portable = toStoredPath(path.join(ROOT, 'data', 'assets', '965425988', 'image.png'));
        assert.strictEqual(portable, 'data/assets/965425988/image.png');
        const copied = saveImageBuffer(TINY_PNG, { dir, prefix: 'portable' });
        const windowsProfilePath = `C:\\Users\\OldHost\\project\\data\\assets\\111\\${path.basename(copied.file)}`;
        const fromWindowsProfile = await resolveImageSource(windowsProfilePath, { assetDir: dir });
        assert.ok(fromWindowsProfile.startsWith('data:image/png;base64,'));
        assert.strictEqual(await resolveImageSource('-'), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('images ok');
}

function testBotHelpers() {
    const quick = parseQuick(
        ' BTCUSDT long 10 58883.3 59235.6 1000 0.05% "0D 4H 35M 5S" bg=3 roi=0 pnl=1 ' +
        'title="Test title" asset=USDC status=Закрыта email=test@example.com ' +
        'time="2026-12-02 08:11:06" ref=ABC123 avatar=https://example.com/a.png qr=https://example.com/q.png',
    );
    assert.strictEqual(quick.symbol, 'BTCUSDT');
    assert.strictEqual(quick.volume, '1000');
    assert.strictEqual(quick.commission, '0.05%');
    assert.strictEqual(quick.duration, '0D 4H 35M 5S');
    assert.strictEqual(quick.backgroundIndex, 3);
    assert.strictEqual(quick.options.roi, false);
    assert.strictEqual(quick.options.pnl, true);
    assert.strictEqual(quick.overrides.title, 'Test title');
    assert.strictEqual(quick.overrides.pnlAsset, 'USDC');
    assert.strictEqual(quick.overrides.statusText, 'Закрыта');
    assert.strictEqual(quick.overrides.email, 'test@example.com');
    assert.strictEqual(quick.overrides.time, '2026-12-02 08:11:06');
    assert.strictEqual(quick.overrides.referral, 'ABC123');
    assert.strictEqual(quick.overrides.avatar, 'https://example.com/a.png');
    assert.strictEqual(quick.overrides.qr, 'https://example.com/q.png');

    const byKeyword = parseQuick('BTCUSDT long 10 100 110 volume=500 commission=0.02 bg=4');
    assert.strictEqual(byKeyword.volume, '500');
    assert.strictEqual(byKeyword.commission, '0.02');
    assert.strictEqual(byKeyword.backgroundIndex, 4);

    const byMargin = parseQuick('BTCUSDT short 10 58883.3 59235.6 margin=100 3');
    assert.strictEqual(byMargin.margin, '100');
    assert.strictEqual(byMargin.volume, undefined);
    assert.strictEqual(byMargin.backgroundIndex, 3);

    // Volume and commission are optional: defaults come from the profile.
    const minimal = parseQuick('BTCUSDT long 1 100 110');
    assert.strictEqual(minimal.volume, undefined);
    assert.strictEqual(minimal.commission, undefined);

    assert.throws(() => parseQuick('BTCUSDT long 10 58883.3 59235.6 volume=100 margin=100'));
    assert.throws(() => parseQuick('BTCUSDT long 10 58883.3 59235.6 100 0.05% commission=0.02'));
    assert.throws(() => parseQuick('BTCUSDT long 10 58883.3 59235.6 0.1 pg=2'));

    const profile = {
        title: 'Бессрочн.',
        pnlAsset: 'USDT',
        statusText: 'Активна',
        email: IDENTITY.email,
        time: null,
        referral: IDENTITY.referral,
        volume: 1000,
        commission: 0.05,
        avatar: null,
        qr: null,
        options: { roi: true, pnl: true, personal: true, ref: true, hold: true },
    };

    const example = buildPreview(parseQuick('BTCUSDT long 1 100 110 1000 commission=0 2'), profile);
    assert.ok(example.text.includes('+100.00'));
    assert.ok(example.text.includes('+10.00%'));
    assert.ok(example.text.includes('Объём: 1,000 USDT'));
    assert.ok(example.text.includes('Комиссия: 0%'));
    assert.ok(example.text.includes('положительный #2'));

    const fallback = buildPreview(parseQuick('BTCUSDT long 1 100 110'), profile);
    assert.ok(fallback.text.includes('+10.00%'));
    assert.ok(fallback.text.includes('+100.00 USDT'));

    const negative = buildPreview(parseQuick('BTCUSDT short 1 100 110 1000 commission=0 bg=7'), profile);
    assert.ok(negative.text.includes('-100.00'));
    assert.ok(negative.text.includes('-10.00%'));
    assert.ok(negative.text.includes('отрицательный #7'));
    console.log('bot helpers ok');
}

async function testBotFlow() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingx-flow-'));
    const store = new AdminStore({
        file: path.join(dir, 'admins.json'),
        ownerId: 111,
        seed: [222],
    });
    const profiles = new ProfileStore({ dir: path.join(dir, 'profiles'), identity: IDENTITY });
    const sent = [];
    let downloadBuffer = Buffer.alloc(0);
    const api = {
        async sendMessage(chatId, text) {
            sent.push({ type: 'message', chatId, text });
        },
        async sendChatAction() {},
        async sendDocument(chatId, file, options = {}) {
            sent.push({ type: 'document', chatId, file, caption: options.caption || '' });
        },
        async getFile() {
            return { file_path: 'fake-file' };
        },
        async downloadFile() {
            return downloadBuffer;
        },
    };
    const message = (id, text) => ({ chat: { id }, from: { id }, text });
    const { closeRenderer } = require('../scripts/replay-fully-offline-v2');

    try {
        await handleMessage(api, store, profiles, message(111, '/set title=UserA volume=1000 commission=0'));
        await handleMessage(api, store, profiles, message(222, '/set title=UserB volume=5000 commission=0'));
        assert.strictEqual(profiles.get(111).get().title, 'UserA');
        assert.strictEqual(profiles.get(111).get().volume, 1000);
        assert.strictEqual(profiles.get(222).get().title, 'UserB');
        assert.strictEqual(profiles.get(222).get().volume, 5000);

        sent.length = 0;
        await handleMessage(api, store, profiles, message(111, '/set roi=0 pnl=0'));
        assert.ok(sent.some((item) => item.type === 'message' && item.text.includes('нельзя выключить одновременно')));
        assert.strictEqual(profiles.get(111).get().options.roi, true);
        assert.strictEqual(profiles.get(111).get().options.pnl, true);

        sent.length = 0;
        // Two admins send /quick at the same time. The bot must answer both,
        // use each user's own defaults and serialize the two renders.
        await Promise.all([
            handleMessage(api, store, profiles, message(111, '/quick BTCUSDT long 1 100 110 bg=1 title=Saved email=a@example.com')),
            handleMessage(api, store, profiles, message(222, '/quick ETHUSDT short 2 200 190 bg=2')),
        ]);

        // Include the early "Генерирую" messages but only inspect results.
        const documents = sent.filter((item) => item.type === 'document');
        assert.strictEqual(documents.length, 2, 'both users should get a poster');
        const first = documents.find((item) => item.chatId === 111);
        const second = documents.find((item) => item.chatId === 222);
        assert.ok(first && second, 'each poster must go to its own chat');
        assert.ok(first.caption.includes('+100.00'));
        assert.ok(first.caption.includes('+10.00%'));
        assert.ok(second.caption.includes('+500.00'));
        assert.ok(second.caption.includes('+10.00%'));
        assert.ok(fs.statSync(first.file).size > 10000);
        assert.ok(fs.statSync(second.file).size > 10000);
        assert.ok(!sent.some((item) => item.type === 'message' && item.text.includes('Не удалось')));

        assert.strictEqual(profiles.get(111).get().title, 'Saved');
        assert.strictEqual(profiles.get(111).get().email, 'a@example.com');
        assert.strictEqual(profiles.get(111).get().backgroundIndex, 1);
        assert.strictEqual(profiles.get(222).get().backgroundIndex, 2);
        const next = mergeQuick(parseQuick('BTCUSDT long 1 100 110'), profiles.get(111).get());
        assert.strictEqual(next.position.typeLabel, 'Saved');
        assert.strictEqual(next.position.email, 'a@example.com');
        assert.strictEqual(next.position.backgroundIndex, 1);
        assert.strictEqual(profiles.get(222).get().title, 'UserB');
        assert.deepStrictEqual(profiles.list().sort(), [111, 222]);

        // A long inline data URL is rejected with a clear instruction.
        sent.length = 0;
        const huge = `data:image/png;base64,${'A'.repeat(4000)}`;
        await handleMessage(api, store, profiles, message(111, `/set qr=${huge}`));
        assert.ok(sent.some((item) => item.type === 'message' && item.text.includes('слишком длинная')));
        assert.strictEqual(profiles.get(111).get().qr, null);

        // A .txt document is the fallback for a data URL that does not fit in
        // a Telegram message. The bot must validate and store it as an image.
        sent.length = 0;
        downloadBuffer = Buffer.from(`\uFEFFdata:image/png;base64,${TINY_PNG.toString('base64')}\n`, 'utf8');
        await handleMessage(api, store, profiles, {
            chat: { id: 222 },
            from: { id: 222 },
            caption: '/qr',
            document: { file_id: 'qr-txt', mime_type: 'text/plain', file_name: 'qr.txt' },
        });
        const savedQr = profiles.get(222).get().qr;
        assert.ok(savedQr && fs.existsSync(savedQr), 'txt QR source should be saved as a file');
        assert.ok(savedQr.replace(/\\/g, '/').includes('data/assets/222/'));
        assert.ok(!sent.some((item) => item.type === 'message' && item.text.includes('Не удалось')));

        console.log('bot flow ok: concurrent users isolated');
    } finally {
        await closeRenderer();
        fs.rmSync(path.join(ROOT, 'data', 'assets', '222'), { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function testRender() {
    const { generateShareImage, closeRenderer } = require('../scripts/replay-fully-offline-v2');
    try {
        const started = Date.now();
        const result = await generateShareImage({
            position: {
                symbol: 'TESTUSDT', side: 'long', leverage: 3,
                entryPrice: 100.5, lastPrice: 105.6, volume: 1000,
                commission: 0.05,
                duration: '0D 1H 2M 3S', backgroundIndex: 1,
                language: 'en',
                typeLabel: 'Test title', pnlAsset: 'USDC', statusText: 'Закрыта',
                email: 'test@example.com', time: '2026-12-02 08:11:06', referral: 'ABC123',
            },
            screenshot: false,
            verbose: false,
        });
        const coldMs = Date.now() - started;
        assert.ok(result.ok);
        assert.ok(fs.statSync(result.png).size > 10000);
        assert.deepStrictEqual(pngDimensions(result.png), { width: 960, height: 1176 });
        assert.strictEqual(result.position.roiText, '+15.22%');
        assert.strictEqual(result.position.pnlText, '+152.24');
        assert.strictEqual(result.position.typeLabel, 'Test title');
        assert.strictEqual(result.position.pnlAsset, 'USDC');
        assert.strictEqual(result.position.statusText, 'Закрыта');
        assert.strictEqual(result.position.email, 'test@example.com');
        assert.strictEqual(result.position.time, '2026-12-02 08:11:06');
        assert.strictEqual(result.position.referral, 'ABC123');
        assert.deepStrictEqual(result.posterLabels, {
            prices: ['Entry price', 'Last price', 'Holding duration'],
            referral: 'Referral code',
        });
        assert.strictEqual(result.background.kind, 'positive');
        assert.strictEqual(result.background.index, 1);
        assert.strictEqual(result.network.blocked || 0, 0);
        assert.strictEqual(result.reusedBrowser, false);
        console.log(`render cold ok in ${coldMs}ms:`, result.png);

        const warmStarted = Date.now();
        const warm = await generateShareImage({
            position: {
                symbol: 'WARMUSDT', side: 'short', leverage: 5,
                entryPrice: 200, lastPrice: 190, volume: 500,
                commission: 0.02,
                backgroundIndex: 2,
            },
            screenshot: false,
            verbose: false,
        });
        const warmMs = Date.now() - warmStarted;
        assert.deepStrictEqual(pngDimensions(warm.png), { width: 960, height: 1176 });
        assert.strictEqual(warm.position.pnlText, '+125.00');
        assert.strictEqual(warm.position.roiText, '+25.00%');
        assert.deepStrictEqual(warm.posterLabels, {
            prices: ['Цена входа', 'Последняя цена', 'Длительность удержания'],
            referral: 'Реферальный код',
        });
        assert.strictEqual(warm.reusedBrowser, true);
        assert.strictEqual(warm.network.blocked || 0, 0);
        console.log(`render warm ok in ${warmMs}ms:`, warm.png);

        const pnlOnly = await generateShareImage({
            position: {
                symbol: 'BTCUSDT', side: 'long', leverage: 10,
                entryPrice: 1000, lastPrice: 1100, volume: 1000,
                commission: 0.05, backgroundIndex: 1,
            },
            showRoi: false, showPnl: true, screenshot: false, verbose: false,
        });
        assert.strictEqual(pnlOnly.position.pnlText, '+1,000.00');
        const roiOnly = await generateShareImage({
            position: {
                symbol: 'BTCUSDT', side: 'long', leverage: 10,
                entryPrice: 1000, lastPrice: 1100, volume: 1000,
                commission: 0.05, backgroundIndex: 1,
            },
            showRoi: true, showPnl: false, screenshot: false, verbose: false,
        });
        assert.strictEqual(roiOnly.position.roiText, '+100.00%');

        const hiddenOptionalLabels = await generateShareImage({
            position: {
                symbol: 'BTCUSDT', side: 'long', leverage: 5,
                entryPrice: 42646.2, lastPrice: 47642.2, volume: 1000,
                commission: 0.05, backgroundIndex: 1, language: 'en',
                time: '2026-12-14 09:41:49',
            },
            showPersonalInfo: false,
            showHoldingDuration: false,
            showInviteCode: false,
            screenshot: false,
            verbose: false,
        });
        assert.deepStrictEqual(hiddenOptionalLabels.posterLabels, {
            prices: ['Entry price', 'Last price'],
            referral: null,
        });
        assert.strictEqual(fs.readdirSync(path.join(ROOT, 'screenshots')).filter((name) => name.endsWith('.png')).length, 2);
    } finally {
        await closeRenderer();
    }
}

(async () => {
    testNumbers();
    await testTelegramPollingRetry();
    testPositions();
    testBackgrounds();
    testAdminStore();
    testProfile();
    testProfiles();
    await testImages();
    testBotHelpers();
    if (process.argv.includes('--render')) {
        await testBotFlow();
        await testRender();
    }
    console.log('\nALL CHECKS PASSED');
})().catch((error) => {
    console.error('TEST FAILED:', error.stack || error.message);
    process.exit(1);
});
