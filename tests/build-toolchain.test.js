const assert = require('node:assert/strict');
const test = require('node:test');

const VisualStudioFinder = require('node-gyp/lib/find-visualstudio');

test('Windows native build recognizes Visual Studio 2026', () => {
    const finder = new VisualStudioFinder({ major: 22 });
    const version = finder.getVersionInfo({ version: '18.0.0' });

    assert.equal(version.versionYear, 2026);
});
