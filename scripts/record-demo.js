const { chromium } = require('playwright');
const readline = require('readline/promises');
const fs = require('fs');
const path = require('path');

async function main() {
    const root = path.resolve(__dirname, '..');
    const harPath = path.join(root, 'artifacts', 'bingx-demo.har');
    const authPath = path.join(root, 'secrets', 'auth.json');
    const screenshotsDir = path.join(root, 'screenshots');

    await fs.promises.mkdir(path.dirname(harPath), { recursive: true });
    await fs.promises.mkdir(screenshotsDir, { recursive: true });
    if (fs.existsSync(harPath)) fs.unlinkSync(harPath);

    const browser = await chromium.launch({ headless: false });
    const context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        recordHar: { path: harPath, mode: 'full', content: 'embed' },
    });

    const page = await context.newPage();

    // Логируем всё, что важно
    page.on('console', msg => {
        if (msg.type() === 'error') console.log('[console.error]', msg.text().slice(0, 200));
    });

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    try {
        console.log('\nОткрываем demo-режим: ?demo=1\n');
        await page.goto('https://bingx.com/ru/perpetual/BTC-USDT?demo=1', {
            waitUntil: 'domcontentloaded', timeout: 60000,
        }).catch(e => console.log('goto:', e.message));

        // Ждём редиректа (BingX убирает ?demo=1 после активации)
        console.log('Ждём редиректа...');
        try {
            await page.waitForURL(/\/perpetual\/BTC-USDT(\?|$)/, { timeout: 15000 });
        } catch (e) {
            console.log('Редирект не произошёл (это может быть нормально):', e.message);
        }
        await page.waitForTimeout(3000);
        console.log('URL после редиректа:', page.url());

        // Проверяем demo-индикаторы
        const demoState = await page.evaluate(() => {
            const body = (document.body.innerText || '');
            return {
                hasVirtual: body.includes('Виртуальные') || body.includes('(Демо)') || body.includes('Вернуться в Live'),
                hasLive: body.includes('Live') && !body.includes('Вернуться в Live'),
                url: location.href,
                localStorageKeys: Object.keys(localStorage).filter(k => /demo|virtual|mode|trade/i.test(k)),
            };
        });
        console.log('Demo-индикаторы:', JSON.stringify(demoState, null, 2));

        if (!demoState.hasVirtual) {
            console.log('\n!!! Demo-индикаторы не найдены. Возможно, вы не авторизованы или demo не включился.');
            console.log('Авторизуйтесь, затем нажмите Enter — скрипт продолжит.');
            await rl.question('');
        }

        console.log('\n=== ЭТАП 1 ===');
        console.log('1. Авторизуйся (если ещё не).');
        console.log('2. Убедись, что demo-режим АКТИВЕН (видишь «Вернуться в Live» или «Виртуальные»).');
        console.log('3. Убедись, что видишь позицию в таблице.');
        console.log('4. Затем нажми Enter.\n');
        await rl.question('Enter...');

        // Финальная проверка demo
        const check = await page.evaluate(() => {
            const body = (document.body.innerText || '');
            const hasTable = document.querySelector('.list-table-wrap, [class*="table-container"]') !== null;
            const rows = document.querySelectorAll('table tbody tr').length;
            return {
                hasVirtual: body.includes('Виртуальные') || body.includes('(Демо)') || body.includes('Вернуться в Live'),
                hasTable,
                rows,
                url: location.href,
            };
        });
        console.log('Финальная проверка:', JSON.stringify(check, null, 2));

        if (!check.hasVirtual) {
            console.log('\n!!! Demo всё ещё не активен. Запись прервана.');
            console.log('Зайдите через меню: главная → меню → ссылка на ?demo=1 → редирект обратно.');
            console.log('Или авторизуйтесь заново. Затем перезапустите скрипт.');
            return;
        }

        console.log('\n=== ЭТАП 2 ===');
        console.log('Открой окно «Поделиться», дождись карточки. Enter...\n');
        await rl.question('');

        const shareCheck = await page.evaluate(() => {
            const el = document.querySelector('.poster-carousel__item.is-active');
            return { hasActive: !!el, text: el ? el.innerText.slice(0, 300) : null };
        });
        console.log('Окно «Поделиться»:', JSON.stringify({ hasActive: shareCheck.hasActive }, null, 2));
        if (shareCheck.text) console.log('Текст:', shareCheck.text.replace(/\s+/g, ' '));

        console.log('\nЖдём 30 секунд для фоновых запросов...');
        await page.waitForTimeout(30000);

        // Сохраняем auth.json + demo-флаги
        await context.storageState({ path: authPath, indexedDB: true });
        console.log(`Состояние сохранено: ${authPath}`);

        // Дополнительно: сохраняем demo-флаги из localStorage
        const demoFlags = await page.evaluate(() => {
            const out = {};
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (/demo|virtual|mode|trade/i.test(k)) {
                    out[k] = localStorage.getItem(k);
                }
            }
            return out;
        });
        console.log('Demo-флаги в localStorage:', JSON.stringify(demoFlags, null, 2));

        console.log('\nЗакрываем контекст...');
        await context.close();
        console.log(`HAR сохранён: ${harPath}`);

    } finally {
        rl.close();
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
    }
}

main().catch(e => { console.error('Ошибка:', e); process.exit(1); });