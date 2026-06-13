import * as pty from "node-pty";
import * as vscode from "vscode";

export enum ServerState {
    Stopped = "stopped",
    Starting = "starting",
    Running = "running",
    Stopping = "stopping",
}

interface LilaServerOptions {
    serverPath: string;
    serverArgs?: string[];
    onReady?: () => void;
    onExit?: (code: number) => void;
    onStateChange?: (state: ServerState) => void;
}

const STOP_TIMEOUT = 3000;
const RESTART_DELAY = 500;

export class LilaServer {
    private proc: pty.IPty | null = null;
    private state: ServerState = ServerState.Stopped;
    private ptyEmitter: vscode.EventEmitter<string> | null = null;
    private terminal: vscode.Terminal | null = null;
    private termVisible: boolean = false;

    constructor(private options: LilaServerOptions) { }

    async start(callback?: (success: boolean, err?: string) => void): Promise<boolean> {
        if (this.proc) {
            vscode.window.showWarningMessage("Lila: Server is already running");
            callback?.(false, "Server already running");
            return false;
        }

        this.setState(ServerState.Starting);
        this._ensureTerminal();

        try {
            this.proc = pty.spawn(
                this.options.serverPath,
                this.options.serverArgs ?? [],
                {
                    name: "xterm-256color",
                    cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
                    env: process.env as { [key: string]: string },
                },
            );
        } catch (err) {
            this.setState(ServerState.Stopped);
            const msg = `Failed to spawn lila_server: ${err}`;
            vscode.window.showErrorMessage(`Lila: ${msg}`);
            callback?.(false, msg);
            return false;
        }

        this.proc.onData((data: string) => {
            this.ptyEmitter?.fire(data.replace(/\n/g, "\r\n"));
        });

        this.proc.onExit(({ exitCode }) => {
            this.proc = null;
            if (this.state !== ServerState.Stopping) {
                this.setState(ServerState.Stopped);
            }
            this.options.onExit?.(exitCode);
        });

        this.setState(ServerState.Running);
        this.options.onReady?.();
        callback?.(true);
        return true;
    }

    async stop(callback?: () => void): Promise<void> {
        if (!this.proc) {
            callback?.();
            return;
        }

        this.setState(ServerState.Stopping);

        return new Promise((resolve) => {
            const proc = this.proc!;

            const finish = () => {
                this.proc = null;
                this.setState(ServerState.Stopped);
                callback?.();
                resolve();
            };

            const timer = setTimeout(() => {
                proc.kill("SIGKILL");
                finish();
            }, STOP_TIMEOUT);

            proc.onExit(() => {
                clearTimeout(timer);
                finish();
            });

            proc.kill("SIGTERM");
        });
    }

    async restart(callback?: (success: boolean, err?: string) => void): Promise<boolean> {
        if (!this.proc) {
            return this.start(callback);
        }
        await this.stop();
        await delay(RESTART_DELAY);
        return this.start(callback);
    }

    showTerminal(): void {
        this._ensureTerminal();
        this.terminal?.show();
        this.termVisible = true;
    }

    hideTerminal(): void {
        this.terminal?.hide();
        this.termVisible = false;
    }

    toggleTerminal(): void {
        if (this.termVisible) {
            this.hideTerminal();
        } else {
            this.showTerminal();
        }
    }

    getState(): ServerState {
        return this.state;
    }

    isRunning(): boolean {
        return this.state === ServerState.Running;
    }

    dispose(): void {
        this.stop();
        this.terminal?.dispose();
        this.terminal = null;
        this.ptyEmitter?.dispose();
        this.ptyEmitter = null;
    }

    private _ensureTerminal(): void {
        if (this.terminal) return;

        this.ptyEmitter = new vscode.EventEmitter<string>();

        const pty: vscode.Pseudoterminal = {
            onDidWrite: this.ptyEmitter.event,
            open: () => { },
            close: () => { this.termVisible = false; },
        };

        this.terminal = vscode.window.createTerminal({ name: "Lila Server", pty });
        this.terminal.show();
        this.termVisible = true;
    }

    private setState(state: ServerState): void {
        if (this.state === state) return;
        this.state = state;
        this.options.onStateChange?.(state);
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
