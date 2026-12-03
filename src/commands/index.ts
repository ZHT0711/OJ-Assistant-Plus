import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import submit from './submit';
import openData from './data';
import dataFile from './dataFile';
import { ProblemTreeProvider, ProblemNode, openProblemFile } from '../problems/tree';
import { parseSourceFile } from '../utils/sourceUtils';
import { getPreferredLanguage, setPreferredLanguage, languageFileExt } from '../utils/languageState';
import { adapterFor } from '../backend/platforms';
import { isPracticeUri, practiceForUri, registerPractice } from '../practice/controller';
import { normalizeUrl } from '../practice/problem';
import { registerAccountCommands } from '../account/controller';
import { AccountSession, accounts } from '../account/session';
import { safeMessage } from '../account/credentials';
import { SubmissionRecord } from '../account/submissions';
import { ProblemListEntry } from '../model/OJ';

/** Registration is explicit: importing a command module never changes VS Code. */
export function registerCommands(context: vscode.ExtensionContext): void {
    const register = (name: string, callback: (...args: any[]) => any) => {
        context.subscriptions.push(vscode.commands.registerCommand(name, async (...args: any[]) => {
            try { return await callback(...args); }
            catch (error) { vscode.window.showWarningMessage('OJ Assistant: ' + safeMessage(error, accounts.current?.config?.credentials)); }
        }));
    };
    context.subscriptions.push(
        vscode.commands.registerTextEditorCommand('ojassist.submit', submit),
        vscode.commands.registerTextEditorCommand('ojassist.data', openData),
        vscode.commands.registerCommand('ojassist.dataFile', dataFile),
    );
    // Browser automation and initialization UI are loaded only when requested.
    register('ojassist.webLogin', async (...args) => (await import(/* webpackChunkName: "web-login" */ './webLogin')).default(args[0], args[1]));
    register('ojassist.initWorkspace', async target => (await import(/* webpackChunkName: "workspace-init" */ './initWorkspace')).default(target));
    register('ojassist.qqTranslateToken', async () => (await import(/* webpackChunkName: "translation-token" */ './qqToken')).default());
    registerAccountCommands(context);
    registerPractice(context);

    const treeProvider = new ProblemTreeProvider();
    const problemTreeView = vscode.window.createTreeView('ojassistant.problems', { treeDataProvider: treeProvider });
    context.subscriptions.push(problemTreeView, treeProvider);
    const updateLanguage = () => { problemTreeView.description = getPreferredLanguage()?.label; };
    context.subscriptions.push(accounts.onDidChange(updateLanguage));
    updateLanguage();

    // Resolve tree clicks through selection; explicit arguments remain supported
    // for editor integrations and context menus, without per-item command caches.
    register('ojassist.openProblem', async (entry?: ProblemListEntry | ProblemNode) => {
        const target = entry instanceof ProblemNode ? entry.entry : entry || problemTreeView.selection[0]?.entry;
        if (target?.id) { await openProblemFile(target); }
    });
    register('ojassist.searchProblems', async () => {
        const keyword = await vscode.window.showInputBox({ prompt: '搜索题目（关键词 / 题号，留空列出全部）', ignoreFocusOut: true });
        if (keyword !== undefined) { await treeProvider.search(keyword.trim()); }
    });
    register('ojassist.refreshProblems', () => treeProvider.reload());
    register('ojassist.loadMoreProblems', () => treeProvider.loadMore());
    register('ojassist.recordAccountVerdict', (record: SubmissionRecord) => treeProvider.applyVerdict(record));
    register('ojassist.pickLanguage', async () => {
        const session = accounts.current;
        const languages = session?.server?.listLanguages?.() || [];
        if (!session || !languages.length) { throw new Error('请先连接账号平台，再选择做题语言'); }
        const current = accounts.preferred(session);
        const picked = await vscode.window.showQuickPick(languages.map(language => ({
            label: (String(current?.value) === String(language.value) ? '$(check) ' : '') + language.label,
            value: language.value, rawLabel: language.label,
        })), { placeHolder: '选择新建题目的默认语言；提交时按当前文件类型匹配' });
        if (!picked) { return; }
        const choice = { value: picked.value, label: picked.rawLabel };
        await accounts.remember(session, languageFileExt(choice), choice);
        await persistPreferredLanguage(session, picked.value);
        if (accounts.current === session) { setPreferredLanguage(choice); updateLanguage(); }
    });
    register('ojassist.runCurrent', async (source?: vscode.Uri) => {
        const uri = source || vscode.window.activeTextEditor?.document.uri;
        if (!uri) { throw new Error('请先打开题目的代码文件'); }
        if (isPracticeUri(uri)) { return vscode.commands.executeCommand('ojassist.runSamples', uri); }
        return vscode.commands.executeCommand('ojassist.runAccountSamples', uri);
    });
    // Compatibility alias; only one submit action is exposed in the UI.
    register('ojassist.quickSubmit', () => vscode.commands.executeCommand('ojassist.submit'));
    register('ojassist.openProblemInBrowser', async (target?: ProblemNode | vscode.Uri) => {
        if (target instanceof ProblemNode && target.entry) {
            const entry = target.entry;
            const url = adapterFor(accounts.current?.config?.backend)?.webUrl({ id: entry.id, contestId: entry.contestId });
            if (!url) { throw new Error('当前平台没有已知的题目网页地址'); }
            return vscode.env.openExternal(vscode.Uri.parse(url));
        }
        const uri = target && 'scheme' in target ? target : vscode.window.activeTextEditor?.document.uri;
        if (!uri) { throw new Error('请先打开题目的代码文件'); }
        if (isPracticeUri(uri)) {
            const problem = practiceForUri(uri);
            if (problem) { return vscode.env.openExternal(vscode.Uri.parse(normalizeUrl(problem.url).toString())); }
            throw new Error('题目缓存不存在，请重新导入链接');
        }
        const session = accounts.forUri(uri);
        const info = parseSourceFile(uri, session?.config as any, '');
        const url = info && adapterFor(session?.config?.backend)?.webUrl(info);
        if (!url) { throw new Error('当前文件不符合题目命名规则，无法定位网页地址'); }
        return vscode.env.openExternal(vscode.Uri.parse(url));
    });
}

async function persistPreferredLanguage(session: AccountSession, value: string | number): Promise<void> {
    const file = path.join(session.root.fsPath, '.ojassistconfig.json');
    const raw = await fs.readFile(file, 'utf8');
    const indent = raw.match(/^[ \t]+/m)?.[0].slice(0, 10) || '  ';
    const config = JSON.parse(raw);
    config.preferredLanguage = value;
    await fs.writeFile(file, JSON.stringify(config, null, indent) + '\n', 'utf8');
    if (session.config) { session.config.preferredLanguage = value; }
}
