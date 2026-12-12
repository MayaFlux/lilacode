import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

/** The one endpoint selected for a Lila connection. */
export type ResolvedAddress =
    | { kind: 'tcp'; host: string; port: number }
    | { kind: 'unix'; path: string }
    | { kind: 'pipe'; path: string };

/** Platform inputs used by address resolution. */
export interface AddressContext {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    effectiveUid?: number;
    isDirectory(candidate: string): boolean;
}

const SOCKET_NAME = 'mayaflux-lila.sock';
const PIPE_PREFIX = '\\\\.\\pipe\\';
const DEFAULT_PIPE = PIPE_PREFIX + 'mayaflux-lila';

/** Read the host process environment without caching it across connections. */
function systemContext(): AddressContext {
    return {
        platform: process.platform,
        env: process.env,
        effectiveUid: process.geteuid?.(),
        isDirectory(candidate: string): boolean {
            try {
                return fs.statSync(candidate).isDirectory();
            } catch {
                return false;
            }
        },
    };
}

/** Resolve the same first existing absolute runtime directory as MayaFluxHost. */
function runtimeSocketPath(context: AddressContext): string {
    const osPath = context.platform === 'win32' ? path.win32 : path.posix;
    const candidates: Array<string | undefined> = [];

    if (context.platform === 'win32') {
        candidates.push(context.env.TEMP, context.env.TMP);
    } else if (context.platform === 'darwin') {
        candidates.push(context.env.TMPDIR);
    } else {
        candidates.push(context.env.XDG_RUNTIME_DIR);

        if (context.effectiveUid !== undefined) {
            candidates.push('/run/user/' + context.effectiveUid);
        }
    }

    for (const candidate of candidates) {
        if (!candidate || !osPath.isAbsolute(candidate)) {
            continue;
        }

        if (context.isDirectory(candidate)) {
            return osPath.join(candidate, SOCKET_NAME);
        }
    }

    throw new Error('No existing absolute MayaFlux runtime directory was found');
}

/** Parse an explicitly selected TCP endpoint. */
function parseTcpAddress(value: string): ResolvedAddress {
    let host: string;
    let portText: string;

    if (value.startsWith('[')) {
        const match = /^\[([^\]]+)\]:(\d+)$/.exec(value);

        if (!match || net.isIP(match[1]) !== 6) {
            throw new Error('Invalid bracketed TCP IPv6 address');
        }

        host = match[1];
        portText = match[2];
    } else {
        const match = /^([^:\s]+):(\d+)$/.exec(value);

        if (!match) {
            throw new Error('TCP address must be tcp:<host>:<port>');
        }

        host = match[1];
        portText = match[2];
    }

    const port = Number(portText);

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('TCP port must be between 1 and 65535');
    }

    return { kind: 'tcp', host, port };
}

/** Resolve a named pipe selected on Windows. */
function parsePipeAddress(name: string): ResolvedAddress {
    if (name.startsWith(PIPE_PREFIX)) {
        name = name.slice(PIPE_PREFIX.length);
    }

    if (!name || /[\\/\x00-\x1f]/.test(name)) {
        throw new Error('Pipe name must be a nonempty local name');
    }

    return { kind: 'pipe', path: PIPE_PREFIX + name };
}

/** Resolve a configured Lila address without opening a connection. */
export function resolveAddress(
    selection: string,
    context: AddressContext = systemContext(),
): ResolvedAddress {
    if (selection === 'auto') {
        if (context.platform === 'win32') {
            return { kind: 'pipe', path: DEFAULT_PIPE };
        }

        return { kind: 'unix', path: runtimeSocketPath(context) };
    }

    if (selection === 'unix:auto') {
        return { kind: 'unix', path: runtimeSocketPath(context) };
    }

    if (selection.startsWith('unix:')) {
        const socketPath = selection.slice('unix:'.length);
        const osPath = context.platform === 'win32' ? path.win32 : path.posix;

        if (!osPath.isAbsolute(socketPath) || /[\x00-\x1f]/.test(socketPath)) {
            throw new Error('Unix socket path must be absolute');
        }

        return { kind: 'unix', path: socketPath };
    }

    if (selection.startsWith('pipe:')) {
        if (context.platform !== 'win32') {
            throw new Error('Named pipes are available only on Windows');
        }

        return parsePipeAddress(selection.slice('pipe:'.length));
    }

    if (selection.startsWith('tcp:')) {
        return parseTcpAddress(selection.slice('tcp:'.length));
    }

    throw new Error('Address must be auto, unix:, pipe:, or tcp:');
}

/** Show the exact selected endpoint in status and error messages. */
export function describeAddress(address: ResolvedAddress): string {
    if (address.kind === 'tcp') {
        const host = net.isIP(address.host) === 6
            ? '[' + address.host + ']'
            : address.host;

        return 'tcp:' + host + ':' + address.port;
    }

    return address.kind + ':' + address.path;
}
