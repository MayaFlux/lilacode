# LilaCode

LilaCode evaluates C++ from VS Code against a running [MayaFlux](https://github.com/MayaFlux/MayaFlux) Lila session. The normal target is the interpreter embedded in your MayaFluxHost process. The standalone `lila_server` is an optional TCP-only session.

## Requirements

- VS Code 1.105 or newer, with a Node.js workspace extension host
- MayaFlux 0.6 or newer
- A running MayaFluxHost session, or an explicitly selected standalone `lila_server`
- A trusted workspace: evaluated C++ executes inside the target process

The extension runs where the workspace runs. In Remote SSH, containers, and WSL, `auto`, Unix socket paths, named pipes, TCP loopback, and a managed server all refer to the **remote extension host**, not the machine displaying VS Code. Browser-only VS Code without a remote Node extension host is unsupported.

## Install

Download `lilacode-<version>.vsix` from the [latest release](https://github.com/MayaFlux/lilacode/releases/latest). Then either choose **Install from VSIX...** in the `...` menu of the Extensions view, or run this where you saved it:

```sh
code --install-extension lilacode-0.2.0.vsix
```

## Connect

Set `lila.address` in VS Code settings. Its default is `auto`:

| Address | Linux/macOS | Windows |
| --- | --- | --- |
| `auto` or `unix:auto` | MayaFluxHost's default Unix domain socket | MayaFluxHost's default AF_UNIX socket |
| `unix:/absolute/path` | Explicit Unix domain socket | Explicit AF_UNIX socket path |
| `pipe:mayaflux-lila` | Unsupported | Named pipe `\.\pipe\mayaflux-lila` |
| `tcp:127.0.0.1:9090` | Explicit TCP | Explicit TCP |
| `tcp:[::1]:9090` | Explicit IPv6 TCP | Explicit IPv6 TCP |

On Windows, `auto` uses the native WinSock adapter to connect to `mayaflux-lila.sock` in the first existing runtime directory, `%TEMP%` followed by `%TMP%`. TCP requires an explicit address.

Run **Lila: Connect** or **Lila: Connect to MayaFluxHost** and enter one of the address forms above to switch endpoints for this VS Code session. **Lila: Disconnect** closes it. `lila.autoConnect` defaults to `true`, so an evaluation command attempts the selected endpoint if disconnected. Set it to `false` to require a confirmation prompt.

A legacy user or workspace override of `lila.host` or `lila.port` is treated as an explicit TCP selection if `lila.address` has not been explicitly set. Their old manifest defaults do not select TCP. Set `lila.address` to make your choice clear.

## Evaluate C++

Open a C++ file and use:

| Command | Shortcut | Action |
| --- | --- | --- |
| Lila: Evaluate Line | Ctrl+Alt+E | Send the current line |
| Lila: Evaluate Selection | Ctrl+Alt+S | Send selected text |
| Lila: Evaluate Buffer | Ctrl+Alt+B | Send the entire document |
| Lila: Evaluate Node | Ctrl+Alt+N | Expand VS Code smart selection once and send it |
| Lila: Open Docs for Symbol | Ctrl+Alt+D | Open the symbol's MayaFlux documentation |
| Lila: Show Output / Hide Output / Clear Output | — | Manage the Lila output channel |
| Lila: Show Status | — | Show endpoint, client state, pending count, and server state |

Evaluations share the interpreter state of the target process. `@session` labels the connection but does not create a separate persistent interpreter. Code may use C++23, matching the current Lila interpreter configuration.

The current Lila listener answers each request with one line. An empty line means evaluation succeeded; a JSON error line contains a failed evaluation. LilaCode matches replies to requests in order, including split or combined network chunks. Output printed by evaluated code stays in the MayaFluxHost or standalone server process; the protocol does not stream it back to VS Code. The output channel shows requests and replies.

The current upstream listener uses 16 KiB reads and treats the read ending in a newline as a block. LilaCode rejects blocks over 16 KiB rather than knowingly sending a block that the listener may split; even smaller writes are subject to the upstream framing limitation. The listener drops blocks over 1 MiB. A code block beginning with `@` is interpreted as a Lila control message, not C++.

## Optional standalone server

The `lila_server` binary listens **only on TCP**, and it cannot access the live state of your MayaFluxHost application. To let LilaCode manage it, choose an explicit loopback TCP address and enable management:

```json
{
  "lila.address": "tcp:127.0.0.1:9090",
  "lila.server.enabled": true,
  "lila.serverPath": "lila_server",
  "lila.server.args": [],
  "lila.autoConnect": true
}
```

Run **Lila: Start Server**, **Lila: Stop Server**, or **Lila: Restart Server**. LilaCode passes the selected port with `-p` and waits for `LILA_SERVER_READY` before reporting the process as ready or connecting to it. Its output appears in the **Lila Server** terminal. Server commands control only the process started by this extension; they do not stop MayaFluxHost or replace a local Host address with TCP.

The executable must be in the extension host's `PATH`, or `lila.serverPath` must name its absolute path.

## Development

```sh
npm ci
npm test
npm run package
```

On Windows, run `npm run build:windows-native` before tests or packaging. It builds Node-API binaries for x64 and arm64; pass `-- x64` or `-- arm64` to build only one. The CI validation matrix is configured to build and test the native adapter on Windows x64 and arm64, then include both binaries in the release VSIX. `npm test` compiles TypeScript and runs address, protocol, process, settings, and command tests. Real MayaFluxHost integration and the Windows named-pipe default still need upstream support and platform runs.

## License

GNU General Public License v3.0 only (`GPL-3.0-only`). See [LICENSE](LICENSE) for full terms.
