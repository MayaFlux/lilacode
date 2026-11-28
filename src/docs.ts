import * as vscode from "vscode";

const TAG_FILE_URL = "https://mayaflux.github.io/MayaFlux/MayaFlux.tag";
const DOCS_BASE_URL = "https://mayaflux.github.io/MayaFlux/";

type SymbolMap = Map<string, string>;

// ---- Tag file fetching & parsing -----------------------------------------

async function fetchTagFile(): Promise<string | null> {
    try {
        const res = await fetch(TAG_FILE_URL);
        if (!res.ok) return null;
        return await res.text();
    } catch {
        return null;
    }
}

function parseTagFile(xml: string): SymbolMap {
    const map: SymbolMap = new Map();

    const compoundRe =
        /<compound[^>]*>([\s\S]*?)<\/compound>/g;
    const nameRe = /<name>(.*?)<\/name>/;
    const filenameRe = /<filename>(.*?)<\/filename>/;
    const memberRe =
        /<member[^>]*kind="([^"]*)"[^>]*>([\s\S]*?)<\/member>/g;
    const anchorFileRe = /<anchorfile>(.*?)<\/anchorfile>/;
    const anchorRe = /<anchor>(.*?)<\/anchor>/;
    const memberNameRe = /<name>(.*?)<\/name>/;

    let compound: RegExpExecArray | null;
    while ((compound = compoundRe.exec(xml)) !== null) {
        const body = compound[1];
        const nameMatch = nameRe.exec(body);
        const fileMatch = filenameRe.exec(body);
        if (!nameMatch || !fileMatch) continue;

        const compoundName = nameMatch[1].trim();
        const compoundFile = fileMatch[1].trim();

        map.set(compoundName, compoundFile);

        let member: RegExpExecArray | null;
        while ((member = memberRe.exec(body)) !== null) {
            const mbody = member[2];
            const mNameMatch = memberNameRe.exec(mbody);
            const mFileMatch = anchorFileRe.exec(mbody);
            const mAnchor = anchorRe.exec(mbody);
            if (!mNameMatch || !mFileMatch) continue;

            const memberName = mNameMatch[1].trim();
            const memberFile = mFileMatch[1].trim();
            const anchor = mAnchor ? "#" + mAnchor[1].trim() : "";

            map.set(`${compoundName}::${memberName}`, memberFile + anchor);
            map.set(memberName, memberFile + anchor);
        }
    }

    return map;
}

// ---- Hover provider -------------------------------------------------------

class MayaFluxHoverProvider implements vscode.HoverProvider {
    constructor(private symbols: SymbolMap) { }

    provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
    ): vscode.Hover | undefined {
        const wordRange = document.getWordRangeAtPosition(position, /[\w:]+/);
        if (!wordRange) return undefined;

        const word = document.getText(wordRange);

        const rel = this.symbols.get(word);
        if (!rel) return undefined;

        const url = DOCS_BASE_URL + rel;
        const md = new vscode.MarkdownString(
            `**MayaFlux** — [${word}](${url})`,
        );
        md.isTrusted = true;
        return new vscode.Hover(md, wordRange);
    }
}

// ---- Public API -----------------------------------------------------------

export async function registerDocsProvider(
    context: vscode.ExtensionContext,
): Promise<void> {
    const symbols: SymbolMap = new Map();

    context.subscriptions.push(
        vscode.commands.registerCommand("lila.openDocs", () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            const range = editor.document.getWordRangeAtPosition(
                editor.selection.active, /[\w:]+/,
            );
            if (!range) return;
            const word = editor.document.getText(range);
            const rel = symbols.get(word);
            if (rel) {
                vscode.env.openExternal(vscode.Uri.parse(DOCS_BASE_URL + rel));
            } else {
                vscode.window.showWarningMessage(`Lila: no docs found for '${word}'`);
            }
        }),
    );

    const xml = await fetchTagFile();

    if (!xml) {
        return;
    }

    for (const [name, url] of parseTagFile(xml)) {
        symbols.set(name, url);
    }

    const provider = new MayaFluxHoverProvider(symbols);
    context.subscriptions.push(
        vscode.languages.registerHoverProvider({ language: "cpp" }, provider),
    );
}
