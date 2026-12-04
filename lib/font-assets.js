// Serves bundled font files by URL pathname, ignoring cache-busting query strings.
const fs = require('fs');
const path = require('path');

const CONTENT_TYPES = {
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
};

function walk(dir, baseDir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, baseDir, out);
        else {
            const key = '/' + path.relative(baseDir, full).split(path.sep).join('/');
            out.set(key, full);
        }
    }
}

function createFontAssets(fontsDir) {
    const files = new Map();
    if (fs.existsSync(fontsDir)) walk(fontsDir, fontsDir, files);

    return {
        count: files.size,
        match(rawUrl) {
            let parsed;
            try { parsed = new URL(rawUrl); } catch { return null; }
            const file = files.get(parsed.pathname);
            if (!file) return null;
            const ext = path.extname(file).toLowerCase();
            return {
                status: 200,
                headers: {
                    'content-type': CONTENT_TYPES[ext] || 'application/octet-stream',
                    'access-control-allow-origin': '*',
                    'cache-control': 'public, max-age=31536000',
                    'timing-allow-origin': '*',
                },
                body: fs.readFileSync(file),
            };
        },
    };
}

module.exports = { createFontAssets };
