// Resolves avatar / QR image sources into data URLs. Sources may be a data
// URL, an http(s) URL, a local file path or a buffer uploaded through Telegram.
// Remote images are cached on disk so repeated renders stay fast and offline.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Project root. Relative asset paths are stored in profiles so the same data
// can be moved from Windows to a Linux VPS without rewriting every path.
const ROOT = path.resolve(__dirname, '..');

const MAX_BYTES = 8 * 1024 * 1024;
const RESET_VALUES = new Set(['-', 'none', 'null', 'reset', 'default', 'сброс']);

const MIME_BY_EXT = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
};

const EXT_BY_MIME = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/bmp': '.bmp',
    'image/svg+xml': '.svg',
};

function hash(value) {
    return crypto.createHash('sha1').update(value).digest('hex');
}

function sniffImageMime(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer.slice(0, 6).toString('ascii') === 'GIF87a' || buffer.slice(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
    if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
    const head = buffer.slice(0, 256).toString('utf8').trimStart();
    if (head.startsWith('<svg') || head.startsWith('<?xml')) return 'image/svg+xml';
    return null;
}

function isDataUrl(value) {
    return /^data:image\/[a-z0-9.+-]+;base64,/i.test(String(value || ''));
}

function isHttpUrl(value) {
    return /^https?:\/\//i.test(String(value || ''));
}

function toDataUrl(buffer, mime) {
    if (buffer.length > MAX_BYTES) {
        throw new Error(`Картинка слишком большая: ${(buffer.length / 1024 / 1024).toFixed(1)} МБ (максимум 8 МБ)`);
    }
    return `data:${mime};base64,${buffer.toString('base64')}`;
}

function normalizeDataUrl(value) {
    const raw = String(value).trim();
    if (!isDataUrl(raw)) throw new Error('Ожидалась картинка в формате data:image/...;base64,...');
    const comma = raw.indexOf(',');
    const payload = raw.slice(comma + 1);
    if (!payload || payload.length > MAX_BYTES * 2) {
        throw new Error('Картинка в data URL пустая или слишком большая');
    }
    return raw;
}

async function fetchImage(url, timeoutMs = 30000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length) throw new Error('пустой ответ');
        return buffer;
    } catch (error) {
        throw new Error(`Не удалось скачать картинку ${url}: ${error.message}`);
    } finally {
        clearTimeout(timer);
    }
}

function readLocalImage(file) {
    const buffer = fs.readFileSync(file);
    if (!buffer.length) throw new Error(`Файл пустой: ${file}`);
    return buffer;
}

// Finds a local image in a portable way:
//   1. absolute path as given;
//   2. path relative to the project root;
//   3. file with the same name inside the user's asset directory.
// Step 3 lets a Windows profile (with C:\... paths) keep working after the
// project is moved to Linux and the JSON is reused.
function findLocalImage(raw, options = {}) {
    const candidates = [];
    const add = (value) => {
        if (value && !candidates.includes(value)) candidates.push(value);
    };
    const windowsAbsolute = path.win32.isAbsolute(raw);
    if (path.isAbsolute(raw)) add(raw);
    else if (!windowsAbsolute) add(path.resolve(ROOT, raw));
    const basename = windowsAbsolute ? path.win32.basename(raw) : path.basename(raw);
    if (options.assetDir) add(path.join(options.assetDir, basename));
    add(path.resolve(raw));
    return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

// Converts an absolute file under the project root into a portable relative
// path with forward slashes. Paths outside the root are kept as-is.
function toStoredPath(file) {
    if (!file || typeof file !== 'string') return file;
    if (path.win32.isAbsolute(file) && !path.isAbsolute(file)) return file;
    if (!path.isAbsolute(file)) return file.split(path.sep).join('/');
    const relative = path.relative(ROOT, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return file;
    return relative.split(path.sep).join('/');
}

// Returns a data URL ready to be pasted into the poster <img src="...">.
async function resolveImageSource(source, options = {}) {
    if (source === undefined || source === null) return null;
    const raw = String(source).trim();
    if (!raw || RESET_VALUES.has(raw.toLowerCase())) return null;

    if (isDataUrl(raw)) return normalizeDataUrl(raw);

    if (isHttpUrl(raw)) {
        const cacheDir = options.cacheDir;
        if (!cacheDir) throw new Error('Для скачивания картинки нужен cacheDir');
        fs.mkdirSync(cacheDir, { recursive: true });
        const file = path.join(cacheDir, `${options.prefix || 'image'}-${hash(raw)}.bin`);
        if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
            const buffer = await fetchImage(raw, options.timeoutMs);
            const tmp = `${file}.tmp`;
            fs.writeFileSync(tmp, buffer);
            fs.renameSync(tmp, file);
        }
        const buffer = readLocalImage(file);
        const mime = sniffImageMime(buffer);
        if (!mime) throw new Error(`Ссылка не похожа на картинку: ${raw}`);
        return toDataUrl(buffer, mime);
    }

    const local = findLocalImage(raw, options);
    if (local) {
        const buffer = readLocalImage(local);
        const mime = sniffImageMime(buffer);
        if (!mime) throw new Error(`Файл не похож на картинку: ${raw}`);
        return toDataUrl(buffer, mime);
    }

    throw new Error(`Картинка не найдена: ${raw}`);
}

// Saves an uploaded buffer (Telegram photo/document) and returns its path.
function saveImageBuffer(buffer, options = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Пустой файл картинки');
    const mime = sniffImageMime(buffer);
    if (!mime) throw new Error('Файл не является поддерживаемой картинкой (PNG, JPG, WEBP, GIF)');
    if (buffer.length > MAX_BYTES) {
        throw new Error(`Картинка слишком большая: ${(buffer.length / 1024 / 1024).toFixed(1)} МБ (максимум 8 МБ)`);
    }
    const dir = options.dir;
    if (!dir) throw new Error('Не указана папка для сохранения картинки');
    fs.mkdirSync(dir, { recursive: true });
    const ext = EXT_BY_MIME[mime] || '.png';
    const name = `${options.prefix || 'image'}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, buffer);
    return { file, mime };
}

module.exports = {
    MAX_BYTES,
    MIME_BY_EXT,
    sniffImageMime,
    isDataUrl,
    isHttpUrl,
    toDataUrl,
    findLocalImage,
    toStoredPath,
    resolveImageSource,
    saveImageBuffer,
};
