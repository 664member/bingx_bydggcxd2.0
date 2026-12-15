const form = document.querySelector('#form');
const byId = (id) => document.getElementById(id);
const telegramApp = window.Telegram && window.Telegram.WebApp;
const initData = telegramApp ? telegramApp.initData : '';
const draftUserId = String(telegramApp?.initDataUnsafe?.user?.id || 'guest');
const draftStorageKey = `bingx-poster-draft-v1:${draftUserId}`;
const draftDatabaseName = 'bingx-poster-drafts';
const selectedImages = { avatar: '', qr: '' };
const clearImage = { avatar: false, qr: false };
const userEditedFields = new Set();

if (telegramApp) {
    telegramApp.ready();
    telegramApp.expand();
}

function value(name) {
    return String(form.elements[name].value || '').trim();
}

function setText(id, text) {
    byId(id).textContent = text;
}

function saveDraftState() {
    const fields = {};
    for (const element of form.elements) {
        if (!element.name || element.type === 'file') continue;
        fields[element.name] = element.type === 'checkbox' ? element.checked : element.value;
    }
    try {
        localStorage.setItem(draftStorageKey, JSON.stringify({ fields, clearImage }));
    } catch (error) {
        console.warn('Не удалось сохранить черновик WebApp:', error);
    }
}

function openDraftDatabase() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) {
            reject(new Error('IndexedDB недоступна'));
            return;
        }
        const request = indexedDB.open(draftDatabaseName, 1);
        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains('images')) {
                request.result.createObjectStore('images');
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Не удалось открыть хранилище черновика'));
    });
}

async function storeDraftImage(field, dataUrl) {
    const db = await openDraftDatabase();
    try {
        await new Promise((resolve, reject) => {
            const transaction = db.transaction('images', 'readwrite');
            transaction.objectStore('images').put(dataUrl, `${draftUserId}:${field}`);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error || new Error('Не удалось сохранить изображение'));
            transaction.onabort = () => reject(transaction.error || new Error('Сохранение изображения отменено'));
        });
    } finally {
        db.close();
    }
}

async function removeDraftImage(field) {
    const db = await openDraftDatabase();
    try {
        await new Promise((resolve, reject) => {
            const transaction = db.transaction('images', 'readwrite');
            transaction.objectStore('images').delete(`${draftUserId}:${field}`);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error || new Error('Не удалось удалить изображение черновика'));
        });
    } finally {
        db.close();
    }
}

async function readDraftImage(field) {
    const db = await openDraftDatabase();
    try {
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction('images', 'readonly');
            const request = transaction.objectStore('images').get(`${draftUserId}:${field}`);
            request.onsuccess = () => resolve(request.result || '');
            request.onerror = () => reject(request.error || new Error('Не удалось загрузить изображение черновика'));
        });
    } finally {
        db.close();
    }
}

async function restoreDraft() {
    try {
        const draft = JSON.parse(localStorage.getItem(draftStorageKey) || 'null');
        if (draft && draft.fields) {
            for (const [name, savedValue] of Object.entries(draft.fields)) {
                const element = form.elements[name];
                if (!element) continue;
                if (userEditedFields.has(name)) continue;
                if (element.type === 'checkbox') element.checked = Boolean(savedValue);
                else element.value = String(savedValue ?? '');
            }
        }
        if (draft && draft.clearImage) {
            clearImage.avatar = Boolean(draft.clearImage.avatar);
            clearImage.qr = Boolean(draft.clearImage.qr);
        }
    } catch (error) {
        console.warn('Не удалось прочитать черновик WebApp:', error);
    }

    for (const field of ['avatar', 'qr']) {
        if (clearImage[field]) continue;
        try {
            const dataUrl = await readDraftImage(field);
            if (dataUrl) {
                selectedImages[field] = dataUrl;
                setPreviewImage(field, dataUrl);
            }
        } catch (error) {
            console.warn(`Не удалось восстановить изображение ${field}:`, error);
        }
    }
}

async function clearDraft() {
    try {
        localStorage.removeItem(draftStorageKey);
    } catch {}
    await Promise.all(['avatar', 'qr'].map((field) => removeDraftImage(field).catch(() => {})));
}

function validate() {
    const invalid = [];
    for (const name of ['symbol', 'leverage', 'volume', 'entryPrice', 'lastPrice', 'commission']) {
        const input = form.elements[name];
        let valid = Boolean(value(name));
        if (['volume', 'entryPrice', 'lastPrice', 'commission'].includes(name)) {
            const number = Number(value(name));
            valid = valid && Number.isFinite(number) && (name === 'commission' ? number >= 0 : number > 0);
        }
        if (name === 'leverage') {
            valid = valid && /^\d+(?:[.,]\d+)?[xX]?$/.test(value(name)) &&
                Number.parseFloat(value(name).replace(',', '.')) > 0;
        }
        input.classList.toggle('invalid', !valid);
        if (!valid) invalid.push(name);
    }

    const background = value('backgroundIndex');
    const validBackground = /^(random|[1-7])$/i.test(background);
    form.elements.backgroundIndex.classList.toggle('invalid', !validBackground);
    if (!validBackground) invalid.push('backgroundIndex');
    return invalid;
}

function updateBackground(roi) {
    const selected = value('backgroundIndex').toLowerCase();
    const index = selected === 'random' ? '1' : selected;
    const kind = roi >= 0 ? 'positive' : 'negative';
    const src = `/api/background?kind=${kind}&index=${encodeURIComponent(index)}&v=3`;
    const image = byId('pvBackground');
    if (image.dataset.src !== src) {
        image.dataset.src = src;
        image.src = src;
    }
}

function updatePreview() {
    validate();
    const leverage = Number.parseFloat(value('leverage').replace(',', '.'));
    const entry = Number(value('entryPrice'));
    const last = Number(value('lastPrice'));
    const margin = Number(value('volume'));
    const commission = Number(value('commission'));
    const side = value('side');
    if (!(leverage > 0 && entry > 0 && last > 0 && margin > 0 && commission >= 0)) {
        setText('pvPnl', '—');
        setText('pvRoi', 'ROI —');
        byId('pvBackground').removeAttribute('src');
        byId('pvBackground').dataset.src = '';
        return;
    }

    const move = side === 'short' ? entry - last : last - entry;
    const pnl = margin * leverage * (move / entry);
    const roi = (pnl / margin) * 100;
    const money = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const price = new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 });
    const volumeFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
    byId('poster').classList.toggle('loss', roi < 0);

    setText('pvSymbol', value('symbol').toUpperCase() || '—');
    setText('pvTitle', value('title') || (value('language') === 'en' ? 'Perp' : 'Бессрочн.'));
    const sideText = value('language') === 'en'
        ? (side === 'long' ? 'Long' : 'Short')
        : (side === 'long' ? 'Лонг' : 'Шорт');
    setText('pvSide', sideText);
    setText('pvFooterSide', sideText);
    setText('pvLeverage', value('leverage'));
    setText('pvPnl', `${pnl > 0 ? '+' : ''}${money.format(pnl)} ${value('asset') || 'USDT'}`);
    setText('pvRoi', `ROI ${roi > 0 ? '+' : ''}${roi.toFixed(2)}%`);
    setText('pvEntry', price.format(entry));
    setText('pvLast', price.format(last));
    setText('pvDuration', value('duration') || '—');
    setText('pvVolume', `${volumeFormat.format(margin)} USDT`);
    setText('pvStatus', value('statusText') || (value('language') === 'en' ? 'Active' : 'Активна'));
    setText('pvEmail', value('email') || '—');
    setText('pvTime', value('time') || '—');
    setText('pvReferral', value('referral') || '—');

    byId('pvDurationWrap').hidden = !form.elements.showHoldingDuration.checked;
    byId('pvEmailWrap').hidden = !form.elements.showPersonalInfo.checked;
    byId('pvTimeWrap').hidden = !form.elements.showPersonalInfo.checked;
    byId('pvReferralWrap').hidden = !form.elements.showInviteCode.checked;
    byId('pvRoi').hidden = !form.elements.showRoi.checked;
    byId('pvPnl').hidden = !form.elements.showPnl.checked;
    updateBackground(roi);
}

function dataUrlFromFile(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Не удалось прочитать файл.'));
        reader.readAsDataURL(file);
    });
}

function setPreviewImage(field, dataUrl) {
    const image = byId(field === 'avatar' ? 'pvAvatar' : 'pvQr');
    if (dataUrl) {
        image.src = dataUrl;
        image.hidden = false;
    } else {
        image.removeAttribute('src');
        image.hidden = true;
    }
}

for (const field of ['avatar', 'qr']) {
    const input = byId(field === 'avatar' ? 'avatarFile' : 'qrFile');
    input.addEventListener('change', async () => {
        const file = input.files && input.files[0];
        if (!file) return;
        if (file.size > 8 * 1024 * 1024) {
            input.value = '';
            byId('error').textContent = 'Размер картинки не должен превышать 8 МБ.';
            return;
        }
        if (!/^image\/(png|jpeg|webp|gif|bmp)$/i.test(file.type)) {
            input.value = '';
            byId('error').textContent = 'Поддерживаются PNG, JPG, WEBP, GIF и BMP.';
            return;
        }
        try {
            selectedImages[field] = await dataUrlFromFile(file);
            clearImage[field] = false;
            setPreviewImage(field, selectedImages[field]);
            storeDraftImage(field, selectedImages[field]).catch((error) => {
                console.warn(`Не удалось сохранить изображение ${field} в черновик:`, error);
            });
            saveDraftState();
            byId('error').textContent = '';
        } catch (error) {
            byId('error').textContent = error.message;
        }
    });
}

document.querySelectorAll('.clear-image').forEach((button) => {
    button.addEventListener('click', () => {
        const field = button.dataset.image;
        selectedImages[field] = '';
        clearImage[field] = true;
        byId(field === 'avatar' ? 'avatarFile' : 'qrFile').value = '';
        setPreviewImage(field, '');
        removeDraftImage(field).catch((error) => {
            console.warn(`Не удалось удалить изображение ${field} из черновика:`, error);
        });
        saveDraftState();
    });
});

form.addEventListener('input', (event) => {
    if (event.target.name) userEditedFields.add(event.target.name);
    updatePreview();
    saveDraftState();
});
form.addEventListener('change', (event) => {
    if (event.target.name) userEditedFields.add(event.target.name);
    if (event.target.name === 'language') {
        const englishPoster = event.target.value === 'en';
        const title = value('title');
        const status = value('statusText');
        if (!title || title === 'Бессрочн.' || title === 'Perp') {
            form.elements.title.value = englishPoster ? 'Perp' : 'Бессрочн.';
        }
        if (!status || status === 'Активна' || status === 'Active') {
            form.elements.statusText.value = englishPoster ? 'Active' : 'Активна';
        }
    }
    if ((event.target.name === 'showRoi' || event.target.name === 'showPnl') &&
        !form.elements.showRoi.checked && !form.elements.showPnl.checked) {
        form.elements.showRoi.checked = true;
    }
    updatePreview();
    saveDraftState();
});

window.addEventListener('pagehide', saveDraftState);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveDraftState();
});

async function loadSavedAsset(field, exists) {
    if (!exists || !initData) return;
    try {
        const response = await fetch(`/api/asset?field=${field}`, {
            headers: { 'X-Telegram-Init-Data': initData },
        });
        if (!response.ok) return;
        const blob = await response.blob();
        setPreviewImage(field, URL.createObjectURL(blob));
    } catch (error) {
        console.warn(`Не удалось загрузить ${field}:`, error);
    }
}

async function restoreLastGeneration() {
    if (!initData) {
        byId('error').textContent = 'Откройте WebApp через кнопку бота в Telegram.';
        await restoreDraft();
        updatePreview();
        return;
    }
    try {
        const response = await fetch('/api/state', {
            headers: { 'X-Telegram-Init-Data': initData },
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Не удалось загрузить сохранённые данные.');
        }
        const state = await response.json();
        const defaults = state.defaults || {};
        const last = state.lastPosition || {};
        const overrides = last.overrides || {};
        const parseSavedNumber = (raw) => {
            let text = String(raw ?? '').trim().replace(/\s/g, '');
            if (!text) return null;
            if (text.includes('.') && text.includes(',')) {
                text = text.replace(/,/g, '');
            } else if (text.includes(',')) {
                text = /^\-?\d{1,3}(,\d{3})+$/.test(text)
                    ? text.replace(/,/g, '')
                    : text.replace(',', '.');
            }
            const number = Number(text);
            return Number.isFinite(number) ? number : null;
        };
        const set = (name, savedValue) => {
            if (userEditedFields.has(name) ||
                savedValue === undefined || savedValue === null || savedValue === '') return;
            const numericFields = ['entryPrice', 'lastPrice', 'volume', 'commission'];
            if (numericFields.includes(name)) {
                const number = parseSavedNumber(savedValue);
                if (number !== null) form.elements[name].value = String(number);
                return;
            }
            form.elements[name].value = savedValue;
        };
        set('symbol', last.symbol);
        set('side', last.side);
        set('leverage', last.leverage);
        set('entryPrice', last.entryPrice);
        set('lastPrice', last.lastPrice);
        set('volume', last.volume ?? defaults.volume);
        set('commission', last.commission ?? defaults.commission);
        set('duration', last.duration);
        set('backgroundIndex', last.backgroundIndex ?? defaults.backgroundIndex ?? 'random');
        set('title', overrides.title ?? defaults.title);
        set('statusText', overrides.statusText ?? defaults.statusText);
        set('asset', overrides.pnlAsset ?? defaults.asset);
        set('email', overrides.email ?? defaults.email);
        set('referral', overrides.referral ?? defaults.referral);
        set('time', overrides.time ?? defaults.time);
        set('language', overrides.language ?? defaults.language ?? 'ru');
        const options = { ...(defaults.options || {}), ...(last.options || {}) };
        if (options.roi !== undefined) form.elements.showRoi.checked = options.roi;
        if (options.pnl !== undefined) form.elements.showPnl.checked = options.pnl;
        if (options.personal !== undefined) form.elements.showPersonalInfo.checked = options.personal;
        if (options.ref !== undefined) form.elements.showInviteCode.checked = options.ref;
        if (options.hold !== undefined) form.elements.showHoldingDuration.checked = options.hold;
        await Promise.all([
            loadSavedAsset('avatar', state.defaults && state.defaults.hasAvatar),
            loadSavedAsset('qr', state.defaults && state.defaults.hasQr),
        ]);
        byId('error').textContent = '';
    } catch (error) {
        byId('error').textContent = error.message;
    }
    await restoreDraft();
    updatePreview();
}

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    byId('download').style.display = 'none';
    if (validate().length) {
        byId('error').textContent = 'Исправьте поля, выделенные красным.';
        return;
    }
    if (!initData) {
        byId('error').textContent = 'Для отправки постера откройте WebApp через бота в Telegram.';
        return;
    }

    byId('error').textContent = '';
    const button = byId('submit');
    button.disabled = true;
    try {
        const data = { initData, avatarDataUrl: selectedImages.avatar, qrDataUrl: selectedImages.qr };
        for (const element of form.elements) {
            if (!element.name) continue;
            data[element.name] = element.type === 'checkbox' ? element.checked : element.value;
        }
        // Read this explicitly as well as in the form loop: `time` is a
        // poster label and must be sent verbatim rather than falling back to
        // the server's generation time.
        data.time = form.elements.namedItem('time').value.trim();
        data.clearAvatar = clearImage.avatar;
        data.clearQr = clearImage.qr;
        const response = await fetch('/api/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(data),
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Не удалось создать постер.');
        }
        const blob = await response.blob();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${value('symbol') || 'poster'}.png`;
        link.click();
        URL.revokeObjectURL(link.href);
        for (const field of ['avatar', 'qr']) {
            selectedImages[field] = '';
            clearImage[field] = false;
            byId(field === 'avatar' ? 'avatarFile' : 'qrFile').value = '';
        }
        await clearDraft();
        byId('download').style.display = 'block';
    } catch (error) {
        byId('error').textContent = error.message;
    } finally {
        button.disabled = false;
    }
});

restoreLastGeneration();
