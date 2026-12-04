// Normalizes user input into the exact strings the BingX poster expects.
// PNL and ROI are never taken from the user: they are calculated from the
// user's margin (volume), leverage, entry price, last price and side.
const DEFAULT_DURATION = '0D 4H 35M 5S';
const DEFAULT_VOLUME = 1000; // user's margin in USDT
const DEFAULT_COMMISSION = 0.05; // percent per side
const DEFAULT_ENTRY_PRICE = 58453.3;
const DEFAULT_LAST_PRICE = 59235.6;
const MOSCOW_TZ = 'Europe/Moscow';

function pick(value, fallback) {
    return value === undefined || value === null || value === '' ? fallback : value;
}

function stabilizeRounding(value, digits) {
    const scale = 10 ** digits;
    const scaled = value * scale;
    const tolerance = Number.EPSILON * Math.max(1, Math.abs(scaled)) * 32;
    return Math.sign(value) * Math.round(Math.abs(scaled) + tolerance) / scale;
}

function parseNumber(value, field) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value === undefined || value === null || value === '') return null;
    let cleaned = String(value)
        .trim()
        .replace(/\s+/g, '')
        .replace(/%$/, '')
        .replace(/x$/i, '');

    // Accept both "1,28" (decimal comma) and "58,883.3" / "58,883" (thousands).
    if (cleaned.includes('.') && cleaned.includes(',')) {
        cleaned = cleaned.replace(/,/g, '');
    } else if (cleaned.includes(',')) {
        const match = cleaned.match(/^(-?\d+),(\d+)$/);
        const looksLikeThousands =
            match && match[2].length === 3 &&
            Math.abs(Number(match[1])) < 1000 &&
            Number(match[1]) !== 0;
        if (match && !looksLikeThousands) {
            cleaned = `${match[1]}.${match[2]}`;
        } else {
            cleaned = cleaned.replace(/,/g, '');
        }
    }

    const numeric = Number(cleaned);
    if (!Number.isFinite(numeric)) {
        throw new Error(`Поле «${field}» должно быть числом, получено: ${value}`);
    }
    return numeric;
}

function formatSigned(value, digits = 2) {
    const numeric = parseNumber(value, 'значение');
    if (numeric === null) return '--';
    const sign = numeric > 0 ? '+' : '';
    const stable = stabilizeRounding(numeric, digits);
    const formatted = new Intl.NumberFormat('en-US', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
        useGrouping: false,
    }).format(Math.abs(stable));
    return `${sign}${stable < 0 ? '-' : ''}${formatted}`;
}

function formatPrice(value) {
    const numeric = parseNumber(value, 'цена');
    if (numeric === null) return '--';
    return new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 20,
        useGrouping: true,
    }).format(numeric);
}

function formatPnl(value) {
    const numeric = parseNumber(value, 'PNL');
    if (numeric === null) return '--';
    const sign = numeric > 0 ? '+' : '';
    const formatted = new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
        useGrouping: true,
    }).format(Math.abs(stabilizeRounding(numeric, 2)));
    return `${sign}${numeric < 0 ? '-' : ''}${formatted}`;
}

function formatUsd(value) {
    const numeric = parseNumber(value, 'сумма');
    if (numeric === null) return '--';
    return new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
        useGrouping: true,
    }).format(numeric);
}

function formatPercent(value) {
    const numeric = parseNumber(value, 'процент');
    if (numeric === null) return '--';
    return `${new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 4,
    }).format(numeric)}%`;
}

function normalizeSide(value) {
    const raw = String(pick(value, 'long')).trim().toLowerCase();
    if (['long', 'лонг', 'buy', 'л', 'b'].includes(raw)) return 'long';
    if (['short', 'шорт', 'sell', 'ш', 's'].includes(raw)) return 'short';
    throw new Error(`Сторона должна быть long/лонг или short/шорт, получено: ${value}`);
}

function normalizeStatus(value) {
    const raw = String(pick(value, 'holding')).trim().toLowerCase();
    if (['holding', 'active', 'активна', 'открыта', 'open'].includes(raw)) return 'holding';
    if (['closed', 'закрыта', 'close'].includes(raw)) return 'closed';
    throw new Error(`Статус должен быть holding/активна или closed/закрыта, получено: ${value}`);
}

function normalizeLeverage(value) {
    const raw = String(pick(value, 1)).trim();
    const suffix = raw.match(/([xX])$/)?.[1] || 'x';
    const numeric = parseNumber(raw, 'плечо');
    if (numeric === null || numeric <= 0) throw new Error('Плечо должно быть больше нуля');
    return `${Number.isInteger(numeric) ? numeric : numeric}${suffix}`;
}

function formatDuration(value) {
    if (value === undefined || value === null || value === '' || value === '-') {
        return DEFAULT_DURATION;
    }
    if (typeof value === 'number' || /^\d+$/.test(String(value).trim())) {
        let total = Math.max(0, Math.floor(Number(value)));
        const days = Math.floor(total / 86400);
        total %= 86400;
        const hours = Math.floor(total / 3600);
        total %= 3600;
        const minutes = Math.floor(total / 60);
        const seconds = total % 60;
        return `${days}D ${hours}H ${minutes}M ${seconds}S`;
    }
    return String(value).trim();
}

function formatMoscow(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: MOSCOW_TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function formatTimestamp(value) {
    if (value === undefined || value === null || value === '') {
        return formatMoscow(new Date());
    }
    if (value instanceof Date) return formatMoscow(value);
    if (typeof value === 'number') return formatMoscow(new Date(value));
    const raw = String(value).trim();
    if (/^\d{10,13}$/.test(raw)) return formatMoscow(new Date(Number(raw)));
    return raw;
}

function normalizeSymbol(value) {
    const raw = String(pick(value, 'BTCUSDT')).toUpperCase().replace(/\s+/g, '');
    if (!raw) throw new Error('Тикер не может быть пустым');
    return raw;
}

// Volume is the user's own funds (margin). PNL and ROI represent BingX-style
// unrealized metrics, which exclude trading fees. Fees are estimated separately
// on the entry and exit notionals.
function computeMetrics({ side, entryPrice, lastPrice, volume, commission, leverage }) {
    const entry = parseNumber(entryPrice, 'цена входа');
    const last = parseNumber(lastPrice, 'последняя цена');
    const margin = parseNumber(volume, 'объём');
    const lev = parseNumber(leverage, 'плечо');
    const commissionPercent = commission === undefined || commission === null || commission === ''
        ? DEFAULT_COMMISSION
        : parseNumber(commission, 'комиссия');
    if (entry === null || entry <= 0) throw new Error('Цена входа должна быть больше нуля');
    if (last === null || last <= 0) throw new Error('Последняя цена должна быть больше нуля');
    if (margin === null || margin <= 0) throw new Error('Объём позиции должен быть больше нуля');
    if (lev === null || lev <= 0) throw new Error('Плечо должно быть больше нуля');
    if (commissionPercent === null || commissionPercent < 0) {
        throw new Error('Комиссия должна быть больше или равна нулю');
    }

    const notional = margin * lev;
    const movement = side === 'short' ? entry - last : last - entry;
    const grossPnl = notional * (movement / entry);
    const feeRate = commissionPercent / 100;
    const entryFee = notional * feeRate;
    const exitNotional = notional * (last / entry);
    const exitFee = exitNotional * feeRate;
    const fees = entryFee + exitFee;
    const pnl = grossPnl;
    const roi = margin > 0 ? (grossPnl / margin) * 100 : 0;
    const netPnl = grossPnl - fees;
    const netRoi = margin > 0 ? (netPnl / margin) * 100 : 0;
    return {
        pnl,
        roi,
        margin,
        volume: margin,
        notional,
        grossPnl,
        fees,
        entryFee,
        exitFee,
        netPnl,
        netRoi,
        commission: commissionPercent,
    };
}

function normalizePosition(input = {}, identity = {}) {
    const side = normalizeSide(input.side);
    const status = normalizeStatus(input.status);
    const symbol = normalizeSymbol(input.symbol);
    const leverageNumber = parseNumber(pick(input.leverage, 1), 'плечо');
    if (leverageNumber === null || leverageNumber <= 0) {
        throw new Error('Плечо должно быть больше нуля');
    }
    const leverage = normalizeLeverage(pick(input.leverage, 1));
    const entryNumber = parseNumber(pick(input.entryPrice, DEFAULT_ENTRY_PRICE), 'цена входа');
    const lastNumber = parseNumber(pick(input.lastPrice, DEFAULT_LAST_PRICE), 'последняя цена');
    if (entryNumber === null || entryNumber <= 0) throw new Error('Цена входа должна быть больше нуля');

    let volume = input.volume === undefined || input.volume === null || input.volume === ''
        ? null
        : parseNumber(input.volume, 'объём');
    const marginInput = input.margin === undefined || input.margin === null || input.margin === ''
        ? null
        : parseNumber(input.margin, 'маржа');
    if (volume === null && marginInput !== null) {
        if (marginInput <= 0) throw new Error('Маржа должна быть больше нуля');
        // margin is the user's own funds; volume/margin is the same concept.
        volume = marginInput;
    }

    let commission = input.commission === undefined || input.commission === null || input.commission === ''
        ? DEFAULT_COMMISSION
        : parseNumber(input.commission, 'комиссия');
    if (commission === null || commission < 0) {
        throw new Error('Комиссия должна быть больше или равна нулю');
    }

    // Backward compatibility for direct renderer calls/tests that still pass
    // explicit ROI/PNL. The bot never accepts these values from the user.
    const hasExplicitMetrics = input.roi !== undefined || input.pnl !== undefined;
    let pnl;
    let roi;
    let margin;
    let grossPnl;
    let fees;
    let netPnl;
    let netRoi;

    if (volume === null && hasExplicitMetrics) {
        roi = parseNumber(pick(input.roi, 1.28), 'ROI');
        pnl = parseNumber(pick(input.pnl, 12.76), 'PNL');
        volume = DEFAULT_VOLUME;
        margin = volume / leverageNumber;
        grossPnl = pnl;
        fees = 0;
        netPnl = pnl;
        netRoi = roi;
    } else {
        if (volume === null) volume = DEFAULT_VOLUME;
        ({ pnl, roi, margin, grossPnl, fees, netPnl, netRoi, commission } = computeMetrics({
            side,
            entryPrice: entryNumber,
            lastPrice: lastNumber,
            volume,
            commission,
            leverage: leverageNumber,
        }));
    }

    let backgroundIndex = input.backgroundIndex;
    if (backgroundIndex === '' || backgroundIndex === null || backgroundIndex === undefined) {
        backgroundIndex = null;
    } else {
        const index = Number(backgroundIndex);
        if (!Number.isInteger(index) || index < 1) {
            throw new Error('Номер фона должен быть целым числом от 1 до 7');
        }
        backgroundIndex = index;
    }

    const language = String(pick(input.language, 'ru')).toLowerCase() === 'en' ? 'en' : 'ru';
    const statusText = String(pick(
        input.statusText,
        language === 'en'
            ? (status === 'holding' ? 'Active' : 'Closed')
            : (status === 'holding' ? 'Активна' : 'Закрыта'),
    )).trim() || (status === 'holding' ? 'Активна' : 'Закрыта');

    return {
        symbol,
        displaySymbol: symbol.replace(/[-_/]/g, ''),
        side,
        sideText: side === 'long' ? 'Лонг' : 'Шорт',
        leverage,
        leverageNumber,
        status,
        statusText,
        typeLabel: String(pick(input.typeLabel, language === 'en' ? 'Perp' : 'Бессрочн.')).trim() || 'Бессрочн.',
        language,
        roi,
        roiText: `${formatSigned(roi, 2)}%`,
        pnl,
        pnlText: formatPnl(pnl),
        netPnl,
        netPnlText: formatPnl(netPnl),
        netRoi,
        netRoiText: `${formatSigned(netRoi, 2)}%`,
        pnlAsset: String(pick(input.pnlAsset, 'USDT')).trim() || 'USDT',
        volume,
        volumeText: formatUsd(volume),
        margin,
        notional: margin * leverageNumber,
        grossPnl,
        fees,
        feesText: formatPnl(fees),
        commission,
        commissionText: formatPercent(commission),
        entryPrice: formatPrice(entryNumber),
        lastPrice: formatPrice(lastNumber),
        duration: formatDuration(input.duration),
        time: formatTimestamp(input.time),
        email: String(pick(input.email, identity.email || 'mo***6@gmail.com')).trim(),
        referral: String(pick(input.referral, identity.referral || '07PPCZ')).trim(),
        avatarDataUrl: input.avatarDataUrl || null,
        qrDataUrl: input.qrDataUrl || null,
        isDemo: Boolean(input.isDemo),
        demoLabel: String(pick(input.demoLabel, 'Демо')).trim(),
        isPositive: roi >= 0,
        isLong: side === 'long',
        backgroundKind: roi >= 0 ? 'positive' : 'negative',
        backgroundIndex,
    };
}

module.exports = {
    normalizePosition,
    computeMetrics,
    parseNumber,
    formatSigned,
    formatPrice,
    formatPnl,
    formatUsd,
    formatPercent,
    formatDuration,
    formatTimestamp,
    formatMoscow,
    normalizeSide,
    normalizeStatus,
    normalizeLeverage,
    DEFAULT_DURATION,
    DEFAULT_VOLUME,
    DEFAULT_COMMISSION,
    MOSCOW_TZ,
};
