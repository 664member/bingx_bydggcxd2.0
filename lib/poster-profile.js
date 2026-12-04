// Persistent defaults for the extra poster fields and the five visibility
// checkboxes. Additional /quick fields are saved to the user's profile.
const fs = require('fs');
const path = require('path');

const OPTION_KEYS = ['roi', 'pnl', 'personal', 'ref', 'hold'];

function defaultProfile(identity = {}) {
    return {
        title: 'Бессрочн.',
        pnlAsset: 'USDT',
        statusText: 'Активна',
        email: identity.email || 'mo***6@gmail.com',
        referral: identity.referral || '07PPCZ',
        time: null,
        backgroundIndex: null,
        volume: 1000,
        commission: 0.05,
        language: 'ru',
        lastPosition: null,
        avatar: null,
        qr: null,
        options: {
            roi: true,
            pnl: true,
            personal: true,
            ref: true,
            hold: true,
        },
    };
}

function normalizeOptions(value = {}, fallback) {
    const result = { ...fallback };
    for (const key of OPTION_KEYS) {
        if (value[key] !== undefined) result[key] = Boolean(value[key]);
    }
    return result;
}

function atomicWrite(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
}

class PosterProfile {
    constructor(options = {}) {
        if (!options.file) throw new Error('PosterProfile: file is required');
        this.file = options.file;
        this.defaults = defaultProfile(options.identity || {});
        this.profile = this.load();
    }

    load() {
        let saved = {};
        try {
            if (fs.existsSync(this.file)) {
                saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            }
        } catch {
            saved = {};
        }
        const options = normalizeOptions(saved.options || {}, this.defaults.options);
        return {
            ...this.defaults,
            ...Object.fromEntries(Object.entries(saved).filter(([key]) => key !== 'options')),
            options,
        };
    }

    get() {
        return JSON.parse(JSON.stringify(this.profile));
    }

    reload() {
        this.profile = this.load();
        return this.get();
    }

    save() {
        atomicWrite(this.file, this.profile);
        return this.get();
    }

    set(patch = {}) {
        const next = { ...this.profile };
        for (const [key, value] of Object.entries(patch)) {
            if (key === 'options') {
                next.options = normalizeOptions(value, next.options);
            } else if (key in this.defaults) {
                next[key] = value;
            }
        }
        this.profile = next;
        return this.save();
    }

    setOption(key, value) {
        if (!OPTION_KEYS.includes(key)) throw new Error(`Неизвестная опция: ${key}`);
        return this.set({ options: { ...this.profile.options, [key]: Boolean(value) } });
    }

    toggleOption(key) {
        if (!OPTION_KEYS.includes(key)) throw new Error(`Неизвестная опция: ${key}`);
        return this.setOption(key, !this.profile.options[key]);
    }

    reset() {
        this.profile = defaultProfile(this.defaults);
        return this.save();
    }
}

module.exports = { PosterProfile, defaultProfile, OPTION_KEYS };
