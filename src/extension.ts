import * as vscode from 'vscode';
import { ProblemInfoViewProvider } from './window';
import { registerCommands } from './commands';
import { parseSourceFile } from './utils/sourceUtils';
import { accounts } from './account/session';
import { isPracticeUri } from './practice/controller';
import { languageForSource } from './practice/languages';
import { registerLocalTesting } from './testing/local';
import { backends } from './backend';
import { submissions } from './account/controller';
export { accounts } from './account/session';
export { submissions } from './account/controller';
export * from './backend';

export function activate(context: vscode.ExtensionContext) {
    accounts.initialize(context);
    registerLocalTesting(context);
    const provider = new ProblemInfoViewProvider(context.extensionUri,
        () => accounts.current?.state === 'ready' ? accounts.current.server : undefined,
        () => accounts.current?.config);
    registerCommands(context);
    context.subscriptions.push(provider, vscode.window.registerWebviewViewProvider(ProblemInfoViewProvider.viewType, provider));

    const flags = new Map<string, string | boolean>();
    const setFlag = (key: string, value: string | boolean) => {
        if (flags.get(key) === value) { return; }
        flags.set(key, value); void vscode.commands.executeCommand('setContext', key, value);
    };
    let accountStamp = '';
    const updateEditor = (editor = vscode.window.activeTextEditor, selectAccount = false) => {
        setFlag('ojassist.accountReady', accounts.current?.state === 'ready');
        if (!editor) {
            setFlag('ojassist.activeSource', 'none');
            setFlag('ojassist.canRun', false);
            setFlag('ojassist.canSubmit', false);
            return;
        }
        const uri = editor.document.uri;
        let kind = 'none', ready = false;
        if (isPracticeUri(uri)) {
            kind = 'practice'; ready = true;
            if (flags.get('ojassist.activeSource') === 'account') { provider.invalidate(); }
        } else if (!uri.path.toLowerCase().endsWith('.in')) {
            const session = accounts.forUri(uri);
            const info = session?.config && parseSourceFile(uri, session.config, '');
            if (info) {
                kind = 'account'; ready = session?.state === 'ready';
                if (selectAccount && session !== accounts.current) { accounts.select(session!.root); }
                if (session === accounts.current) { provider.renderView(info); }
            }
        }
        setFlag('ojassist.activeSource', kind);
        setFlag('ojassist.canRun', ready && !!languageForSource(uri.fsPath) && (vscode.workspace as any).isTrusted !== false);
        setFlag('ojassist.canSubmit', ready && (kind === 'practice' || (vscode.workspace as any).isTrusted !== false));
    };
    context.subscriptions.push(accounts.onDidChange(session => {
        if (session !== accounts.current) { return; }
        const stamp = [session?.root.toString(), session?.generation, session?.state].join('|');
        if (stamp !== accountStamp) { accountStamp = stamp; provider.invalidate(); }
        // Explicitly switching the selected account must not jump back to the
        // old editor's account. Only an editor-change event selects its owner.
        updateEditor();
    }), vscode.window.onDidChangeActiveTextEditor(editor => updateEditor(editor, true)));
    updateEditor(vscode.window.activeTextEditor, true);

    context.subscriptions.push(vscode.commands.registerCommand('ojassist.reload', async (target?: vscode.Uri | string) => {
        const root = typeof target === 'string' ? vscode.Uri.parse(target) : target || accounts.current?.root || accounts.folder()?.uri;
        if (!root) { vscode.window.showInformationMessage('请先打开刷题文件夹'); return; }
        accounts.select(root);
        const session = await accounts.load(root);
        if (session.state !== 'ready') { vscode.window.showWarningMessage(session.message || '账号未就绪'); }
        return session.state;
    }));
    void accounts.discover().catch(error => console.error('OJ Assistant: discover practice folders failed', error));
    const configs = vscode.workspace.createFileSystemWatcher('**/.ojassistconfig.json', false, true, false);
    context.subscriptions.push(configs,
        configs.onDidCreate(uri => {
            if (!vscode.workspace.getWorkspaceFolder(uri)) { return; }
            const root = vscode.Uri.joinPath(uri, '..');
            if (accounts.get(root).state === 'unconfigured') { void accounts.load(root); }
        }),
        configs.onDidDelete(uri => {
            const root = vscode.Uri.joinPath(uri, '..');
            accounts.remove(root);
            const editor = vscode.window.activeTextEditor;
            const session = editor && accounts.forUri(editor.document.uri);
            if (session) { accounts.select(session.root); }
        }));
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(event => {
        accounts.removeOutsideWorkspace();
        if (event.added.length) { void accounts.discover().catch(error => console.error('OJ Assistant: discover practice folders failed', error)); }
    }));
    if (context.extensionMode === vscode.ExtensionMode.Test) { return { accounts, submissions, backends }; }
}
export function deactivate() { }
