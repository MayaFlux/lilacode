const assert = require('node:assert/strict');
const test = require('node:test');

const { resolveAddress } = require('../out/address');

function context(platform, env = {}, directories = []) {
    return {
        platform,
        env,
        effectiveUid: 1001,
        isDirectory: (candidate) => directories.includes(candidate),
    };
}

test('auto resolves the first existing Linux runtime directory', () => {
    const address = resolveAddress('auto', context('linux', {
        XDG_RUNTIME_DIR: '/run/user/custom',
    }, ['/run/user/1001']));

    assert.deepEqual(address, {
        kind: 'unix',
        path: '/run/user/1001/mayaflux-lila.sock',
    });
});

test('auto uses the macOS TMPDIR', () => {
    const address = resolveAddress('auto', context('darwin', {
        TMPDIR: '/private/tmp/user',
    }, ['/private/tmp/user']));

    assert.equal(address.path, '/private/tmp/user/mayaflux-lila.sock');
});

test('Windows auto uses the first existing TEMP or TMP directory for AF_UNIX', () => {
    const env = { TEMP: 'C:\\Temp', TMP: 'C:\\Fallback' };

    assert.deepEqual(resolveAddress('auto', context('win32', env, [env.TEMP, env.TMP])), {
        kind: 'unix',
        path: 'C:\\Temp\\mayaflux-lila.sock',
    });
    assert.deepEqual(resolveAddress('auto', context('win32', env, [env.TMP])), {
        kind: 'unix',
        path: 'C:\\Fallback\\mayaflux-lila.sock',
    });
    assert.throws(() => resolveAddress('auto', context('win32', env)));
});

test('Windows named pipes are selectable explicitly', () => {
    assert.deepEqual(resolveAddress('pipe:mayaflux-lila', context('win32')), {
        kind: 'pipe',
        path: '\\\\.\\pipe\\mayaflux-lila',
    });
});

test('Windows unix:auto explicitly resolves an AF_UNIX file', () => {
    const address = resolveAddress('unix:auto', context('win32', {
        TEMP: 'C:\\Temp',
    }, ['C:\\Temp']));

    assert.deepEqual(address, {
        kind: 'unix',
        path: 'C:\\Temp\\mayaflux-lila.sock',
    });
});

test('explicit TCP accepts bracketed IPv6 and rejects invalid ports', () => {
    assert.deepEqual(resolveAddress('tcp:[::1]:9090', context('linux')), {
        kind: 'tcp',
        host: '::1',
        port: 9090,
    });

    for (const input of ['tcp:127.0.0.1:0', 'tcp:localhost:65536', 'tcp:::1:9090']) {
        assert.throws(() => resolveAddress(input, context('linux')));
    }
});

test('platform-specific and relative local addresses are rejected', () => {
    assert.throws(() => resolveAddress('pipe:mayaflux-lila', context('linux')));
    assert.throws(() => resolveAddress('unix:relative.sock', context('linux')));
    assert.throws(() => resolveAddress('unix:auto', context('darwin')));
});
