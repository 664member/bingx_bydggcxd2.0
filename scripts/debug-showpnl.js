const fs = require('fs');
const har = JSON.parse(fs.readFileSync('C:/Users/Admin/Desktop/osot/bingx-local/artifacts/bingx-demo.har', 'utf8'));
for (const e of har.log.entries) {
    const c = e.response.content || {};
    const t = c.text || '';
    if (!/perpetual_nuxt_ssr\/Bg5p2-vO\.js/.test(e.request.url)) continue;
    let i = -1, n = 0;
    while ((i = t.indexOf('showPnl', i + 1)) >= 0 && n < 20) {
        const s = t.slice(Math.max(0, i - 700), i + 700).replace(/\s+/g, ' ');
        console.log('\n#' + n + ' @' + i + ': ' + s);
        n++;
    }
    console.log('total showPnl occurrences:', (t.match(/showPnl/g) || []).length);
    break;
}
