const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LilaClient } = require('../out/client');

async function withServer(listener, run) {
    const sockets = new Set();
    const name = 'lilacode-' + process.pid + '-' + Math.random().toString(16).slice(2);
    const socketPath = process.platform === 'win32'
        ? '\\\\.\\pipe\\' + name
        : path.join(os.tmpdir(), name + '.sock');
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        listener(socket);
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
    });

    try {
        await run({
            kind: process.platform === 'win32' ? 'pipe' : 'unix',
            path: socketPath,
        });
    } finally {
        for (const socket of sockets) {
            socket.destroy();
        }

        await new Promise((resolve) => server.close(resolve));
    }
}

test('empty eval reply and split JSON error reach the right requests', async () => {
    await withServer((socket) => {
        let requests = '';

        socket.on('data', (chunk) => {
            requests += chunk.toString();

            if (requests.includes('@session') && requests.includes('good\n') && requests.includes('bad\n')) {
                socket.write('{"status":"success","message":"ready"}\n');
                socket.write('\n{"status":"error","mes');
                socket.write('sage":"failed"}\n');
                requests = '';
            }
        });
    }, async (address) => {
        const replies = [];
        const client = new LilaClient({
            address,
            onResponse: (reply) => replies.push(reply),
        });

        assert.equal(await client.connect(), true);

        const first = client.send('good');
        const second = client.send('bad');

        assert.deepEqual(await first, { status: 'success' });
        assert.deepEqual(await second, { status: 'error', message: 'failed' });
        assert.deepEqual(replies, [
            { status: 'success' },
            { status: 'error', message: 'failed' },
        ]);

        client.disconnect();
    });
});

test('disconnect rejects pending evaluations and does not reuse them', async () => {
    await withServer(() => {}, async (address) => {
        const client = new LilaClient({ address });

        assert.equal(await client.connect(), true);

        const pending = client.send('never answered');
        client.disconnect();

        await assert.rejects(pending, /Disconnected/);
        assert.equal(client.getPendingCount(), 0);
    });
});

test('an explicit TCP connection uses its selected port', async () => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.on('data', (chunk) => {
            if (chunk.toString().includes('@session')) {
                socket.write('{"status":"success","message":"ready"}\n');
            }
        });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
        const address = {
            kind: 'tcp',
            host: '127.0.0.1',
            port: server.address().port,
        };
        const client = new LilaClient({ address });

        assert.equal(await client.connect(), true);
        client.disconnect();
    } finally {
        for (const socket of sockets) {
            socket.destroy();
        }

        await new Promise((resolve) => server.close(resolve));
    }
});

test('a synchronous transport error settles and permits another attempt', async () => {
    const client = new LilaClient({
        address: { kind: 'invalid' },
    });

    assert.equal(await client.connect(), false);
    assert.equal(await client.connect(), false);
    assert.equal(client.getState(), 'error');
});

test('oversized blocks are refused before reaching the current upstream decoder', async () => {
    await withServer(() => {}, async (address) => {
        const client = new LilaClient({ address });
        assert.equal(await client.connect(), true);

        try {
            await assert.rejects(
                Promise.race([
                    client.send('x'.repeat(16 * 1024)),
                    new Promise((_, reject) => {
                        setTimeout(() => reject(new Error('send did not reject')), 100);
                    }),
                ]),
                /16 KiB/,
            );
        } finally {
            client.disconnect();
        }
    });
});
