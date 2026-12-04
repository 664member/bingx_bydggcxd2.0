// One-time asset fetch: downloads the font files the page references so the
// renderer never has to touch the network. Safe to re-run.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'fixtures', 'fonts');
const base = 'https://static-app.bb-os.com';

const files = [];
for (const weight of ['Light', 'Book', 'Regular', 'Medium', 'Semibold']) {
    for (const ext of ['woff2', 'woff', 'ttf']) {
        files.push(`/fe-common/fonts/BingXSans/BingXSans-${weight}.${ext}`);
    }
}
for (const weight of ['W3', 'W6']) {
    for (const ext of ['woff', 'ttf']) {
        files.push(`/fe-common/fonts/HKGP/HKGP-${weight}.${ext}`);
    }
}

async function main() {
    let ok = 0, skipped = 0, failed = 0;
    for (const relative of files) {
        const target = path.join(outDir, relative.replace(/^\/+/, ''));
        if (fs.existsSync(target) && fs.statSync(target).size > 0) { skipped++; continue; }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try {
            const response = await fetch(base + relative);
            if (!response.ok) {
                console.warn('skip', relative, response.status);
                failed++;
                continue;
            }
            const buffer = Buffer.from(await response.arrayBuffer());
            fs.writeFileSync(target, buffer);
            console.log('wrote', relative, buffer.length);
            ok++;
        } catch (error) {
            console.warn('fail', relative, error.message);
            failed++;
        }
    }
    console.log(`\nfonts: downloaded=${ok} skipped=${skipped} failed=${failed}`);
}

main().catch((error) => { console.error(error); process.exit(1); });
