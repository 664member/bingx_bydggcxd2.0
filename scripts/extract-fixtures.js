// Extracts canonical API response bodies from the recorded HAR into ./fixtures.
// Run once (or after re-recording): node scripts/extract-fixtures.js
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const harPath = path.join(root, 'artifacts', 'bingx-demo.har');
const fixturesDir = path.join(root, 'fixtures');

const TARGETS = [
    { file: 'permission.json', suffix: '/api/user-service/v1/permission/info' },
    { file: 'personal-information.json', suffix: '/api/user-service/v1/user/personal/information' },
    { file: 'positions.json', suffix: '/api/swap/v1/proxy/account/positions/complex/get' },
    { file: 'account-info.json', suffix: '/api/swap/v1/proxy/accounts/info/new/get' },
    { file: 'strategy.json', suffix: '/api/swap/v1/proxy/trading/strategy/get' },
    { file: 'preference.json', suffix: '/api/swap/v2/proxy/account/preference/get' },
    { file: 'balance.json', suffix: '/api/asset-manager/v1/assets/balance' },
];

function main() {
    if (!fs.existsSync(harPath)) {
        console.error('HAR not found:', harPath);
        process.exit(1);
    }
    fs.mkdirSync(fixturesDir, { recursive: true });

    const har = JSON.parse(fs.readFileSync(harPath, 'utf8'));
    const best = new Map();

    for (const entry of har.log.entries) {
        let url;
        try { url = new URL(entry.request.url); } catch { continue; }
        for (const target of TARGETS) {
            if (!url.pathname.endsWith(target.suffix)) continue;
            if (entry.response.status !== 200) continue;
            const text = (entry.response.content && entry.response.content.text) || '';
            if (!text) continue;
            const current = best.get(target.file);
            if (!current || text.length > current.length) best.set(target.file, text);
        }
    }

    for (const target of TARGETS) {
        const text = best.get(target.file);
        if (!text) {
            console.warn('MISSING:', target.file, target.suffix);
            continue;
        }
        let parsed;
        try { parsed = JSON.parse(text); } catch (e) {
            console.warn('NOT JSON:', target.file, e.message);
            continue;
        }
        const out = path.join(fixturesDir, target.file);
        fs.writeFileSync(out, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
        console.log('wrote', path.relative(root, out), `(${text.length} bytes)`);
    }
}

main();
