const assert = require('node:assert/strict');
const test = require('node:test');

const { readAddressSelection } = require('../out/settings');

function config(values = {}, overrides = {}) {
    return {
        get(key, fallback) {
            return values[key] ?? fallback;
        },
        inspect(key) {
            return overrides[key] ? { globalValue: values[key] } : { defaultValue: values[key] };
        },
    };
}

test('manifest defaults do not select TCP', () => {
    const selected = readAddressSelection(config({
        address: 'auto',
        host: '127.0.0.1',
        port: 9090,
    }));

    assert.deepEqual(selected, { selection: 'auto', migrated: false });
});

test('explicit legacy port is treated as an explicit TCP choice', () => {
    const selected = readAddressSelection(config({
        address: 'auto',
        host: '127.0.0.1',
        port: 8080,
    }, { port: true }));

    assert.deepEqual(selected, {
        selection: 'tcp:127.0.0.1:8080',
        migrated: true,
    });
});

test('explicit address wins over legacy host and port', () => {
    const selected = readAddressSelection(config({
        address: 'unix:/tmp/lila.sock',
        host: 'example.org',
        port: 8080,
    }, { address: true, host: true, port: true }));

    assert.deepEqual(selected, {
        selection: 'unix:/tmp/lila.sock',
        migrated: false,
    });
});
