import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const key = 'kzt_rub_rate';
const rate = 17.7505; // RUB per 100 KZT; fixture, not a live quote.
const oneHour = 60 * 60 * 1_000;
const original = '10 000 ₸';

function mockWorker(source, { cacheAge, cacheDate, fetchMode = 'live', storageFails = false, fetchResponse, timer = setTimeout } = {}) {
    let listener;
    let fetches = 0;
    let mode = fetchMode;
    let stored = cacheAge === undefined ? undefined : {
        value: rate, date: cacheDate, timestamp: Date.now() - cacheAge,
    };

    runInNewContext(source, {
        AbortController, setTimeout: timer, clearTimeout,
        console: { error() {} },
        chrome: {
            runtime: { onMessage: { addListener(fn) { listener = fn; } } },
            storage: { local: {
                async get(requestedKey) {
                    assert.equal(requestedKey, key);
                    if (storageFails) throw new Error('Storage unavailable');
                    return stored ? { [key]: stored } : {};
                },
                async set(record) { stored = record[key]; },
            } },
        },
        fetch: async (url, options) => {
            fetches++;
            if (fetchResponse) return fetchResponse(url, options);
            if (mode === 'offline') throw new Error('Offline');
            if (mode === 'http') return { ok: false, status: 503 };
            return {
                ok: true,
                async json() {
                    return { Date: '2026-12-12T11:30:00+03:00', Valute: {
                        USD: { Value: 80 },
                        KZT: { Value: mode === 'invalid' ? 'not a number' : rate, Nominal: 100 },
                    } };
                },
            };
        },
    });

    return {
        request: () => new Promise((resolve) => {
            assert.equal(listener({ type: 'GET_RATE' }, {}, resolve), true);
        }),
        get fetches() { return fetches; },
        setMode(value) { mode = value; },
    };
}

for (const browser of ['chrome', 'firefox']) {
    const source = readFileSync(new URL(
        `../${browser}/src/background/background.js`, import.meta.url,
    ), 'utf8');
    // Load the shipped ESM converter in Node even though the package is CommonJS.
    const converter = readFileSync(new URL(
        `../${browser}/src/content/converter.js`, import.meta.url,
    ));
    const { convertKztToRub, buildDisplay } =
        await import(`data:text/javascript;base64,${converter.toString('base64')}`);
    const sources = browser === 'firefox' ? 3 : 1;

    for (const [name, fixture, expected, fetches] of [
        ['live rate', {}, rate, 1],
        ['fresh cache while offline', { cacheAge: 1_000, fetchMode: 'offline' }, rate, 0],
        ['offline without cache', { fetchMode: 'offline' }, null, sources],
        ['offline with expired cache', { cacheAge: 2 * oneHour, fetchMode: 'offline' }, null, sources],
        ['HTTP error', { fetchMode: 'http' }, null, sources],
        ['invalid API rate', { fetchMode: 'invalid' }, null, sources],
        ['storage read error', { storageFails: true }, null, 0],
    ]) {
        test(`${browser}: ${name}`, { timeout: 2_000 }, async () => {
            const worker = mockWorker(source, fixture);
            const response = await worker.request();
            assert.equal(response, expected);
            assert.equal(worker.fetches, fetches);

            const rub = convertKztToRub(10_000, response);
            assert.equal(rub, expected === null ? null : 1_775);
            const display = buildDisplay(original, rub);
            if (expected === null) assert.equal(display, original);
            else assert.match(display, /^10 000 ₸ \(≈ 1\s775 ₽\)$/u);
        });
    }

    test(`${browser}: a new request recovers after offline failure`, { timeout: 2_000 }, async () => {
        const worker = mockWorker(source, { fetchMode: 'offline' });
        assert.equal(await worker.request(), null);
        worker.setMode('live');
        assert.equal(await worker.request(), rate);
        assert.equal(await worker.request(), rate);
        assert.equal(worker.fetches, sources + 1);
    });
}

const firefox = readFileSync(new URL('../firefox/src/background/background.js', import.meta.url), 'utf8');
const daily = 'https://www.cbr-xml-daily.ru/daily_json.js';
const centralBank = 'https://www.cbr.ru/scripts/XML_daily.asp';
const nationalBank = 'https://api.frankfurter.dev/v2/providers/nbk/rate/kzt/rub';

test('firefox: daily nominal is used; simultaneous tabs share the request', async () => {
    const worker = mockWorker(firefox, {
        fetchResponse(url) {
            assert.equal(url, daily);
            return { ok: true, json: async () => ({
                Date: '2026-12-12', Valute: { KZT: { Value: 1.75, Nominal: 10 } },
            }) };
        },
    });
    assert.deepEqual(await Promise.all([worker.request(), worker.request()]), [17.5, 17.5]);
    assert.equal(worker.fetches, 1);
});

for (const [label, change, expected] of [
    ['valid NBK quote per tenge', {}, 17.5],
    ['reversed pair', { base: 'RUB', quote: 'KZT' }, null],
    ['older than the expired cache', { date: '2026-12-10' }, null],
    ['invalid NBK rate', { rate: 0 }, null],
]) {
    test(`firefox: timeout, HTTP error, then ${label}`, { timeout: 2_000 }, async () => {
        const calls = [];
        const worker = mockWorker(firefox, {
            cacheAge: 2 * oneHour, cacheDate: '2026-12-11',
            timer: callback => setTimeout(callback, 5),
            fetchResponse(url, { signal }) {
                calls.push(url);
                if (url === daily) {
                    return new Promise((resolve, reject) => {
                        signal.addEventListener('abort', () => reject(new Error('Timeout')));
                    });
                }
                if (url === centralBank) return { ok: false, status: 503 };
                return { ok: true, json: async () => ({
                    base: 'KZT', quote: 'RUB', date: '2026-12-12', rate: 0.175, ...change,
                }) };
            },
        });
        assert.equal(await worker.request(), expected);
        assert.deepEqual(calls, [daily, centralBank, nationalBank]);
    });
}
