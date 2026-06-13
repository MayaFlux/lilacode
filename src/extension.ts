import * as vscode from "vscode";
import { LilaClient } from "./client";
import { LilaServer } from "./server";
import { registerDocsProvider } from "./docs";

export class LilaSession {
    private client: LilaClient;
    private server: LilaServer;
    private outputChannel: vscode.OutputChannel;
    private statusBarItem: vscode.StatusBarItem;
    private evalDecoration: vscode.TextEditorDecorationType;

    constructor(private context: vscode.ExtensionContext) {
        const config = vscode.workspace.getConfiguration("lila");

        this.outputChannel = vscode.window.createOutputChannel("Lila");
        this.statusBarItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Right,
            100,
        );
        this.statusBarItem.text = "$(circle-slash) Lila";

        this.evalDecoration = vscode.window.createTextEditorDecorationType({
            backgroundColor: new vscode.ThemeColor("editor.findMatchHighlightBackground"),
            isWholeLine: false,
        });

        this.server = new LilaServer({
            serverPath: config.get("serverPath", "lila_server"),
            serverArgs: ["-l", "INFO"],
            onReady: () => {
                if (config.get("autoConnect", true)) {
                    this.connectClient();
                }
                this.updateStatusBar();
            },
            onExit: (code) => {
                if (code !== 0) this.client.disconnect();
                this.updateStatusBar();
            },
            onStateChange: () => this.updateStatusBar(),
        });

        this.client = new LilaClient({
            host: config.get("host", "127.0.0.1"),
            port: config.get("port", 9090),
            onResponse: (response: any) => {
                this.handleResponse(response);
            },
            onStateChange: (state: string) => {
                this.updateStatusBar();
            },
        });

        this.updateStatusBar();
        this.statusBarItem.show();
    }

    private handleResponse(response: any) {
        if (response.status === "success") {
            this.outputChannel.appendLine(`✓ ${response.message || "Success"}`);
        } else if (response.status === "error") {
            this.outputChannel.appendLine(
                `✗ ERROR: ${response.message || "Unknown error"}`,
            );
            vscode.window.showErrorMessage(`Lila: ${response.message}`);
        } else if (response.result) {
            this.outputChannel.appendLine(
                `Result: ${JSON.stringify(response.result, null, 2)}`,
            );
        } else {
            this.outputChannel.appendLine(
                `Response: ${JSON.stringify(response, null, 2)}`,
            );
        }
    }

    private updateStatusBar() {
        const clientState = this.client.getState();
        const serverState = this.server.getState();

        let icon = "$(circle-slash)";
        let tooltip = "Lila: Disconnected";

        if (clientState === "connected") {
            icon = "$(check)";
            tooltip = "Lila: Connected";
        } else if (serverState === "running") {
            icon = "$(circle-large)";
            tooltip = "Lila: Server Running";
        }

        this.statusBarItem.text = `${icon} Lila`;
        this.statusBarItem.tooltip = tooltip;
    }

    async startServer(): Promise<boolean> {
        const success = await this.server.start();
        if (
            success &&
            vscode.workspace.getConfiguration("lila").get("autoConnect", true)
        ) {
            setTimeout(() => this.connectClient(), 500);
        }
        this.updateStatusBar();
        return success;
    }

    async stopServer(): Promise<void> {
        await this.client.disconnect();
        await this.server.stop();
        this.updateStatusBar();
    }

    async restartServer(): Promise<boolean> {
        await this.client.disconnect();
        await this.server.stop();
        return this.startServer();
    }

    async connectClient(): Promise<boolean> {
        const success = await this.client.connect();
        this.updateStatusBar();
        return success;
    }

    async connectHost(host?: string, port?: number): Promise<boolean> {
        if (this.client.isConnected()) {
            this.client.disconnect();
        }
        const success = await this.client.connectTo(
            host ?? vscode.workspace.getConfiguration("lila").get("host", "127.0.0.1"),
            port ?? vscode.workspace.getConfiguration("lila").get("port", 9090),
        );
        this.updateStatusBar();
        return success;
    }

    disconnectClient(): void {
        this.client.disconnect();
        this.updateStatusBar();
    }

    async sendCode(
        code: string,
        options: { logInput?: boolean } = {},
    ): Promise<void> {
        if (!this.client.isConnected()) {
            const shouldConnect = await vscode.window.showWarningMessage(
                "Not connected to Lila server. Connect now?",
                "Connect",
                "Cancel",
            );

            if (shouldConnect === "Connect") {
                const connected = await this.connectClient();
                if (!connected) {
                    vscode.window.showErrorMessage("Failed to connect to Lila server");
                    return;
                }
            } else {
                return;
            }
        }

        if (options.logInput !== false) {
            this.outputChannel.appendLine(`>>> ${code}`);
        }

        this.outputChannel.show(true);
        this.client.send(code);
    }

    evalLine(): void {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;

        const line = editor.document.lineAt(editor.selection.active.line);
        const range = line.range;
        this.flashAndSend(editor, [range], line.text);
    }

    evalSelection(): void {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;

        const selection = editor.selection;
        if (selection.isEmpty) {
            vscode.window.showWarningMessage("No text selected");
            return;
        }

        const range = new vscode.Range(selection.start, selection.end);
        const text = editor.document.getText(selection);
        this.flashAndSend(editor, [range], text);
    }

    evalBuffer(): void {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;

        const doc = editor.document;
        const range = new vscode.Range(
            doc.positionAt(0),
            doc.positionAt(doc.getText().length),
        );
        this.flashAndSend(editor, [range], doc.getText());
    }

    evalNode(): void {
        // No equivalent to Neovim's treesitter nodes. 
        // Placeholder impl
        this.evalSmartSelection();
    }

    private evalSmartSelection(): void {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }

        vscode.commands
            .executeCommand("editor.action.smartSelect.expand")
            .then(() => {
                const selection = editor.selection;
                const text = editor.document.getText(selection);

                if (text.trim().length > 0) {
                    this.sendCode(text);
                } else {
                    vscode.window.showWarningMessage("No code block found");
                }

                editor.selection = new vscode.Selection(
                    selection.start,
                    selection.start,
                );
            });
    }

    private flashAndSend(
        editor: vscode.TextEditor,
        ranges: vscode.Range[],
        code: string,
    ): void {
        editor.setDecorations(this.evalDecoration, ranges);
        setTimeout(() => editor.setDecorations(this.evalDecoration, []), 500);
        this.sendCode(code);
    }

    showOutput(): void {
        this.outputChannel.show();
    }

    hideOutput(): void {
        // No equivalent to nvim buffer visibility control
        // Users can manually hide them
    }

    clearOutput(): void {
        this.outputChannel.clear();
    }

    showStatus(): void {
        const clientState = this.client.getState();
        const serverState = this.server.getState();

        vscode.window.showInformationMessage(
            `Lila Status:\n` +
            `Server: ${serverState}\n` +
            `Client: ${clientState}\n` +
            `Connected: ${this.client.isConnected()}`,
        );
    }

    dispose(): void {
        this.client.disconnect();
        this.server.stop();
        this.evalDecoration.dispose();
        this.statusBarItem.dispose();
        this.outputChannel.dispose();
    }
}

export function activate(context: vscode.ExtensionContext): LilaSession {
    const session = new LilaSession(context);
    registerDocsProvider(context);

    const commands = [
        vscode.commands.registerCommand("lila.startServer", () =>
            session.startServer(),
        ),
        vscode.commands.registerCommand("lila.stopServer", () =>
            session.stopServer(),
        ),
        vscode.commands.registerCommand("lila.restartServer", () =>
            session.restartServer(),
        ),
        vscode.commands.registerCommand("lila.connect", () =>
            session.connectClient(),
        ),
        vscode.commands.registerCommand("lila.connectHost", async () => {
            const input = await vscode.window.showInputBox({
                prompt: "Connect to MayaFluxHost",
                value: "127.0.0.1:9090",
            });
            if (!input) return;
            const match = input.match(/^([^:]+):(\d+)$/);
            if (!match) {
                vscode.window.showErrorMessage("Lila: invalid format, expected host:port");
                return;
            }
            const success = await session.connectHost(match[1], parseInt(match[2]));
            if (success) {
                vscode.window.showInformationMessage(`Lila: Connected to ${match[1]}:${match[2]}`);
            } else {
                vscode.window.showErrorMessage(`Lila: Failed to connect to ${match[1]}:${match[2]}`);
            }
        }),
        vscode.commands.registerCommand("lila.disconnect", () =>
            session.disconnectClient(),
        ),
        vscode.commands.registerCommand("lila.evalLine", () => session.evalLine()),
        vscode.commands.registerCommand("lila.evalSelection", () =>
            session.evalSelection(),
        ),
        vscode.commands.registerCommand("lila.evalBuffer", () =>
            session.evalBuffer(),
        ),
        vscode.commands.registerCommand("lila.evalNode", () => session.evalNode()),
        vscode.commands.registerCommand("lila.showOutput", () =>
            session.showOutput(),
        ),
        vscode.commands.registerCommand("lila.hideOutput", () =>
            session.hideOutput(),
        ),
        vscode.commands.registerCommand("lila.clearOutput", () =>
            session.clearOutput(),
        ),
        vscode.commands.registerCommand("lila.showStatus", () =>
            session.showStatus(),
        ),
    ];

    commands.forEach((cmd) => context.subscriptions.push(cmd));
    context.subscriptions.push(session);

    return session;
}

export function deactivate(): void {
    // Cleanup is handled by session disposal
    // Unlike nvim
}
