import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const key = 'kzt_rub_rate';
const rate = 17.7505; // RUB per 100 KZT; fixture, not a live quote.
const oneHour = 60 * 60 * 1_000;
const original = '10 000 ₸';

function mockWorker(source, { cacheAge, fetchMode = 'live', storageFails = false } = {}) {
    let listener;
    let fetches = 0;
    let mode = fetchMode;
    let stored = cacheAge === undefined ? undefined : {
        value: rate, timestamp: Date.now() - cacheAge,
    };

    runInNewContext(source, {
        AbortController, setTimeout, clearTimeout,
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
        fetch: async () => {
            fetches++;
            if (mode === 'offline') throw new Error('Offline');
            if (mode === 'http') return { ok: false, status: 503 };
            return {
                ok: true,
                async json() {
                    return { Valute: {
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

    for (const [name, fixture, expected, fetches] of [
        ['live rate', {}, rate, 1],
        ['fresh cache while offline', { cacheAge: 1_000, fetchMode: 'offline' }, rate, 0],
        ['offline without cache', { fetchMode: 'offline' }, null, 1],
        ['offline with expired cache', { cacheAge: 2 * oneHour, fetchMode: 'offline' }, null, 1],
        ['HTTP error', { fetchMode: 'http' }, null, 1],
        ['invalid API rate', { fetchMode: 'invalid' }, null, 1],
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
        assert.equal(worker.fetches, 2);
    });
}
