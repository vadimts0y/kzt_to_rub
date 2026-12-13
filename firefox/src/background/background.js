//background.js


const CACHE_KEY = 'kzt_rub_rate';
const TTL = 1000 * 60 * 60; // 1 час

let pendingRequest = null;

function isPositive(value) {
    return Number.isFinite(value) && value > 0;
}

function makeQuote(value, nominal, date) {
    if (!isPositive(value) || !isPositive(nominal)) {
        throw new Error('Invalid KZT rate or nominal');
    }

    const time = Date.parse(date);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
        throw new Error('Invalid exchange-rate date');
    }

    // Конвертер и кэш версии 1.0.0 используют рубли за 100 тенге.
    const normalized = value * (100 / nominal);
    if (!isPositive(normalized)) throw new Error('Invalid normalized rate');

    return { value: normalized, date };
}

async function readDaily(response) {
    const data = await response.json();
    const kzt = data.Valute?.KZT;

    return makeQuote(kzt?.Value, kzt?.Nominal, data.Date?.slice(0, 10));
}

async function readCentralBank(response) {
    const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
    const currency = Array.from(xml.querySelectorAll('ValCurs > Valute'))
        .find(node => node.querySelector('CharCode')?.textContent.trim() === 'KZT');
    if (!currency) throw new Error('KZT missing from Bank of Russia response');

    const value = currency.querySelector('Value')?.textContent.trim().replace(',', '.');
    const nominal = currency.querySelector('Nominal')?.textContent.trim();
    const date = xml.documentElement.getAttribute('Date')?.split('.').reverse().join('-');

    return makeQuote(Number(value), Number(nominal), date);
}

async function readNationalBank(response) {
    const data = await response.json();
    if (data.base !== 'KZT' || data.quote !== 'RUB') {
        throw new Error('Unexpected Frankfurter currency pair');
    }

    return makeQuote(data.rate, 1, data.date);
}

const sources = [
    ['https://www.cbr-xml-daily.ru/daily_json.js', readDaily],
    ['https://www.cbr.ru/scripts/XML_daily.asp', readCentralBank],
    ['https://api.frankfurter.dev/v2/providers/nbk/rate/kzt/rub', readNationalBank]
];

async function refreshRate() {
    const result = await chrome.storage.local.get(CACHE_KEY);
    const cached = result[CACHE_KEY];
    const validCache = isPositive(cached?.value) && Number.isFinite(cached.timestamp);
    if (validCache && Date.now() - cached.timestamp <= TTL) return cached.value;

    for (const [url, readQuote] of sources) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        let quote;

        try {
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP error: ${response.status}`);

            quote = await readQuote(response);
            if (validCache && cached.date && quote.date < cached.date) {
                throw new Error('Quote is older than the cached rate');
            }
        } catch (e) {
            console.error('Failed to fetch rate:', url, e);
            continue;
        } finally {
            clearTimeout(timeout);
        }

        try {
            await chrome.storage.local.set({
                [CACHE_KEY]: { ...quote, timestamp: Date.now() }
            });
        } catch (e) {
            console.error('Failed to cache rate:', e);
        }

        return quote.value;
    }

    return null;
}

function getRate() {
    if (!pendingRequest) {
        pendingRequest = refreshRate().finally(() => {
            pendingRequest = null;
        });
    }

    return pendingRequest;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'GET_RATE') {
        getRate()
            .then(sendResponse)
            .catch(() => sendResponse(null));

        return true; // async response
    }
});
