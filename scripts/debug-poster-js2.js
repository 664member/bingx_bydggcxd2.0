const fs = require('fs');
const har = JSON.parse(fs.readFileSync('C:/Users/Admin/Desktop/osot/bingx-local/artifacts/bingx-demo.har', 'utf8'));
for (const e of har.log.entries) {
    const c = e.response.content || {};
    const t = c.text || '';
    if (!/javascript/.test(c.mimeType || '')) continue;
    const marker = 'function NDa(e,t,n,o,i,s)';
    const i = t.indexOf(marker);
    if (i < 0) continue;
    console.log('URL:', e.request.url);
    // component render
    fs.writeFileSync('artifacts/poster-render.js', t.slice(i, i + 14000), 'utf8');
    // find setup: search backwards for 'setup(' in the preceding 60000 chars
    const before = t.slice(Math.max(0, i - 70000), i);
    const s = before.lastIndexOf('setup(');
    fs.writeFileSync('artifacts/poster-setup.js', before.slice(Math.max(0, s - 2000)), 'utf8');
    console.log('setup idx', s, 'before len', before.length);
    break;
}
