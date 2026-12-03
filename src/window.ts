import * as vscode from 'vscode';
import type { OJ } from './model/OJ';
import type { OJAssistConfig } from './model/Configuration';
import type { Problem, ProblemInfo } from './model/Problem';
import { parseSourceFile } from './utils/sourceUtils';
import { readFileSync } from 'fs';
import * as path from 'path';
import { accounts, isAuthenticationError } from './account/session';
import { accountProblems } from './account/problemCache';
import { safeMessage } from './account/credentials';
import { accountStatementHtml, statementMessage } from './problems/statement';

type Content = Problem['content'];

/** Owns one view and its listeners; editor/session selection is centralized. */
export class ProblemInfoViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    static readonly viewType = 'ojassistant.problemInfoView';
    currentProblem: ProblemInfo | undefined;
    private view: vscode.WebviewView | undefined;
    private listeners: vscode.Disposable[] = [];
    private pendingProblem: ProblemInfo | undefined;
    private requestedServer: OJ | undefined;
    private requestedKey: string | undefined;
    private sourceUri: vscode.Uri | undefined;
    private renderSeq = 0;
    private lastContent: Content | undefined;
    private translatedContent: Content | undefined;
    private isTranslated = false;
    private translatingSeq: number | undefined;
    private katexCss: string | undefined;

    constructor(private readonly extensionUri: vscode.Uri, private readonly oj: () => OJ | undefined, private readonly config: () => OJAssistConfig | undefined) { }

    invalidate(): void {
        this.renderSeq++; this.currentProblem = undefined; this.pendingProblem = undefined;
        this.requestedServer = undefined; this.requestedKey = undefined; this.sourceUri = undefined;
        this.lastContent = undefined; this.translatedContent = undefined; this.translatingSeq = undefined;
        if (this.view) { this.view.title = '题面'; this.view.webview.html = statementMessage('打开账号题目的代码文件后显示题面。'); }
    }
    resolveWebviewView(view: vscode.WebviewView): void {
        this.listeners.forEach(listener => listener.dispose()); this.listeners = [];
        this.view = view; this.katexCss = undefined; this.requestedKey = undefined;
        view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'assets', 'katex')] };
        view.webview.html = statementMessage('打开账号题目的代码文件后显示题面。');
        this.listeners.push(
            view.webview.onDidReceiveMessage(message => { void this.handleMessage(message).catch(error => vscode.window.showWarningMessage('OJ Assistant: ' + safeMessage(error))); }),
            view.onDidChangeVisibility(() => { if (view.visible && this.pendingProblem) { this.renderView(this.pendingProblem); } }),
            view.onDidDispose(() => { if (this.view === view) { this.view = undefined; this.renderSeq++; this.requestedKey = undefined; this.katexCss = undefined; } }),
        );
        if (this.pendingProblem) { this.renderView(this.pendingProblem); }
    }
    private async handleMessage(message: any): Promise<void> {
        if (message?.seq !== this.renderSeq) { return; }
        if (message.command === 'translate') { await this.translateCurrent(); return; }
        if (message.command === 'copy' || message.command === 'edit') {
            if (typeof message.text !== 'string' || message.text.length > 2 * 1024 * 1024) { throw new Error('样例输入格式无效或过大'); }
            if (message.command === 'copy') { await vscode.env.clipboard.writeText(message.text); vscode.window.showInformationMessage('样例输入已复制'); }
            else { await this.editSample(message.text); }
            return;
        }
        if (!this.sourceUri) { return; }
        const commands: { [key: string]: string } = { run: 'ojassist.runCurrent', tests: 'ojassist.accountTests', submit: 'ojassist.submitAccountSource', browser: 'ojassist.openProblemInBrowser' };
        if (commands[message.command]) { await vscode.commands.executeCommand(commands[message.command], this.sourceUri); }
    }
    private async editSample(text: string): Promise<void> {
        if (!this.sourceUri) { throw new Error('请先打开这道题的代码文件'); }
        const source = this.sourceUri;
        const config = this.config();
        const info = config && parseSourceFile(source, config, '');
        if (!info || info.id !== this.currentProblem?.id || info.contestId !== this.currentProblem?.contestId) { throw new Error('当前代码文件与题面不匹配，请重新打开题目'); }
        const inputUri = info.dataInputFile;
        let input: vscode.TextDocument;
        try { input = await vscode.workspace.openTextDocument(inputUri); }
        catch { await vscode.workspace.fs.writeFile(inputUri, new Uint8Array()); input = await vscode.workspace.openTextDocument(inputUri); }
        const edit = new vscode.WorkspaceEdit();
        edit.replace(inputUri, new vscode.Range(input.positionAt(0), input.positionAt(input.getText().length)), text.replace(/[\u00a0\u202f]/g, ' '));
        if (!await vscode.workspace.applyEdit(edit) || !await input.save()) { throw new Error('写入样例失败'); }
        await vscode.window.showTextDocument(input, { preview: false });
        vscode.window.showInformationMessage('样例已写入 ' + path.basename(inputUri.fsPath));
    }
    private getKatexCss(): string {
        if (this.katexCss === undefined && this.view) {
            try {
                const css = readFileSync(path.join(this.extensionUri.fsPath, 'assets', 'katex', 'katex.min.css'), 'utf8');
                const base = this.view.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'assets', 'katex')).toString();
                this.katexCss = css.replace(/url\(fonts\//g, 'url(' + base + '/fonts/');
            } catch (error) { console.warn('OJ Assistant: KaTeX stylesheet unavailable', error); this.katexCss = ''; }
        }
        return this.katexCss || '';
    }
    private paint(info: ProblemInfo, content: Content): void {
        if (!this.view) { return; }
        this.view.webview.html = accountStatementHtml(this.view.webview, this.getKatexCss(), info, content, this.config()?.backend || '', this.renderSeq, this.isTranslated);
        this.view.title = `题面 · ${info.id}${content.viewMeta ? ' · ' + String(content.viewMeta) : ''}`;
    }
    private async translateCurrent(): Promise<void> {
        const info = this.currentProblem, content = this.lastContent, server = this.oj();
        if (!this.view || !info || !content || !server || this.translatingSeq === this.renderSeq) { return; }
        if (this.isTranslated) { this.isTranslated = false; this.paint(info, content); return; }
        if (this.translatedContent) { this.isTranslated = true; this.paint(info, this.translatedContent); return; }
        const seq = this.renderSeq;
        this.translatingSeq = seq;
        void this.view.webview.postMessage({ type: 'translationState', seq, busy: true });
        try {
            const { translateHtmlToChinese } = await import(/* webpackChunkName: "translation" */ './utils/translate');
            const options = this.config()?.translation || {};
            const [desc, input, output, note] = await Promise.all(['desc', 'input', 'output', 'note'].map(field => translateHtmlToChinese(String(content[field] || ''), options)));
            if (seq !== this.renderSeq || server !== this.oj() || !this.view) { return; }
            this.translatedContent = { ...content, desc, input, output, note };
            this.isTranslated = true; this.paint(info, this.translatedContent);
        } catch (error) {
            if (seq !== this.renderSeq || server !== this.oj() || !this.view) { return; }
            this.isTranslated = false; this.paint(info, content);
            vscode.window.showWarningMessage('OJ Assistant: 翻译失败：' + safeMessage(error));
        } finally { if (this.translatingSeq === seq) { this.translatingSeq = undefined; } }
    }
    renderView(info: ProblemInfo): void {
        const samePending = this.pendingProblem?.id === info.id && this.pendingProblem?.contestId === info.contestId;
        this.pendingProblem = info;
        if ('uri' in info) { this.sourceUri = (info as ProblemInfo & { uri: vscode.Uri }).uri; }
        const server = this.oj();
        if (!this.view?.visible || !server) {
            if (!samePending) { this.renderSeq++; this.requestedServer = undefined; this.requestedKey = undefined; }
            return;
        }
        const key = JSON.stringify([info.contestId, info.id]);
        if (this.requestedServer === server && this.requestedKey === key) { return; }
        const seq = ++this.renderSeq;
        this.requestedServer = server; this.requestedKey = key;
        this.currentProblem = undefined; this.lastContent = undefined; this.translatedContent = undefined;
        this.isTranslated = false; this.translatingSeq = undefined;
        this.view.webview.html = statementMessage('正在加载题面…');
        void accountProblems.get(server, info).then(problem => {
            if (seq !== this.renderSeq || server !== this.oj() || !this.view) { return; }
            this.currentProblem = info; this.lastContent = problem.content; this.paint(info, problem.content);
        }).catch(error => {
            if (seq !== this.renderSeq || server !== this.oj() || !this.view) { return; }
            this.requestedServer = undefined; this.requestedKey = undefined;
            if (isAuthenticationError(error) && accounts.current?.server === server) { accounts.change(accounts.current, 'expired', '登录已过期，请重新登录后打开题目'); return; }
            this.view.webview.html = statementMessage('加载题面失败：' + safeMessage(error));
        });
    }
    dispose(): void {
        this.renderSeq++; this.listeners.forEach(listener => listener.dispose()); this.listeners = [];
        this.view = undefined; this.pendingProblem = undefined; this.lastContent = undefined; this.translatedContent = undefined;
    }
}
