const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const root = 'C:/Users/Admin/Desktop/osot/bingx-local';
const { HarIndex } = require(root + '/lib/har-index');
const { createApiFixtures } = require(root + '/lib/api-fixtures');
const { buildAuthState } = require(root + '/lib/auth-state');
const { createFontAssets } = require(root + '/lib/font-assets');
const { installOfflineRoutes } = require(root + '/lib/network');

(async () => {
    const har = new HarIndex(root + '/artifacts/bingx-demo.har');
    const fixtures = createApiFixtures({});
    const fontAssets = createFontAssets(root + '/fixtures/fonts');
    const authState = buildAuthState({ identity: require(root + '/fixtures/identity.json') });

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
        storageState: authState.state,
        viewport: { width: 1440, height: 1000 },
        deviceScaleFactor: 1,
        acceptDownloads: true,
        serviceWorkers: 'block',
    });
    await context.routeWebSocket(/.*/, async (ws) => { try { ws.close(); } catch (e) {} });
    await installOfflineRoutes(context, { har, fixtures, fontAssets, log: [] });
    await context.addInitScript(() => {
        try { localStorage.setItem('swap_trading_mode', '"demo"'); } catch (e) {}
    });
    const page = await context.newPage();
    await page.goto('https://bingx.com/ru/perpetual/BTC-USDT', { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('table tbody tr', { timeout: 45000 });

    const sel = '#__nuxt > div > div:nth-child(2) > div:nth-child(1) > div.content-wrapper.common-scroll-bar.x-scroll.ready > div > div > section:nth-child(5) > div > div.table-container > div > div.list-table-wrap > div.table-wrap.dark-theme-scroll-bar.hide-vertical > table > tbody > tr > td:nth-child(3) > div > div > span';
    const rect = await page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, sel);
    await page.mouse.move(rect.x, rect.y, { steps: 8 });
    await page.waitForTimeout(300);
    await page.mouse.down();
    await page.waitForTimeout(500);
    await page.mouse.up();
    await page.waitForSelector('.poster-carousel__item.is-active', { timeout: 15000 });
    await page.waitForTimeout(1500);

    const info = await page.evaluate(() => {
        const root = document.querySelector('.poster-carousel__item.is-active');
        const article = root && root.querySelector('article');
        const all = root ? root.querySelectorAll('*') : [];
        const inputs = [];
        for (const el of all) {
            if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable) {
                inputs.push({ tag: el.tagName, type: el.type, cls: el.className, ce: el.isContentEditable });
            }
        }
        const path = (el) => {
            const parts = [];
            while (el && el !== document.body) {
                let p = el.tagName.toLowerCase();
                if (el.className && typeof el.className === 'string') p += '.' + el.className.trim().split(/\s+/).join('.');
                parts.unshift(p);
                el = el.parentElement;
            }
            return parts.join(' > ');
        };
        const img = article && article.querySelector('img');
        const modal = document.querySelector('.share-poster-modal');
        const modalInputs = modal ? Array.from(modal.querySelectorAll('input,textarea,select,[contenteditable="true"]')).map(el => ({
            tag: el.tagName,
            type: el.type,
            cls: el.className,
            checked: el.checked,
            value: el.value,
            outer: el.outerHTML.slice(0, 300),
        })) : [];
        const options = modal ? Array.from(modal.querySelectorAll('[class*="option"]')).slice(0, 40).map(el => ({ tag: el.tagName, cls: el.className, text: (el.textContent || '').trim().slice(0, 60) })) : [];
        return {
            inputs,
            modalInputs,
            options,
            articleHtml: article ? article.outerHTML : null,
            imgPath: img ? path(img) : null,
            imgCls: img ? img.className : null,
            imgSrc: img ? img.src : null,
            htmlLen: article ? article.outerHTML.length : 0,
        };
    });

    fs.writeFileSync(path.join(root, 'artifacts', 'poster-article.html'), info.articleHtml || '', 'utf8');
    console.log('INPUTS:', JSON.stringify(info.inputs, null, 2));
    console.log('MODAL INPUTS:', JSON.stringify(info.modalInputs, null, 2));
    console.log('OPTIONS:', JSON.stringify(info.options, null, 2));
    console.log('IMG PATH:', info.imgPath);
    console.log('IMG CLS:', info.imgCls);
    console.log('IMG SRC:', info.imgSrc);
    console.log('HTML LEN:', info.htmlLen);

    await context.close();
    await browser.close();
})().catch(e => { console.error('FATAL:', e.stack || e.message); process.exit(1); });
