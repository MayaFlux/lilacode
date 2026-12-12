const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') {
    throw new Error('Build the Windows AF_UNIX adapter on a Windows host');
}

const root = path.join(__dirname, '..');
const nodeGyp = require.resolve('node-gyp/bin/node-gyp.js');
const requested = process.argv.slice(2);
const architectures = requested.length > 0 ? requested : ['x64', 'arm64'];

for (const architecture of architectures) {
    if (architecture !== 'x64' && architecture !== 'arm64') {
        throw new Error('Unsupported Windows AF_UNIX architecture: ' + architecture);
    }

    const result = spawnSync(
        process.execPath,
        [nodeGyp, 'rebuild', '--arch=' + architecture],
        { cwd: root, stdio: 'inherit' },
    );

    if (result.status !== 0) {
        throw new Error('Windows AF_UNIX build failed for ' + architecture);
    }

    const source = path.join(root, 'build', 'Release', 'af_unix.node');
    const destination = path.join(root, 'native', 'bin', 'win32-' + architecture);

    fs.mkdirSync(destination, { recursive: true });
    fs.copyFileSync(source, path.join(destination, 'af_unix.node'));
}
