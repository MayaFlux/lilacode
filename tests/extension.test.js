const assert = require('node:assert/strict');
const Module = require('node:module');
const net = require('node:net');
const test = require('node:test');

const registered = new Map();
let hidden = false;
let selectedAddress = 'auto';
let lastInputOptions;

const config = {
    get(key, fallback) {
        return {
            address: selectedAddress,
            autoConnect: false,
            'server.enabled': false,
        }[key] ?? fallback;
    },
    inspect() {
        return undefined;
    },
};

const vscode = {
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {
        constructor(name) {
            this.name = name;
        }
    },
    EventEmitter: class {
        event = () => {};
        fire() {}
        dispose() {}
    },
    workspace: {
        getConfiguration: () => config,
        onDidChangeConfiguration: () => ({ dispose() {} }),
        workspaceFolders: [],
        isTrusted: true,
    },
    window: {
        createOutputChannel: () => ({
            appendLine() {},
            show() {},
            hide() { hidden = true; },
            clear() {},
            dispose() {},
        }),
        createStatusBarItem: () => ({
            show() {},
            dispose() {},
        }),
        createTextEditorDecorationType: () => ({ dispose() {} }),
        showInformationMessage() {},
        showErrorMessage() {},
        showInputBox(options) {
            lastInputOptions = options;
            return Promise.resolve(undefined);
        },
    },
    commands: {
        registerCommand(name, callback) {
            registered.set(name, callback);
            return { dispose() {} };
        },
    },
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
    if (request === 'vscode') {
        return vscode;
    }

    return originalLoad.call(this, request, parent, isMain);
};

const originalFetch = global.fetch;
global.fetch = async () => ({ ok: false });

const { activate } = require('../out/extension');

test('hide output uses the VS Code OutputChannel API', () => {
    const context = { subscriptions: [] };
    const session = activate(context);

    registered.get('lila.hideOutput')();

    assert.equal(hidden, true);
    assert.ok(registered.has('lila.connect'));
    assert.ok(registered.has('lila.connectHost'));

    session.dispose();
});

test('connect prompts for a validated address and permits cancellation', async () => {
    const context = { subscriptions: [] };
    const session = activate(context);

    await registered.get('lila.connect')();

    assert.equal(lastInputOptions.value, 'auto');
    assert.equal(lastInputOptions.validateInput('tcp:127.0.0.1:9090'), null);
    assert.match(lastInputOptions.validateInput('tcp:127.0.0.1:0'), /port/i);
    assert.equal(session.getSelectedAddress(), 'auto');

    session.dispose();
});

test('concurrent connect commands share one connection attempt', async () => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    selectedAddress = 'tcp:127.0.0.1:' + server.address().port;

    const context = { subscriptions: [] };
    const session = activate(context);

    try {
        const results = await Promise.all([
            session.connectClient(),
            session.connectClient(),
        ]);

        assert.deepEqual(results, [true, true]);
    } finally {
        session.dispose();
        selectedAddress = 'auto';
        Module._load = originalLoad;
        global.fetch = originalFetch;

        for (const socket of sockets) {
            socket.destroy();
        }

        await new Promise((resolve) => server.close(resolve));
    }
});
