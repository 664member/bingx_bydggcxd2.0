// Runtime admin list. config/telegram.json only seeds it on first launch; after
// that admins can promote/remove each other from inside the bot.
const fs = require('fs');
const path = require('path');

class AdminStore {
    constructor(options) {
        this.file = options.file;
        this.ownerId = Number(options.ownerId);
        this.seed = (options.seed || []).map(Number).filter(Number.isFinite);
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        this.admins = this._load();
        this._save();
    }

    _load() {
        const exists = fs.existsSync(this.file);
        const admins = new Set([this.ownerId]);

        // Seed admins from config only on the very first launch. After that the
        // runtime file is the source of truth, so removed admins stay removed.
        if (!exists) {
            for (const id of this.seed) admins.add(Number(id));
            return admins;
        }

        try {
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            for (const id of data.admins || []) {
                const numeric = Number(id);
                if (Number.isFinite(numeric)) admins.add(numeric);
            }
        } catch (error) {
            console.warn('admins.json is unreadable, using the seed list:', error.message);
            for (const id of this.seed) admins.add(Number(id));
        }
        admins.add(this.ownerId);
        return admins;
    }

    _refresh() {
        this.admins = this._load();
        return this.admins;
    }

    _save() {
        const payload = { admins: [...this.admins].sort((a, b) => a - b) };
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, this.file);
    }

    has(userId) {
        this._refresh();
        return this.admins.has(Number(userId));
    }

    isOwner(userId) {
        return Number(userId) === this.ownerId;
    }

    add(userId) {
        const numeric = Number(userId);
        if (!Number.isInteger(numeric) || numeric <= 0) {
            throw new Error('Telegram ID должен быть положительным целым числом');
        }
        this._refresh();
        this.admins.add(numeric);
        this._save();
        return numeric;
    }

    remove(userId) {
        const numeric = Number(userId);
        this._refresh();
        if (numeric === this.ownerId) {
            throw new Error('Владельца бота удалить нельзя');
        }
        if (!this.admins.has(numeric)) {
            throw new Error('Такого администратора нет');
        }
        this.admins.delete(numeric);
        this._save();
        return numeric;
    }

    list() {
        this._refresh();
        return [...this.admins].sort((a, b) => a - b);
    }
}

module.exports = { AdminStore };
