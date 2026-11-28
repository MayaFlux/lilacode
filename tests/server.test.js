const assert = require('node:assert/strict');
const test = require('node:test');

const { LilaServer, ServerState } = require('../out/server');

test('start waits for the exact Lila ready marker', async () => {
    const output = [];
    const server = new LilaServer({
        serverPath: process.execPath,
        serverArgs: [
            '-e',
            'setTimeout(() => console.log("LILA_SERVER_READY"), 40); setInterval(() => {}, 1000)',
        ],
        onOutput: (text) => output.push(text),
    });

    const starting = server.start();

    assert.equal(server.getState(), ServerState.Starting);
    assert.equal(await starting, true);
    assert.equal(server.getState(), ServerState.Running);
    assert.match(output.join(''), /LILA_SERVER_READY/);

    await server.stop();
    assert.equal(server.getState(), ServerState.Stopped);
});

test('an early process exit never reports ready', async () => {
    const server = new LilaServer({
        serverPath: process.execPath,
        serverArgs: ['-e', 'process.exit(4)'],
    });

    assert.equal(await server.start(), false);
    assert.equal(server.getState(), ServerState.Stopped);
});

test('stop during startup settles the waiter', async () => {
    const server = new LilaServer({
        serverPath: process.execPath,
        serverArgs: ['-e', 'setInterval(() => {}, 1000)'],
    });

    const starting = server.start();
    await server.stop();

    assert.equal(await starting, false);
    assert.equal(server.getState(), ServerState.Stopped);
});
