// Minimal Telegram Bot API client built on fetch. No external dependencies.
const fs = require('fs');

class TelegramApi {
    constructor(token, options = {}) {
        if (!token) throw new Error('Telegram bot token is missing');
        this.token = token;
        this.base = `https://api.telegram.org/bot${token}`;
        this.fileBase = `https://api.telegram.org/file/bot${token}`;
        this.defaultTimeoutMs = options.timeoutMs || 30000;
    }

    async call(method, payload = {}, options = {}) {
        const timeoutMs = options.timeoutMs || this.defaultTimeoutMs;
        const signal = AbortSignal.timeout(timeoutMs);
        const response = await fetch(`${this.base}/${method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok === false) {
            const error = new Error(`Telegram ${method}: ${data.description || response.status}`);
            error.code = data.error_code;
            error.parameters = data.parameters;
            throw error;
        }
        return data.result;
    }

    async callMultipart(method, fields, file, options = {}) {
        const timeoutMs = options.timeoutMs || 120000;
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined && value !== null) form.append(key, String(value));
        }
        const buffer = fs.readFileSync(file.path);
        form.append(file.field, new Blob([buffer], { type: file.type || 'application/octet-stream' }), file.filename);

        const response = await fetch(`${this.base}/${method}`, {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(timeoutMs),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok === false) {
            throw new Error(`Telegram ${method}: ${data.description || response.status}`);
        }
        return data.result;
    }

    getMe() {
        return this.call('getMe');
    }

    getUpdates(offset, timeoutSeconds = 50) {
        return this.call('getUpdates', {
            offset,
            timeout: timeoutSeconds,
            allowed_updates: ['message', 'callback_query'],
        }, { timeoutMs: (timeoutSeconds + 15) * 1000 });
    }

    sendMessage(chatId, text, keyboard) {
        const payload = {
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
        };
        if (keyboard) payload.reply_markup = { inline_keyboard: keyboard };
        return this.call('sendMessage', payload);
    }

    editMessageText(chatId, messageId, text, keyboard) {
        const payload = {
            chat_id: chatId,
            message_id: messageId,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
        };
        if (keyboard) payload.reply_markup = { inline_keyboard: keyboard };
        return this.call('editMessageText', payload);
    }

    clearMarkup(chatId, messageId) {
        return this.call('editMessageReplyMarkup', {
            chat_id: chatId,
            message_id: messageId,
            reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
    }

    answerCallback(callbackId, text) {
        return this.call('answerCallbackQuery', {
            callback_query_id: callbackId,
            text: text || undefined,
            show_alert: false,
        }).catch(() => {});
    }

    sendDocument(chatId, filePath, options = {}) {
        return this.callMultipart('sendDocument', {
            chat_id: chatId,
            caption: options.caption,
            parse_mode: options.caption ? 'HTML' : undefined,
        }, {
            field: 'document',
            path: filePath,
            filename: options.filename || 'bingx-poster.png',
            type: 'image/png',
        });
    }

    getFile(fileId) {
        return this.call('getFile', { file_id: fileId });
    }

    async downloadFile(filePath, options = {}) {
        const timeoutMs = options.timeoutMs || 60000;
        const response = await fetch(`${this.fileBase}/${filePath}`, {
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
            throw new Error(`Telegram download: HTTP ${response.status}`);
        }
        return Buffer.from(await response.arrayBuffer());
    }

    sendChatAction(chatId, action = 'upload_photo') {
        return this.call('sendChatAction', { chat_id: chatId, action }).catch(() => {});
    }
}

module.exports = { TelegramApi };
