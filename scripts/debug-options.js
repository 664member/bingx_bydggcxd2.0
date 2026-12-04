const fs = require('fs');
const har = JSON.parse(fs.readFileSync('C:/Users/Admin/Desktop/osot/bingx-local/artifacts/bingx-demo.har', 'utf8'));
const needles = ['showPnl', 'showRoi', 'showPersonalInfo', 'sharePageList', 'share_page', 'backgroundUrl'];
for (const e of har.log.entries) {
    const c = e.response.content || {};
    const t = c.text || '';
    if (!t) continue;
    for (const n of needles) {
        if (t.includes(n)) {
            console.log(n, '->', e.request.method, e.request.url.slice(0, 140), 'mime=' + (c.mimeType || ''), 'len=' + t.length);
            break;
        }
    }
}
