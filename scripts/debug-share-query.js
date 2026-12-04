const fs = require('fs');
const har = JSON.parse(fs.readFileSync('C:/Users/Admin/Desktop/osot/bingx-local/artifacts/bingx-demo.har', 'utf8'));
for (const e of har.log.entries) {
    if (!/sharing\/page\/query/.test(e.request.url)) continue;
    console.log('URL', e.request.url);
    console.log('METHOD', e.request.method);
    console.log('REQ', (e.request.postData && e.request.postData.text || '').slice(0, 2000));
    console.log('RESP', (e.response.content.text || '').slice(0, 4000));
    console.log('---');
}
