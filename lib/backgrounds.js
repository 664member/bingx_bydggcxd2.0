// Background library: keeps the 7 positive / 7 negative poster backgrounds in
// sync with config/backgrounds.json. Images are cached on disk so rendering is
// fully offline; a changed URL is downloaded once on the next render.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIME_BY_EXT = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
};

function hashUrl(url) {
    return crypto.createHash('sha1').update(url).digest('hex');
}

function extensionOf(url) {
    let pathname = '';
    try { pathname = new URL(url).pathname; } catch { pathname = url; }
    const ext = path.extname(pathname).toLowerCase();
    return MIME_BY_EXT[ext] ? ext : '.png';
}

function loadConfig(configPath) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    for (const key of ['positive', 'negative']) {
        if (!Array.isArray(config[key]) || config[key].length === 0) {
            throw new Error(`backgrounds config: "${key}" must be a non-empty array`);
        }
    }
    return config;
}

class BackgroundLibrary {
    constructor(options = {}) {
        this.configPath = options.configPath;
        this.cacheDir = options.cacheDir;
        this.timeoutMs = options.timeoutMs || 30000;
        this.config = loadConfig(this.configPath);
        this.dataUrlCache = new Map();
        fs.mkdirSync(this.cacheDir, { recursive: true });
    }

    list(kind) {
        const urls = this.config[kind];
        if (!urls) throw new Error(`Unknown background kind: ${kind}`);
        return urls.map((url, i) => ({
            index: i + 1,
            url,
            file: path.join(this.cacheDir, hashUrl(url) + extensionOf(url)),
        }));
    }

    kinds() {
        return Object.keys(this.config);
    }

    count(kind) {
        return this.config[kind].length;
    }

    // index is 1-based; null/undefined picks a random variant.
    resolve(kind, index) {
        const items = this.list(kind);
        if (index === null || index === undefined || index === '') {
            return items[Math.floor(Math.random() * items.length)];
        }
        const numeric = Number(index);
        if (!Number.isInteger(numeric) || numeric < 1 || numeric > items.length) {
            throw new Error(`Фон ${index} недоступен: у позиции "${kind}" вариантов ${items.length}`);
        }
        return items[numeric - 1];
    }

    async download(item) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const response = await fetch(item.url, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const buffer = Buffer.from(await response.arrayBuffer());
            if (buffer.length === 0) throw new Error('empty response');
            const tmp = `${item.file}.tmp`;
            fs.writeFileSync(tmp, buffer);
            fs.renameSync(tmp, item.file);
            return item.file;
        } catch (error) {
            throw new Error(`Не удалось скачать фон ${item.url}: ${error.message}`);
        } finally {
            clearTimeout(timer);
        }
    }

    async ensure(kind, index) {
        const item = this.resolve(kind, index);
        if (!fs.existsSync(item.file) || fs.statSync(item.file).size === 0) {
            await this.download(item);
        }
        return item;
    }

    async ensureAll() {
        const result = [];
        for (const kind of this.kinds()) {
            for (const item of this.list(kind)) {
                if (!fs.existsSync(item.file) || fs.statSync(item.file).size === 0) {
                    await this.download(item);
                }
                result.push({ kind, ...item });
            }
        }
        return result;
    }

    dataUrl(item) {
        const stat = fs.statSync(item.file);
        const cacheKey = `${item.file}:${stat.mtimeMs}:${stat.size}`;
        if (this.dataUrlCache.has(cacheKey)) return this.dataUrlCache.get(cacheKey);
        const ext = path.extname(item.file).toLowerCase();
        const mime = MIME_BY_EXT[ext] || 'image/png';
        const value = `data:${mime};base64,${fs.readFileSync(item.file).toString('base64')}`;
        this.dataUrlCache.clear();
        this.dataUrlCache.set(cacheKey, value);
        return value;
    }
}

module.exports = { BackgroundLibrary, MIME_BY_EXT, hashUrl, extensionOf };
