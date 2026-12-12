import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { Duplex } from 'node:stream';
import { ResolvedAddress } from './address';
import { openConnection } from './transport';

export type ClientState = 'disconnected' | 'connecting' | 'connected' | 'error';

export type LilaReply =
    | { status: 'success'; message?: string }
    | { status: 'error'; message: string }
    | { status: 'raw'; data: string };

interface PendingRequest {
    kind: 'control' | 'eval';
    resolve(reply: LilaReply): void;
    reject(error: Error): void;
}

interface QueuedEvaluation {
    code: string;
    resolve(reply: LilaReply): void;
    reject(error: Error): void;
}

/** Inputs and UI callbacks for one Lila client. */
export interface LilaClientOptions {
    address: ResolvedAddress;
    onResponse?(reply: LilaReply): void;
    onStateChange?(state: ClientState): void;
    onError?(error: Error): void;
}

const CONNECT_TIMEOUT_MS = 5000;
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_REPLY_BYTES = 1024 * 1024;
const MAX_PENDING = 256;

/** Owns one Lila stream and matches each line reply to its request. */
export class LilaClient {
    private address: ResolvedAddress;
    private socket: Duplex | null = null;
    private state: ClientState = 'disconnected';
    private generation = 0;
    private connectPromise: Promise<boolean> | null = null;
    private finishConnect: ((success: boolean) => void) | null = null;
    private connectTimer: NodeJS.Timeout | null = null;
    private decoder = new StringDecoder('utf8');
    private lineBuffer = '';
    private pending: PendingRequest[] = [];
    private queued: QueuedEvaluation[] = [];

    constructor(private readonly options: LilaClientOptions) {
        this.address = options.address;
    }

    /** Open the selected endpoint once, with a bounded connection attempt. */
    connect(): Promise<boolean> {
        if (this.isConnected()) {
            return Promise.resolve(true);
        }

        if (this.connectPromise) {
            return this.connectPromise;
        }

        const generation = ++this.generation;
        this.decoder = new StringDecoder('utf8');
        this.lineBuffer = '';
        this.setState('connecting');

        let startupError: unknown = null;

        this.connectPromise = new Promise<boolean>((resolve) => {
            this.finishConnect = resolve;

            let socket: Duplex;

            try {
                socket = openConnection(this.address);
            } catch (error) {
                startupError = error;
                return;
            }

            this.socket = socket;

            socket.once('connect', () => {
                if (generation !== this.generation) {
                    return;
                }

                this.clearConnectTimer();
                this.setState('connected');
                this.completeConnect(true);
                this.setupSession();
                this.flushQueue();
            });

            socket.on('data', (chunk: Buffer) => {
                if (generation === this.generation) {
                    this.handleData(generation, chunk);
                }
            });

            socket.on('error', (error: Error) => {
                this.failConnection(generation, error);
            });

            socket.on('close', () => {
                if (generation === this.generation) {
                    this.failConnection(generation, new Error('Lila connection closed'));
                }
            });

            this.connectTimer = setTimeout(() => {
                this.failConnection(generation, new Error('Lila connection timed out'));
            }, CONNECT_TIMEOUT_MS);
        });

        const attempt = this.connectPromise;

        if (startupError !== null) {
            this.failConnection(generation, startupError);
        }

        return attempt;
    }

    /** Switch to an explicit endpoint and discard the old connection's work. */
    connectTo(address: ResolvedAddress): Promise<boolean> {
        this.disconnect();
        this.address = address;

        return this.connect();
    }

    /** Close this stream and fail every request that belongs to it. */
    disconnect(): void {
        this.generation += 1;
        this.clearConnectTimer();

        const socket = this.socket;
        this.socket = null;
        socket?.destroy();

        this.completeConnect(false);
        this.failPending(new Error('Disconnected'));
        this.decoder = new StringDecoder('utf8');
        this.lineBuffer = '';
        this.setState('disconnected');
    }

    /** Send one code block and await its one reply line. */
    send(code: string): Promise<LilaReply> {
        if (Buffer.byteLength(code, 'utf8') + 1 > MAX_REQUEST_BYTES) {
            return Promise.reject(
                new Error('Lila blocks over 16 KiB are unsafe with the current listener'),
            );
        }

        if (this.state === 'connecting') {
            return new Promise<LilaReply>((resolve, reject) => {
                if (this.queued.length >= MAX_PENDING) {
                    reject(new Error('Too many queued Lila evaluations'));
                    return;
                }

                this.queued.push({ code, resolve, reject });
            });
        }

        if (!this.isConnected()) {
            return Promise.reject(new Error('Not connected to Lila'));
        }

        return this.writeRequest(code, 'eval');
    }

    /** Measure one round trip without confusing it with evaluation replies. */
    async ping(): Promise<number> {
        if (!this.isConnected()) {
            throw new Error('Not connected to Lila');
        }

        const start = performance.now();
        const reply = await this.writeRequest('@ping', 'control');

        if (reply.status !== 'success' || reply.message !== 'pong') {
            throw new Error('Unexpected ping reply');
        }

        return performance.now() - start;
    }

    isConnected(): boolean {
        return this.state === 'connected' && this.socket !== null && !this.socket.destroyed;
    }

    getState(): ClientState {
        return this.state;
    }

    getAddress(): ResolvedAddress {
        return this.address;
    }

    getPendingCount(): number {
        return this.pending.length + this.queued.length;
    }

    private setState(state: ClientState): void {
        if (this.state === state) {
            return;
        }

        this.state = state;
        this.options.onStateChange?.(state);
    }

    private completeConnect(success: boolean): void {
        const finish = this.finishConnect;
        this.finishConnect = null;
        this.connectPromise = null;
        finish?.(success);
    }

    private clearConnectTimer(): void {
        if (this.connectTimer) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
        }
    }

    private failConnection(generation: number, cause: unknown): void {
        if (generation !== this.generation) {
            return;
        }

        this.generation += 1;
        this.clearConnectTimer();

        const socket = this.socket;
        this.socket = null;
        socket?.destroy();

        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.completeConnect(false);
        this.failPending(error);
        this.setState('error');
        this.options.onError?.(error);
    }

    private failPending(error: Error): void {
        const pending = this.pending;
        const queued = this.queued;
        this.pending = [];
        this.queued = [];

        for (const request of pending) {
            request.reject(error);
        }

        for (const evaluation of queued) {
            evaluation.reject(error);
        }
    }

    private setupSession(): void {
        const sessionId = randomUUID();
        void this.writeRequest('@session ' + sessionId, 'control').catch(() => {});
    }

    private flushQueue(): void {
        const queued = this.queued;
        this.queued = [];

        for (const evaluation of queued) {
            void this.send(evaluation.code).then(evaluation.resolve, evaluation.reject);
        }
    }

    private writeRequest(text: string, kind: PendingRequest['kind']): Promise<LilaReply> {
        const socket = this.socket;

        if (!socket || socket.destroyed) {
            return Promise.reject(new Error('Not connected to Lila'));
        }

        if (this.pending.length >= MAX_PENDING) {
            return Promise.reject(new Error('Too many pending Lila requests'));
        }

        return new Promise<LilaReply>((resolve, reject) => {
            this.pending.push({ kind, resolve, reject });

            try {
                socket.write(text.replace(/[\r\n]+$/, '') + '\n');
            } catch (error) {
                this.failConnection(this.generation, error);
            }
        });
    }

    private handleData(generation: number, chunk: Buffer): void {
        this.lineBuffer += this.decoder.write(chunk);

        let newline = this.lineBuffer.indexOf('\n');

        while (newline >= 0) {
            const line = this.lineBuffer.slice(0, newline).replace(/\r$/, '');
            this.lineBuffer = this.lineBuffer.slice(newline + 1);

            if (Buffer.byteLength(line) > MAX_REPLY_BYTES) {
                this.failConnection(generation, new Error('Lila reply exceeded 1 MiB'));
                return;
            }

            this.deliverLine(line);

            if (generation !== this.generation) {
                return;
            }

            newline = this.lineBuffer.indexOf('\n');
        }

        if (Buffer.byteLength(this.lineBuffer) > MAX_REPLY_BYTES) {
            this.failConnection(generation, new Error('Lila reply exceeded 1 MiB'));
        }
    }

    private deliverLine(line: string): void {
        const request = this.pending.shift();

        if (!request) {
            return;
        }

        let reply: LilaReply;

        if (line.length === 0) {
            reply = { status: 'success' };
        } else {
            try {
                const parsed = JSON.parse(line);

                if (parsed?.status === 'error') {
                    reply = {
                        status: 'error',
                        message: String(parsed.message ?? 'Unknown error'),
                    };
                } else if (parsed?.status === 'success') {
                    reply = {
                        status: 'success',
                        message: parsed.message,
                    };
                } else {
                    reply = { status: 'raw', data: line };
                }
            } catch {
                reply = { status: 'raw', data: line };
            }
        }

        request.resolve(reply);

        if (request.kind === 'eval') {
            this.options.onResponse?.(reply);
        }
    }
}
