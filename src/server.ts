import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';

export enum ServerState {
    Stopped = 'stopped',
    Starting = 'starting',
    Running = 'running',
    Stopping = 'stopping',
}

/** Inputs and lifecycle callbacks for the optional TCP-only binary. */
export interface LilaServerOptions {
    serverPath: string;
    serverArgs?: string[];
    cwd?: string;
    readyTimeoutMs?: number;
    onOutput?(text: string): void;
    onReady?(): void;
    onExit?(code: number | null): void;
    onStateChange?(state: ServerState): void;
}

const READY_MARKER = 'LILA_SERVER_READY';
const READY_TIMEOUT_MS = 120000;
const STOP_TIMEOUT_MS = 3000;

/** Owns only the standalone lila_server process that this extension started. */
export class LilaServer {
    private proc: ChildProcessWithoutNullStreams | null = null;
    private state = ServerState.Stopped;
    private generation = 0;
    private readyBuffer = '';
    private readyTimer: NodeJS.Timeout | null = null;
    private finishStart: ((success: boolean) => void) | null = null;

    constructor(private readonly options: LilaServerOptions) {}

    /** Spawn the server and wait until it reports that TCP is listening. */
    start(): Promise<boolean> {
        if (this.proc) {
            return Promise.resolve(false);
        }

        const generation = ++this.generation;
        this.readyBuffer = '';
        this.setState(ServerState.Starting);

        return new Promise<boolean>((resolve) => {
            this.finishStart = resolve;

            let proc: ChildProcessWithoutNullStreams;

            try {
                proc = spawn(
                    this.options.serverPath,
                    this.options.serverArgs ?? [],
                    {
                        cwd: this.options.cwd,
                        env: process.env,
                        stdio: 'pipe',
                        windowsHide: true,
                    },
                );
            } catch {
                this.completeStart(false);
                this.setState(ServerState.Stopped);
                return;
            }

            this.proc = proc;

            proc.stdout.on('data', (chunk: Buffer) => {
                if (generation === this.generation) {
                    this.acceptOutput(chunk.toString());
                }
            });

            proc.stderr.on('data', (chunk: Buffer) => {
                if (generation === this.generation) {
                    this.options.onOutput?.(chunk.toString());
                }
            });

            proc.once('error', (error) => {
                if (generation === this.generation) {
                    this.options.onOutput?.(String(error) + '\n');
                    this.proc = null;
                    this.clearReadyTimer();
                    this.completeStart(false);
                    this.setState(ServerState.Stopped);
                }
            });

            proc.once('exit', (code) => {
                if (generation !== this.generation) {
                    return;
                }

                this.proc = null;
                this.clearReadyTimer();
                this.completeStart(false);
                this.setState(ServerState.Stopped);
                this.options.onExit?.(code);
            });

            this.readyTimer = setTimeout(() => {
                if (generation === this.generation && this.state === ServerState.Starting) {
                    this.options.onOutput?.('Lila server readiness timed out\n');
                    void this.stop();
                }
            }, this.options.readyTimeoutMs ?? READY_TIMEOUT_MS);
        });
    }

    /** Stop the owned process, escalating after the grace period. */
    async stop(): Promise<void> {
        const proc = this.proc;

        if (!proc) {
            this.clearReadyTimer();
            this.completeStart(false);
            this.setState(ServerState.Stopped);
            return;
        }

        this.setState(ServerState.Stopping);
        this.clearReadyTimer();
        this.completeStart(false);

        await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => {
                proc.kill('SIGKILL');
            }, STOP_TIMEOUT_MS);

            proc.once('exit', () => {
                clearTimeout(timeout);
                resolve();
            });

            proc.kill('SIGTERM');
        });
    }

    /** Restart only the process owned by this instance. */
    async restart(): Promise<boolean> {
        await this.stop();
        return this.start();
    }

    getState(): ServerState {
        return this.state;
    }

    isRunning(): boolean {
        return this.state === ServerState.Running;
    }

    dispose(): void {
        void this.stop();
    }

    private acceptOutput(text: string): void {
        this.options.onOutput?.(text);

        if (this.state !== ServerState.Starting) {
            return;
        }

        this.readyBuffer += text;
        let newline = this.readyBuffer.indexOf('\n');

        while (newline >= 0) {
            const line = this.readyBuffer.slice(0, newline).replace(/\r$/, '');
            this.readyBuffer = this.readyBuffer.slice(newline + 1);

            if (line === READY_MARKER) {
                this.clearReadyTimer();
                this.setState(ServerState.Running);
                this.completeStart(true);
                this.options.onReady?.();
                return;
            }

            newline = this.readyBuffer.indexOf('\n');
        }

        if (this.readyBuffer.length > 4096) {
            this.readyBuffer = this.readyBuffer.slice(-4096);
        }
    }

    private clearReadyTimer(): void {
        if (this.readyTimer) {
            clearTimeout(this.readyTimer);
            this.readyTimer = null;
        }
    }

    private completeStart(success: boolean): void {
        const finish = this.finishStart;
        this.finishStart = null;
        finish?.(success);
    }

    private setState(state: ServerState): void {
        if (this.state === state) {
            return;
        }

        this.state = state;
        this.options.onStateChange?.(state);
    }
}
