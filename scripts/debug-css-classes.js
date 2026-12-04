const fs = require('fs');
const har = JSON.parse(fs.readFileSync('C:/Users/Admin/Desktop/osot/bingx-local/artifacts/bingx-demo.har', 'utf8'));
const needles = ['is-down-side', 'is-negative', 'is-up-side', 'is-positive', 'has-two-metrics', 'order-share-poster__pnl-demo'];
for (const e of har.log.entries) {
    const c = e.response.content || {};
    const t = c.text || '';
    if (!/text\/css/.test(c.mimeType || '')) continue;
    for (const n of needles) {
        if (!t.includes(n)) continue;
        let i = t.indexOf(n);
        console.log('\n### ' + n + ' @ ' + e.request.url.slice(0, 100));
        console.log(t.slice(Math.max(0, i - 400), i + 600).replace(/\s+/g, ' '));
    }
}
