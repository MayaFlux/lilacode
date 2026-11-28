import * as path from 'node:path';
import { Duplex } from 'node:stream';

interface NativeHandle {}

interface NativeBinding {
    connect(
        socketPath: string,
        onConnect: () => void,
        onData: (data: Buffer) => void,
        onError: (message: string) => void,
        onClose: () => void,
    ): NativeHandle;
    write(handle: NativeHandle, data: Buffer, callback: (error?: string) => void): void;
    pause(handle: NativeHandle): void;
    resume(handle: NativeHandle): void;
    close(handle: NativeHandle): void;
}

/** Locate the Node-API binary packaged for one Windows architecture. */
export function nativeBinaryPath(architecture: string = process.arch): string {
    if (architecture !== 'x64' && architecture !== 'arm64') {
        throw new Error('Unsupported Windows architecture for AF_UNIX: ' + architecture);
    }

    return path.join(
        __dirname,
        '..',
        'native',
        'bin',
        'win32-' + architecture,
        'af_unix.node',
    );
}

/** Convert native WinSock events into the stream contract used by LilaClient. */
class WindowsUnixStream extends Duplex {
    private readonly handle: NativeHandle;
    private connected = false;

    constructor(socketPath: string, binding: NativeBinding) {
        super({ allowHalfOpen: false, autoDestroy: true });

        this.binding = binding;
        this.handle = binding.connect(
            socketPath,
            () => {
                this.connected = true;
                this.emit('connect');
            },
            (data) => {
                if (!this.push(data)) {
                    this.binding.pause(this.handle);
                }
            },
            (message) => this.destroy(new Error(message)),
            () => this.push(null),
        );
    }

    private readonly binding: NativeBinding;

    _read(): void {
        if (this.handle && this.connected) {
            this.binding.resume(this.handle);
        }
    }

    _write(
        chunk: Buffer,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
    ): void {
        this.binding.write(this.handle, chunk, (message) => {
            callback(message ? new Error(message) : null);
        });
    }

    _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        this.connected = false;
        this.binding.close(this.handle);
        callback(error);
    }
}

/** Open an explicitly requested AF_UNIX socket through the native adapter. */
export function connectWindowsUnix(socketPath: string): Duplex {
    let binding: NativeBinding;

    try {
        binding = require(nativeBinaryPath()) as NativeBinding;
    } catch (error) {
        throw new Error('Windows AF_UNIX adapter is missing from this VSIX: ' + String(error));
    }

    return new WindowsUnixStream(socketPath, binding);
}
