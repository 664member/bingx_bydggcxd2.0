const fs = require('fs');
const har = JSON.parse(fs.readFileSync('C:/Users/Admin/Desktop/osot/bingx-local/artifacts/bingx-demo.har', 'utf8'));
const patterns = ['order-share-poster__pnl', 'order-share-poster__roi', 'order-share-poster__prices', 'order-share-poster__duration', 'order-share-poster__pnl-demo'];
for (const e of har.log.entries) {
    const c = e.response.content || {};
    const t = c.text || '';
    if (!/javascript/.test(c.mimeType || '') || t.length < 5000) continue;
    for (const p of patterns) {
        let i = t.indexOf(p);
        if (i < 0) continue;
        console.log('\n### [' + p + '] ' + e.request.url.slice(0, 120));
        const s = t.slice(Math.max(0, i - 1400), i + 1400);
        console.log(s.replace(/\s+/g, ' ').slice(0, 2800));
        break;
    }
}
