import * as vscode from 'vscode';
import { describeAddress, resolveAddress, ResolvedAddress } from './address';
import { LilaClient, LilaReply } from './client';
import { registerDocsProvider } from './docs';
import { LilaServer, ServerState } from './server';
import { readAddressSelection } from './settings';

/** Coordinate editor commands, one client, and an optional owned server. */
export class LilaSession implements vscode.Disposable {
    private client: LilaClient | null = null;
    private server: LilaServer | null = null;
    private selectedAddress: string;
    private managedAddress: string | null = null;
    private readonly outputChannel: vscode.OutputChannel;
    private readonly statusBarItem: vscode.StatusBarItem;
    private readonly evalDecoration: vscode.TextEditorDecorationType;
    private serverTerminal: vscode.Terminal | null = null;
    private serverEmitter: vscode.EventEmitter<string> | null = null;
    private readonly decorationTimers = new Set<NodeJS.Timeout>();

    constructor(private readonly context: vscode.ExtensionContext) {
        const config = vscode.workspace.getConfiguration('lila');
        const selected = readAddressSelection(config);
        this.selectedAddress = selected.selection;

        this.outputChannel = vscode.window.createOutputChannel('Lila');
        this.statusBarItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Right,
            100,
        );
        this.statusBarItem.command = 'lila.showStatus';

        this.evalDecoration = vscode.window.createTextEditorDecorationType({
            backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
            isWholeLine: false,
        });

        if (selected.migrated) {
            this.outputChannel.appendLine(
                'Lila: legacy host/port setting selects TCP. Set lila.address to migrate.',
            );
        }

        this.context.subscriptions.push(
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (!event.affectsConfiguration('lila.address')
                    && !event.affectsConfiguration('lila.host')
                    && !event.affectsConfiguration('lila.port')) {
                    return;
                }

                const next = readAddressSelection(vscode.workspace.getConfiguration('lila'));
                this.selectedAddress = next.selection;
                this.client?.disconnect();
                this.client = null;
                this.updateStatusBar();
            }),
        );

        this.updateStatusBar();
        this.statusBarItem.show();
    }

    private get config(): vscode.WorkspaceConfiguration {
        return vscode.workspace.getConfiguration('lila');
    }

    /** Display a reply from one evaluation, excluding control replies. */
    private handleResponse(reply: LilaReply): void {
        if (reply.status === 'error') {
            this.outputChannel.appendLine('✗ ERROR: ' + reply.message);
            void vscode.window.showErrorMessage('Lila: ' + reply.message);
            return;
        }

        if (reply.status === 'raw') {
            this.outputChannel.appendLine('Result: ' + reply.data);
            return;
        }

        this.outputChannel.appendLine('✓ ' + (reply.message ?? 'Success'));
    }

    /** Keep the selected endpoint and live state visible without a connection. */
    private updateStatusBar(): void {
        const clientState = this.client?.getState() ?? 'disconnected';
        const serverState = this.server?.getState() ?? ServerState.Stopped;
        const icon = clientState === 'connected'
            ? '$(check)'
            : serverState === ServerState.Running
                ? '$(circle-large)'
                : '$(circle-slash)';

        this.statusBarItem.text = icon + ' Lila';
        this.statusBarItem.tooltip = 'Lila: ' + clientState
            + '\nAddress: ' + this.selectedAddress
            + '\nServer: ' + serverState;
    }

    /** Show the optional standalone server output through VS Code's terminal. */
    private showServerTerminal(): void {
        if (!this.serverTerminal) {
            this.serverEmitter = new vscode.EventEmitter<string>();
            const pty: vscode.Pseudoterminal = {
                onDidWrite: this.serverEmitter.event,
                open: () => {},
                close: () => {
                    this.serverTerminal = null;
                },
            };

            this.serverTerminal = vscode.window.createTerminal({
                name: 'Lila Server',
                pty,
            });
        }

        this.serverTerminal.show();
    }

    /** Start only an explicitly selected loopback TCP standalone server. */
    async startServer(): Promise<boolean> {
        if (!this.config.get('server.enabled', false)) {
            void vscode.window.showErrorMessage(
                'Lila: enable lila.server.enabled and select tcp:127.0.0.1:<port> first',
            );
            return false;
        }

        let address: ResolvedAddress;

        try {
            address = resolveAddress(this.selectedAddress);
        } catch (error) {
            void vscode.window.showErrorMessage('Lila: ' + String(error));
            return false;
        }

        if (address.kind !== 'tcp' || address.host !== '127.0.0.1') {
            void vscode.window.showErrorMessage(
                'Lila: standalone lila_server requires tcp:127.0.0.1:<port>',
            );
            return false;
        }

        const extraArgs = this.config.get<string[]>('server.args', []);

        if (extraArgs.some((arg) => arg === '-p' || arg === '--port')) {
            void vscode.window.showErrorMessage(
                'Lila: remove -p from lila.server.args; the selected address supplies the port',
            );
            return false;
        }

        if (this.server && this.server.getState() !== ServerState.Stopped) {
            return false;
        }

        const endpoint = describeAddress(address);
        this.managedAddress = endpoint;
        this.showServerTerminal();

        this.server = new LilaServer({
            serverPath: this.config.get('serverPath', 'lila_server'),
            serverArgs: ['-p', String(address.port), '-l', 'INFO', ...extraArgs],
            cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
            onOutput: (text) => {
                this.serverEmitter?.fire(text.replace(/\r?\n/g, '\r\n'));
            },
            onReady: () => {
                if (this.config.get('autoConnect', true)
                    && this.selectedAddress === endpoint) {
                    void this.connectClient();
                }
            },
            onExit: () => {
                if (this.client?.isConnected()
                    && describeAddress(this.client.getAddress()) === endpoint) {
                    this.client.disconnect();
                }

                this.managedAddress = null;
                this.updateStatusBar();
            },
            onStateChange: () => this.updateStatusBar(),
        });

        const started = await this.server.start();

        if (!started) {
            this.managedAddress = null;
            void vscode.window.showErrorMessage('Lila: standalone server did not become ready');
        }

        this.updateStatusBar();
        return started;
    }

    /** Stop the owned server while preserving a separate Host connection. */
    async stopServer(): Promise<void> {
        if (!this.server) {
            return;
        }

        if (this.client?.isConnected()
            && this.managedAddress
            && describeAddress(this.client.getAddress()) === this.managedAddress) {
            this.client.disconnect();
        }

        await this.server.stop();
        this.managedAddress = null;
        this.updateStatusBar();
    }

    async restartServer(): Promise<boolean> {
        await this.stopServer();
        return this.startServer();
    }

    /** Connect to the selected address without starting a process. */
    async connectClient(): Promise<boolean> {
        let address: ResolvedAddress;

        try {
            address = resolveAddress(this.selectedAddress);
        } catch (error) {
            void vscode.window.showErrorMessage('Lila: ' + String(error));
            return false;
        }

        if (this.client
            && describeAddress(this.client.getAddress()) === describeAddress(address)) {
            if (this.client.isConnected()) {
                return true;
            }

            if (this.client.getState() === 'connecting') {
                return this.client.connect();
            }
        }

        this.client?.disconnect();
        this.client = new LilaClient({
            address,
            onResponse: (reply) => this.handleResponse(reply),
            onStateChange: () => this.updateStatusBar(),
            onError: (error) => {
                this.outputChannel.appendLine('Lila connection error: ' + error.message);
            },
        });

        const connected = await this.client.connect();
        this.updateStatusBar();
        return connected;
    }

    /** Select a new Host endpoint or an explicitly requested TCP endpoint. */
    async connectHost(target?: string, port?: number): Promise<boolean> {
        const selection = port !== undefined
            ? 'tcp:' + target + ':' + port
            : target ?? this.selectedAddress;

        try {
            resolveAddress(selection);
        } catch (error) {
            void vscode.window.showErrorMessage('Lila: ' + String(error));
            return false;
        }

        this.selectedAddress = selection;
        this.client?.disconnect();
        this.client = null;
        this.updateStatusBar();
        return this.connectClient();
    }

    disconnectClient(): void {
        this.client?.disconnect();
        this.updateStatusBar();
    }

    getSelectedAddress(): string {
        return this.selectedAddress;
    }

    /** Connect when allowed, then send one code block. */
    async sendCode(code: string, options: { logInput?: boolean } = {}): Promise<void> {
        if (!this.client?.isConnected()) {
            if (!this.config.get('autoConnect', true)) {
                const choice = await vscode.window.showWarningMessage(
                    'Not connected to Lila. Connect now?',
                    'Connect',
                    'Cancel',
                );

                if (choice !== 'Connect') {
                    return;
                }
            }

            if (!await this.connectClient()) {
                void vscode.window.showErrorMessage('Lila: failed to connect');
                return;
            }
        }

        if (options.logInput !== false) {
            this.outputChannel.appendLine('>>> ' + code);
        }

        this.outputChannel.show(true);

        try {
            await this.client!.send(code);
        } catch (error) {
            void vscode.window.showErrorMessage('Lila: ' + String(error));
        }
    }

    evalLine(): void {
        const editor = vscode.window.activeTextEditor;

        if (!editor) {
            return;
        }

        const line = editor.document.lineAt(editor.selection.active.line);
        this.flashAndSend(editor, [line.range], line.text);
    }

    evalSelection(): void {
        const editor = vscode.window.activeTextEditor;

        if (!editor) {
            return;
        }

        if (editor.selection.isEmpty) {
            void vscode.window.showWarningMessage('No text selected');
            return;
        }

        this.flashAndSend(
            editor,
            [new vscode.Range(editor.selection.start, editor.selection.end)],
            editor.document.getText(editor.selection),
        );
    }

    evalBuffer(): void {
        const editor = vscode.window.activeTextEditor;

        if (!editor) {
            return;
        }

        const document = editor.document;
        const text = document.getText();
        const range = new vscode.Range(document.positionAt(0), document.positionAt(text.length));
        this.flashAndSend(editor, [range], text);
    }

    /** Expand one VS Code smart selection and restore the editor selection. */
    async evalNode(): Promise<void> {
        const editor = vscode.window.activeTextEditor;

        if (!editor) {
            return;
        }

        const original = editor.selection;
        await vscode.commands.executeCommand('editor.action.smartSelect.expand');

        const expanded = editor.selection;
        const code = editor.document.getText(expanded);
        editor.selection = original;

        if (!code.trim()) {
            void vscode.window.showWarningMessage('No code block found');
            return;
        }

        this.flashAndSend(editor, [expanded], code);
    }

    private flashAndSend(editor: vscode.TextEditor, ranges: vscode.Range[], code: string): void {
        editor.setDecorations(this.evalDecoration, ranges);

        const timer = setTimeout(() => {
            this.decorationTimers.delete(timer);
            editor.setDecorations(this.evalDecoration, []);
        }, 500);

        this.decorationTimers.add(timer);
        void this.sendCode(code);
    }

    showOutput(): void {
        this.outputChannel.show();
    }

    hideOutput(): void {
        this.outputChannel.hide();
    }

    clearOutput(): void {
        this.outputChannel.clear();
    }

    showStatus(): void {
        const clientState = this.client?.getState() ?? 'disconnected';
        const serverState = this.server?.getState() ?? ServerState.Stopped;
        const pending = this.client?.getPendingCount() ?? 0;

        void vscode.window.showInformationMessage(
            'Lila: ' + clientState
            + ' | Address: ' + this.selectedAddress
            + ' | Pending: ' + pending
            + ' | Server: ' + serverState,
        );
    }

    dispose(): void {
        this.client?.disconnect();
        this.server?.dispose();

        for (const timer of this.decorationTimers) {
            clearTimeout(timer);
        }

        this.decorationTimers.clear();
        this.serverTerminal?.dispose();
        this.serverEmitter?.dispose();
        this.evalDecoration.dispose();
        this.statusBarItem.dispose();
        this.outputChannel.dispose();
    }
}

/** Register the existing command surface and create its session owner. */
export function activate(context: vscode.ExtensionContext): LilaSession {
    const session = new LilaSession(context);
    void registerDocsProvider(context);

    const promptForAddress = async (): Promise<void> => {
        const input = await vscode.window.showInputBox({
            prompt: 'Lila address: auto, unix:, pipe:, or tcp:',
            value: session.getSelectedAddress(),
            validateInput(value) {
                try {
                    resolveAddress(value);
                    return null;
                } catch (error) {
                    return String(error);
                }
            },
        });

        if (input === undefined) {
            return;
        }

        const connected = await session.connectHost(input);

        if (!connected) {
            void vscode.window.showErrorMessage('Lila: failed to connect to ' + input);
        }
    };

    const commands = [
        vscode.commands.registerCommand('lila.startServer', () => session.startServer()),
        vscode.commands.registerCommand('lila.stopServer', () => session.stopServer()),
        vscode.commands.registerCommand('lila.restartServer', () => session.restartServer()),
        vscode.commands.registerCommand('lila.connect', promptForAddress),
        vscode.commands.registerCommand('lila.connectHost', promptForAddress),
        vscode.commands.registerCommand('lila.disconnect', () => session.disconnectClient()),
        vscode.commands.registerCommand('lila.evalLine', () => session.evalLine()),
        vscode.commands.registerCommand('lila.evalSelection', () => session.evalSelection()),
        vscode.commands.registerCommand('lila.evalBuffer', () => session.evalBuffer()),
        vscode.commands.registerCommand('lila.evalNode', () => session.evalNode()),
        vscode.commands.registerCommand('lila.showOutput', () => session.showOutput()),
        vscode.commands.registerCommand('lila.hideOutput', () => session.hideOutput()),
        vscode.commands.registerCommand('lila.clearOutput', () => session.clearOutput()),
        vscode.commands.registerCommand('lila.showStatus', () => session.showStatus()),
    ];

    context.subscriptions.push(...commands, session);
    return session;
}

/** VS Code disposes the session through its extension subscriptions. */
export function deactivate(): void {}
