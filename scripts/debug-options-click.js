const { chromium } = require('playwright');
const fs = require('fs');

const root = 'C:/Users/Admin/Desktop/osot/bingx-local';
const { HarIndex } = require(root + '/lib/har-index');
const { createApiFixtures } = require(root + '/lib/api-fixtures');
const { buildAuthState } = require(root + '/lib/auth-state');
const { createFontAssets } = require(root + '/lib/font-assets');
const { installOfflineRoutes } = require(root + '/lib/network');

async function setOption(page, label, desired) {
    const item = page.locator('.share-poster-modal .order-share-options__item').filter({ hasText: label }).first();
    const input = item.locator('input');
    const checked = await input.isChecked();
    if (checked !== desired) {
        await item.click();
        await page.waitForTimeout(400);
    }
    return { label, before: checked, after: await input.isChecked() };
}

(async () => {
    const har = new HarIndex(root + '/artifacts/bingx-demo.har');
    const fixtures = createApiFixtures({});
    const fontAssets = createFontAssets(root + '/fixtures/fonts');
    const authState = buildAuthState({ identity: require(root + '/fixtures/identity.json') });
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ storageState: authState.state, viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    await context.routeWebSocket(/.*/, async (ws) => { try { ws.close(); } catch (e) {} });
    await installOfflineRoutes(context, { har, fixtures, fontAssets, log: [] });
    const page = await context.newPage();
    await page.goto('https://bingx.com/ru/perpetual/BTC-USDT', { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('table tbody tr', { timeout: 45000 });
    const sel = '#__nuxt > div > div:nth-child(2) > div:nth-child(1) > div.content-wrapper.common-scroll-bar.x-scroll.ready > div > div > section:nth-child(5) > div > div.table-container > div > div.list-table-wrap > div.table-wrap.dark-theme-scroll-bar.hide-vertical > table > tbody > tr > td:nth-child(3) > div > div > span';
    const rect = await page.evaluate((s) => { const el = document.querySelector(s); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, sel);
    await page.mouse.move(rect.x, rect.y, { steps: 8 });
    await page.waitForTimeout(300);
    await page.mouse.down();
    await page.waitForTimeout(500);
    await page.mouse.up();
    await page.waitForSelector('.poster-carousel__item.is-active', { timeout: 15000 });
    await page.waitForTimeout(1000);

    const results = [];
    results.push(await setOption(page, 'ROI', true));
    results.push(await setOption(page, 'Прибыль', true));
    results.push(await setOption(page, 'Личная информация', true));
    results.push(await setOption(page, 'Реферальный код', true));
    results.push(await setOption(page, 'Длительность удержания', true));
    await page.waitForTimeout(1000);

    const info = await page.evaluate(() => {
        const root = document.querySelector('.poster-carousel__item.is-active');
        const article = root.querySelector('article');
        return {
            classes: article.className,
            hasRoi: !!root.querySelector('.order-share-poster__roi'),
            hasPnl: !!root.querySelector('.order-share-poster__pnl'),
            hasPnlValue: !!root.querySelector('.order-share-poster__pnl-value'),
            hasDemo: !!root.querySelector('.order-share-poster__pnl-demo'),
            priceDivs: root.querySelectorAll('.order-share-poster__prices > div').length,
            priceLabels: Array.from(root.querySelectorAll('.order-share-poster__prices > div')).map(d => ({
                dt: d.querySelector('dt') && d.querySelector('dt').textContent,
                dd: d.querySelector('dd') && d.querySelector('dd').textContent,
            })),
            roiText: root.querySelector('.order-share-poster__roi bdi')?.textContent,
            pnlText: root.querySelector('.order-share-poster__pnl-value')?.textContent,
            html: article.outerHTML,
        };
    });
    fs.writeFileSync(root + '/artifacts/poster-article-options.html', info.html, 'utf8');
    delete info.html;
    console.log('OPTION RESULTS:', JSON.stringify(results, null, 2));
    console.log('INFO:', JSON.stringify(info, null, 2));

    await context.close();
    await browser.close();
})().catch(e => { console.error('FATAL:', e.stack || e.message); process.exit(1); });
