const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

test('docs command remains available when the tag fetch fails', async () => {
    const commands = new Map();
    const vscode = {
        commands: {
            registerCommand(name, command) {
                commands.set(name, command);
                return { dispose() {} };
            },
        },
        languages: {
            registerHoverProvider() {
                return { dispose() {} };
            },
        },
        window: {
            showWarningMessage() {},
        },
    };

    const originalLoad = Module._load;
    const originalFetch = global.fetch;

    Module._load = function(request, parent, isMain) {
        return request === 'vscode'
            ? vscode
            : originalLoad.call(this, request, parent, isMain);
    };
    global.fetch = async () => ({ ok: false });

    try {
        const { registerDocsProvider } = require('../out/docs');
        await registerDocsProvider({ subscriptions: [] });

        assert.ok(commands.has('lila.openDocs'));
    } finally {
        Module._load = originalLoad;
        global.fetch = originalFetch;
    }
});
