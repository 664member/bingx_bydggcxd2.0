// Per-user poster settings. Every Telegram user gets an independent profile
// file, so /set and the settings menu never leak between admins.
const fs = require('fs');
const path = require('path');

const { PosterProfile } = require('./poster-profile');

function safeUserId(userId) {
    const numeric = Number(userId);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) {
        throw new Error(`Некорректный Telegram ID: ${userId}`);
    }
    return String(numeric);
}

class ProfileStore {
    constructor(options = {}) {
        if (!options.dir) throw new Error('ProfileStore: dir is required');
        this.dir = options.dir;
        this.identity = options.identity || {};
        this.cache = new Map();
        fs.mkdirSync(this.dir, { recursive: true });
    }

    fileFor(userId) {
        return path.join(this.dir, `${safeUserId(userId)}.json`);
    }

    get(userId) {
        const id = safeUserId(userId);
        if (!this.cache.has(id)) {
            this.cache.set(id, new PosterProfile({
                file: this.fileFor(id),
                identity: this.identity,
            }));
        }
        return this.cache.get(id);
    }

    reset(userId) {
        return this.get(userId).reset();
    }

    list() {
        try {
            return fs.readdirSync(this.dir)
                .filter((name) => /^\d+\.json$/.test(name))
                .map((name) => Number(name.slice(0, -5)));
        } catch {
            return [];
        }
    }
}

module.exports = { ProfileStore, safeUserId };
