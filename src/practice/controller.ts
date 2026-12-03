import * as vscode from 'vscode';
import { promises as fs } from 'fs';
import * as path from 'path';
import { identify, normalizeUrl, parseManual, PracticeProblem, problemKey } from './problem';
import { isPracticeSource, listProblems, loadListedProblem, problemDir, readPractice, removeProblem, saveProblem } from './store';
import { checkTools } from './runner';
import { runOptions } from './settings';
import { languageById, languageForSource, languages, PracticeLanguageId, tools } from './languages';
import { ensureSolution, readProblemLanguage, saveProblemLanguage } from './solutions';
import { PracticeItem as Item, PracticeTree } from './tree';
import { StatementBinding, statementHtml } from './statement';
import { TestEditBarrier } from '../webview/testEditor';
import { runLocalTests } from '../testing/local';
import { sameSamples, validSamples } from '../testing/samples';
import { mapConcurrent } from '../utils/async';

export function practiceForUri(uri: vscode.Uri): PracticeProblem | undefined {
    const root = vscode.workspace.getWorkspaceFolder(uri);
    return root ? readPractice(root.uri.fsPath, uri.fsPath) : undefined;
}
export function isPracticeUri(uri: vscode.Uri): boolean {
    const root = vscode.workspace.getWorkspaceFolder(uri);
    return !!root && isPracticeSource(root.uri.fsPath, uri.fsPath);
}
export async function submitPractice(uri: vscode.Uri): Promise<void> {
    const p = practiceForUri(uri);
    if (!p) { throw new Error('题目缓存不存在，请重新导入链接'); }
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.env.clipboard.writeText(doc.getText());
    normalizeUrl(p.submitUrl);
    await vscode.env.openExternal(vscode.Uri.parse(p.submitUrl));
    vscode.window.showInformationMessage('代码已复制；请在打开的题目提交页粘贴，并选择对应语言。');
}

function defaultLanguage(root?: string) {
    const active = vscode.window.activeTextEditor?.document.uri;
    const scope = root ? vscode.Uri.file(root) : active || vscode.workspace.workspaceFolders?.[0]?.uri;
    return languageById(vscode.workspace.getConfiguration('ojassist.practice', scope).get('language', 'cpp')) || languages[0];
}

export function registerPractice(context: vscode.ExtensionContext): void {
    const tree = new PracticeTree();
    const view = vscode.window.createTreeView('ojassistant.practice', { treeDataProvider: tree });
    let diagnostics: vscode.OutputChannel | undefined;
    const output = () => diagnostics || (diagnostics = vscode.window.createOutputChannel('OJ Assistant · 导入与环境'));
    const updateLanguage = () => { view.description = defaultLanguage().label; };
    let panel: vscode.WebviewPanel | undefined;
    let binding: StatementBinding | undefined;
    const bindings = new Map<number, StatementBinding>();
    let openSeq = 0;
    let showingSource: string | undefined;
    let committing = Promise.resolve();
    let messages = Promise.resolve();
    let importing = false;
    const edits = new TestEditBarrier(message => panel?.webview.postMessage(message) || Promise.resolve(false));
    const settleEdits = async () => { if (panel && binding) { await edits.flush(binding.epoch); } await messages; };
    const rootForImport = async (): Promise<string | undefined> => {
        const folders = vscode.workspace.workspaceFolders || [];
        if (!folders.length) { vscode.window.showWarningMessage('请先打开一个刷题文件夹；链接模式无需初始化账号配置。'); return; }
        if (folders.length === 1) { return folders[0].uri.fsPath; }
        return (await vscode.window.showWorkspaceFolderPick({ placeHolder: '选择保存链接题目的文件夹' }))?.uri.fsPath;
    };
    const guard = (fn: (...args: any[]) => Promise<any>) => async (...args: any[]) => {
        try { return await fn(...args); } catch (err) { vscode.window.showErrorMessage('OJ Assistant: ' + (err.message || err)); }
    };
    const register = (name: string, fn: (...args: any[]) => Promise<any>) => context.subscriptions.push(vscode.commands.registerCommand(name, guard(fn)));
    const selected = (item?: Item): { problem: PracticeProblem; root: string } | undefined => {
        const current = item || view.selection[0];
        return current && 'problem' in current ? current : undefined;
    };
    async function open(item: { problem: PracticeProblem; root: string }, chosenLanguage?: PracticeLanguageId): Promise<void> {
        const epoch = ++openSeq;
        const { root } = item;
        const language = chosenLanguage || await readProblemLanguage(root, item.problem.key) || defaultLanguage(root).id;
        if (epoch !== openSeq) { return; }
        const source = vscode.Uri.file(await ensureSolution(root, item.problem.key, language));
        if (epoch !== openSeq) { return; }
        const doc = await vscode.workspace.openTextDocument(source);
        // Serialize UI commits and discard stale requests before every asynchronous transition.
        committing = committing.catch(() => undefined).then(async () => {
            if (epoch !== openSeq) { return; }
            await saveProblemLanguage(root, item.problem.key, language);
            if (epoch !== openSeq) { return; }
            showingSource = source.fsPath;
            try { await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false }); }
            finally { showingSource = undefined; }
            if (epoch !== openSeq) { return; }
            const p = readPractice(root, source.fsPath);
            if (!p) { throw new Error('题目缓存不存在，请重新导入'); }
            binding = { root, source, key: p.key, language, epoch };
            bindings.set(epoch, binding);
            if (bindings.size > 32) {
                const oldest = bindings.keys().next().value;
                if (oldest !== undefined) { bindings.delete(oldest); }
            }
            if (!panel) {
                panel = vscode.window.createWebviewPanel('ojassist.practiceStatement', p.title, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
                    enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'assets', 'katex')],
                });
                panel.onDidDispose(() => { edits.dispose(); panel = undefined; binding = undefined; bindings.clear(); openSeq++; }, undefined, context.subscriptions);
                panel.webview.onDidReceiveMessage(msg => {
                    if (edits.receive(msg)) { return; }
                    const captured = bindings.get(msg?.epoch);
                    if (!captured) { return; }
                    messages = messages.then(() => handleMessage(msg, captured)).catch(err => { vscode.window.showErrorMessage('OJ Assistant: ' + err.message); });
                }, undefined, context.subscriptions);
            }
            panel.title = p.title + ' · ' + languageById(language)!.label;
            panel.webview.html = statementHtml(p, panel.webview, context.extensionUri, binding);
            panel.reveal(vscode.ViewColumn.Beside, true);
        });
        await committing;
    }
    async function handleMessage(msg: any, captured: StatementBinding): Promise<void> {
        const { source, root } = captured;
        // An old page may finish saving its edits, but must never run/submit/switch the new page.
        if (captured !== binding && msg.command !== 'autosave') { return; }
        if (captured.epoch !== openSeq && msg.command !== 'autosave') { return; }
        const p = readPractice(root, source.fsPath);
        if (!p) { return; }
        if (msg.command === 'submit') { await submitPractice(source); return; }
        if (msg.command === 'browser') { await vscode.env.openExternal(vscode.Uri.parse(normalizeUrl(p.url).toString())); return; }
        if (msg.command === 'check') { await checkEnvironment(source, captured.language); return; }
        if (!['save', 'autosave', 'run', 'add', 'language'].includes(msg.command)) { return; }
        if (!validSamples(msg.samples)) { throw new Error('测试数据格式无效或过大'); }
        if (captured !== binding && Array.from(bindings.values()).some(item => item.root === root && item.key === captured.key && item.epoch > captured.epoch)) { return; }
        const changed = !sameSamples(p.samples, msg.samples);
        p.samples = msg.samples.map((sample: any) => ({ input: sample.input, output: sample.output }));
        if (msg.command === 'add') {
            if (p.samples.length >= 100) { throw new Error('每题最多保存 100 个测试用例'); }
            p.samples.push({ input: '', output: '' });
        }
        if (changed || msg.command === 'add') { await saveProblem(root, p, true); }
        if (msg.command === 'add') { tree.upsert(root, p); }
        if (msg.command === 'autosave' || captured !== binding) { return; }
        if (msg.command === 'language') { await chooseLanguage(root, p, msg.language); }
        else if (msg.command === 'add' && panel) {
            binding = { ...captured, epoch: ++openSeq }; bindings.set(binding.epoch, binding);
            if (bindings.size > 32) {
                const oldest = bindings.keys().next().value;
                if (oldest !== undefined) { bindings.delete(oldest); }
            }
            panel.webview.html = statementHtml(p, panel.webview, context.extensionUri, binding);
        }
        else if (msg.command === 'run') { void guard(() => runLocalTests(source, p.samples, p.title))(); }
        else { vscode.window.showInformationMessage('测试用例已保存'); }
    }
    async function chooseLanguage(root: string, problem?: PracticeProblem, supplied?: unknown): Promise<PracticeLanguageId | undefined> {
        let language = languageById(supplied);
        if (supplied !== undefined && !language) { throw new Error('不支持的刷题语言'); }
        if (!language) {
            const current = (problem && await readProblemLanguage(root, problem.key)) || defaultLanguage(root).id;
            const picked = await vscode.window.showQuickPick(languages.map(l => ({
                label: (l.id === current ? '$(check) ' : '') + l.label, id: l.id,
                description: l.tools.map(t => tools[t].command).join(' + '),
                detail: `main.${l.id} · ${problem ? '切换当前题目，并作为新题默认语言' : '作为当前文件夹中新题的默认语言'}`,
            })), { placeHolder: '选择链接刷题语言（保留各语言已有代码）', ignoreFocusOut: true });
            if (!picked) { return; }
            language = languageById(picked.id)!;
        }
        const settings = vscode.workspace.getConfiguration('ojassist.practice', vscode.Uri.file(root));
        if (settings.get('language') !== language.id) { await settings.update('language', language.id, vscode.ConfigurationTarget.WorkspaceFolder); }
        updateLanguage();
        if (problem) { await open({ root, problem }, language.id); }
        return language.id;
    }
    async function checkEnvironment(source: vscode.Uri, language: PracticeLanguageId) {
        if ((vscode.workspace as any).isTrusted === false) { throw new Error('请先信任此工作区，再检测编译 / 运行工具'); }
        const checks = await checkTools(language, runOptions(source));
        const log = output(); log.clear(); log.show(true);
        log.appendLine(languageById(language)!.label + ' · 编译 / 运行环境');
        for (const check of checks) { log.appendLine(`${check.available ? '✓' : '✗'} ${check.command}\n${check.detail}\n`); }
        if (checks.every(c => c.available)) { vscode.window.showInformationMessage('当前语言的编译 / 运行环境可用'); }
        else { vscode.window.showWarningMessage('部分语言工具不可用，请查看输出面板中的安装或路径提示'); }
        return checks;
    }
    register('ojassist.importLink', async () => {
        if (importing) { vscode.window.showInformationMessage('正在导入，请稍候'); return; }
        const root = await rootForImport(); if (!root) { return; }
        const raw = await vscode.window.showInputBox({ prompt: '粘贴单题或比赛链接（Codeforces / 洛谷 / AtCoder；其他站点尝试通用解析）', ignoreFocusOut: true });
        if (!raw) { return; }
        const target = identify(raw);
        if (importing) { return; }
        importing = true;
        let first: PracticeProblem | undefined;
        try {
            const { collectionTargets, fetchProblem } = await import(/* webpackChunkName: "practice-import" */ './importer');
            await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '导入链接题目', cancellable: true }, async (progress, token) => {
                const targets = await collectionTargets(target);
                const cached = new Map((await listProblems(root)).map(p => [p.key, p]));
                const failed: string[] = [];
                let added = 0, existing = 0;
                for (let i = 0; i < targets.length && !token.isCancellationRequested; i++) {
                    progress.report({ message: `${i + 1}/${targets.length} ${targets[i].id}`, increment: 100 / targets.length });
                    try {
                        const previous = cached.get(problemKey(targets[i].url));
                        if (previous) { existing++; if (!first) { first = previous; } continue; }
                        const p = await fetchProblem(targets[i]);
                        if (target.collection) { p.group = target.platform + ' · ' + (target.contest || target.id); }
                        if (await saveProblem(root, p)) { added++; } else { existing++; }
                        const stored = await loadListedProblem(root, p.key) || p;
                        tree.upsert(root, stored);
                        if (!first) { first = stored; }
                    } catch (err) { failed.push(targets[i].url + ': ' + err.message); }
                }
                if (failed.length) {
                    const log = output(); log.clear(); log.appendLine(failed.join('\n')); log.show(true);
                    const choice = await vscode.window.showWarningMessage(`已新增 ${added} 题，已有 ${existing} 题，失败 ${failed.length} 题。可手动导入补充。`, '手动导入', '打开网页');
                    if (choice === '手动导入') { await vscode.commands.executeCommand('ojassist.importPracticeJson'); }
                    if (choice === '打开网页') { await vscode.env.openExternal(vscode.Uri.parse(target.url)); }
                } else { vscode.window.showInformationMessage(`已新增 ${added} 题，已有 ${existing} 题${token.isCancellationRequested ? '（已取消后续导入）' : ''}`); }
            });
        } finally { importing = false; }
        if (first && !target.collection) { await settleEdits(); await open({ root, problem: first }); }
    });
    register('ojassist.importPracticeJson', async () => {
        const root = await rootForImport(); if (!root) { return; }
        const choice = await vscode.window.showQuickPick(['选择 JSON 文件', '新建手动导入模板'], { placeHolder: '支持 Competitive Companion 格式，可包含单题或题目数组' });
        if (choice === '新建手动导入模板') {
            const template = { name: '题目名称', group: '我的练习', url: 'https://example.com/problem/1000', statement: '在这里粘贴 Markdown 题面', tests: [{ input: '1 2\n', output: '3\n' }] };
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(template, null, 2) }));
            vscode.window.showInformationMessage('填写并保存 JSON，然后再次运行“手动导入”选择该文件。'); return;
        }
        if (!choice) { return; }
        const files = await vscode.window.showOpenDialog({ filters: { json: ['json'] }, canSelectMany: false });
        if (!files?.length) { return; }
        const value = JSON.parse(await fs.readFile(files[0].fsPath, 'utf8'));
        const problems = (Array.isArray(value) ? value : [value]).map(parseManual);
        let added = 0;
        for (const p of problems) {
            if (await saveProblem(root, p)) { added++; }
            tree.upsert(root, await loadListedProblem(root, p.key) || p);
        }
        vscode.window.showInformationMessage(`已新增 ${added} 题，已有 ${problems.length - added} 题`);
        if (problems.length === 1) { await settleEdits(); await open({ problem: problems[0], root }); }
    });
    register('ojassist.openPractice', async item => { const entry = selected(item); if (entry) { await settleEdits(); await open(entry); } });
    register('ojassist.pickPracticeLanguage', async (id?: unknown, item?: Item) => {
        const entry = selected(typeof id === 'object' ? id as Item : item);
        const active = vscode.window.activeTextEditor?.document.uri;
        const problem = entry?.problem || (active && practiceForUri(active));
        const root = entry?.root || (problem && active && vscode.workspace.getWorkspaceFolder(active)?.uri.fsPath) || await rootForImport();
        if (!root) { return; }
        await settleEdits();
        return chooseLanguage(root, problem, typeof id === 'string' ? id : undefined);
    });
    register('ojassist.checkPracticeTools', async (id?: unknown) => {
        const entry = id && typeof id === 'object' ? selected(id as Item) : undefined;
        if (entry) {
            const language = await readProblemLanguage(entry.root, entry.problem.key) || defaultLanguage(entry.root).id;
            return checkEnvironment(vscode.Uri.file(entry.root), language);
        }
        const active = vscode.window.activeTextEditor?.document.uri;
        const root = active && vscode.workspace.getWorkspaceFolder(active);
        const language = languageById(id) || (active && languageForSource(active.fsPath)) || defaultLanguage();
        return checkEnvironment(root ? active! : vscode.workspace.workspaceFolders?.[0]?.uri || context.extensionUri, language.id);
    });
    register('ojassist.refreshPractice', () => tree.refresh());
    register('ojassist.searchPractice', async () => { const filter = await vscode.window.showInputBox({ prompt: '搜索本地链接题目（留空显示全部）' }); if (filter !== undefined) { tree.search(filter); } });
    register('ojassist.runSamples', async (target?: vscode.Uri) => {
        await settleEdits();
        const source = target || vscode.window.activeTextEditor?.document.uri;
        const p = source && practiceForUri(source);
        if (!source || !p) { throw new Error('请先打开链接模式的 main 代码文件'); }
        return runLocalTests(source, p.samples, p.title);
    });
    register('ojassist.removePractice', async item => {
        const entry = selected(item); if (!entry) { return; }
        await settleEdits();
        await removeProblem(entry.root, entry.problem.key);
        const dir = problemDir(entry.root, entry.problem.key);
        if (binding && path.dirname(binding.source.fsPath) === dir) { panel?.dispose(); }
        tree.remove(entry.root, entry.problem.key); vscode.window.showInformationMessage('已从列表移除，代码文件已保留；重新导入原链接可恢复。');
    });
    const pendingFiles = new Map<string, { root: string; key: string }>();
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const watcher = vscode.workspace.createFileSystemWatcher('**/.oj-assistant/practice/*/{problem.json,.removed}');
    const scheduleRefresh = (uri: vscode.Uri) => {
        const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
        const key = path.basename(path.dirname(uri.fsPath));
        if (!root || !/^[a-f0-9]{20}$/.test(key)) { return; }
        pendingFiles.set(root + '|' + key, { root, key });
        if (refreshTimer) { clearTimeout(refreshTimer); }
        refreshTimer = setTimeout(() => {
            refreshTimer = undefined;
            const files = Array.from(pendingFiles.values()); pendingFiles.clear();
            void guard(async () => { await mapConcurrent(files, 8, file => tree.refreshProblem(file.root, file.key)); })();
        }, 150);
    };
    context.subscriptions.push(view, tree, edits, watcher, watcher.onDidCreate(scheduleRefresh), watcher.onDidChange(scheduleRefresh), watcher.onDidDelete(scheduleRefresh),
        { dispose: () => { if (refreshTimer) { clearTimeout(refreshTimer); } pendingFiles.clear(); diagnostics?.dispose(); panel?.dispose(); } },
        view.onDidChangeVisibility(event => { if (event.visible && !tree.initialized) { void guard(() => tree.refresh())(); } }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => { if (tree.initialized || view.visible) { void guard(() => tree.refresh())(); } }),
        vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration('ojassist.practice.language')) { updateLanguage(); } }),
        vscode.window.onDidChangeActiveTextEditor(editor => {
            updateLanguage();
            if (!panel || !editor || showingSource || editor.document.uri.fsPath === binding?.source.fsPath) { return; }
            const source = editor.document.uri;
            const problem = practiceForUri(source);
            const language = languageForSource(source.fsPath);
            const root = vscode.workspace.getWorkspaceFolder(source)?.uri.fsPath;
            if (root && problem && language) {
                void guard(async () => { await settleEdits(); if (vscode.window.activeTextEditor?.document.uri.toString() === source.toString()) { await open({ problem, root }, language.id); } })();
            }
        }));
    updateLanguage();
    if (view.visible) { void guard(() => tree.refresh())(); }
}
