const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const Module = require('node:module');
const test = require('node:test');

test('the explicit Windows socket adapter selects a packaged binary by architecture', () => {
    const { nativeBinaryPath } = require('../out/windows-unix');

    assert.equal(
        nativeBinaryPath('x64'),
        path.join(__dirname, '..', 'native', 'bin', 'win32-x64', 'af_unix.node'),
    );
    assert.equal(
        nativeBinaryPath('arm64'),
        path.join(__dirname, '..', 'native', 'bin', 'win32-arm64', 'af_unix.node'),
    );
    assert.throws(() => nativeBinaryPath('ia32'), /unsupported Windows architecture/i);
});

test('the native adapter preserves stream connect, data, write, and close events', async () => {
    const { connectWindowsUnix, nativeBinaryPath } = require('../out/windows-unix');
    const binaryPath = nativeBinaryPath();
    const originalLoad = Module._load;
    const writes = [];
    let nativeEvents;
    let closed = false;

    const binding = {
        connect(socketPath, onConnect, onData, onError, onClose) {
            assert.equal(socketPath, 'C:\\Temp\\lila.sock');
            nativeEvents = { onConnect, onData, onError, onClose };
            return {};
        },
        write(_handle, data, callback) {
            writes.push(data.toString());
            callback();
        },
        pause() {},
        resume() {},
        close() { closed = true; },
    };

    Module._load = function(request, parent, isMain) {
        if (request === binaryPath) {
            return binding;
        }

        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        const stream = connectWindowsUnix('C:\\Temp\\lila.sock');
        const connected = new Promise((resolve) => stream.once('connect', resolve));
        nativeEvents.onConnect();
        await connected;

        const data = new Promise((resolve) => stream.once('data', resolve));
        nativeEvents.onData(Buffer.from('reply\n'));
        assert.equal((await data).toString(), 'reply\n');

        await new Promise((resolve, reject) => {
            stream.write('request\n', (error) => error ? reject(error) : resolve());
        });

        assert.deepEqual(writes, ['request\n']);
        stream.destroy();
        assert.equal(closed, true);
    } finally {
        Module._load = originalLoad;
    }
});

test('the Windows socket adapter waits for connect before requesting reads', async () => {
    const { connectWindowsUnix, nativeBinaryPath } = require('../out/windows-unix');
    const binaryPath = nativeBinaryPath();
    const originalLoad = Module._load;
    let resumeCalls = 0;
    let stream;

    const binding = {
        connect() { return {}; },
        write() {},
        pause() {},
        resume() { resumeCalls += 1; },
        close() {},
    };

    Module._load = function(request, parent, isMain) {
        if (request === binaryPath) {
            return binding;
        }

        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        stream = connectWindowsUnix('C:\\Temp\\lila.sock');
        stream.on('data', () => {});

        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(resumeCalls, 0);
    } finally {
        stream?.destroy();
        Module._load = originalLoad;
    }
});

test('explicit Windows AF_UNIX connects to a real socket and exchanges Lila replies', {
    skip: process.platform !== 'win32',
}, async () => {
    const { LilaClient } = require('../out/client');
    const socketPath = path.join(os.tmpdir(), 'lilacode-' + process.pid + '.sock');
    const fixture = path.join(__dirname, '..', 'build', 'Release', 'af_unix_test_server.exe');
    const server = spawn(fixture, [socketPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });

    let client;
    let connectionError;
    let stdout = '';
    let stderr = '';

    server.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    server.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    try {
        await new Promise((resolve, reject) => {
            const details = () => `path=${socketPath}; stdout=${JSON.stringify(stdout)}; stderr=${JSON.stringify(stderr)}`;
            const timeout = setTimeout(() => reject(new Error('AF_UNIX fixture timed out: ' + details())), 5000);

            const fail = (error) => {
                clearTimeout(timeout);
                reject(error);
            };

            server.once('error', fail);
            server.once('exit', (code) => fail(new Error('AF_UNIX fixture exited: ' + code + '; ' + details())));
            server.stdout.once('data', () => {
                if (stdout.includes('READY')) {
                    clearTimeout(timeout);
                    resolve();
                } else {
                    fail(new Error('AF_UNIX fixture did not become ready: ' + details()));
                }
            });
        });

        client = new LilaClient({
            address: { kind: 'unix', path: socketPath },
            onError(error) { connectionError = error; },
        });

        assert.equal(
            await client.connect(),
            true,
            `connect failed: ${connectionError?.stack ?? 'no client error'}; path=${socketPath}; fixture stderr=${stderr}`,
        );
        assert.deepEqual(await client.send('good'), { status: 'success' });
        assert.equal(typeof await client.ping(), 'number');
        assert.deepEqual(await client.send('bad'), {
            status: 'error',
            message: 'failed',
        });
        await assert.rejects(client.send('quit'), /closed/i);
    } finally {
        client?.disconnect();
        server.kill();
    }
});

test('a cancelled Windows AF_UNIX connect settles without a late error', {
    skip: process.platform !== 'win32',
}, async () => {
    const { LilaClient } = require('../out/client');
    const socketPath = path.join(os.tmpdir(), 'lilacode-missing-' + process.pid + '.sock');
    const client = new LilaClient({ address: { kind: 'unix', path: socketPath } });
    const connecting = client.connect();

    client.disconnect();

    assert.equal(await connecting, false);
    assert.equal(client.getState(), 'disconnected');
});
