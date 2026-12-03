import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { createHash } from 'crypto';
import { accounts, isAuthenticationError } from './session';
import { parseSourceFile } from '../utils/sourceUtils';
import { problemSamples } from './sampleData';
import { bounded } from './submissions';
import { safeMessage, writeJson } from './credentials';
import { accountProblems } from './problemCache';
import { accountTestsHtml, TestData } from './testStatement';
import { runLocalTests } from '../testing/local';
import { sameSamples, validSamples } from '../testing/samples';
import { TestEditBarrier } from '../webview/testEditor';

interface TestBinding {
    source: vscode.Uri; file: string; data: TestData; title: string;
    generation: number; sessionKey: string; functionProblem: boolean;
}

export function registerAccountTesting(context: vscode.ExtensionContext): void {
    let panel: vscode.WebviewPanel | undefined;
    let binding: TestBinding | undefined;
    let generation = 0;
    let saving = Promise.resolve();
    const edits = new TestEditBarrier(message => panel?.webview.postMessage(message) || Promise.resolve(false));
    const settleEdits = async () => { if (panel && binding) { await edits.flush(binding.generation); } await saving; };
    const resolveSource = (arg?: vscode.Uri | string) => {
        const source = typeof arg === 'string' ? vscode.Uri.parse(arg) : arg || vscode.window.activeTextEditor?.document.uri;
        if (!source) { throw new Error('请先打开账号题目的代码文件'); }
        return source;
    };
    const load = async (source: vscode.Uri) => {
        const session = accounts.assertReady(source);
        const sessionKey = session.key, sessionGeneration = session.generation;
        const info = parseSourceFile(source, session.config, '');
        if (!info) { throw new Error('当前文件不属于账号题库中的题目'); }
        const key = createHash('sha256').update(JSON.stringify([session.key, info.contestId, info.id])).digest('hex').slice(0, 24);
        const dir = path.join(session.root.fsPath, '.oj-assistant', 'accounts', 'tests');
        const file = path.join(dir, key + '.json');
        let data: TestData | undefined;
        try {
            data = JSON.parse(await fs.readFile(file, 'utf8'));
            if (!validSamples(data?.tests) || (data?.driver !== undefined && typeof data.driver !== 'string')) { throw new Error('测试用例格式无效'); }
        } catch (error) { if (error.code !== 'ENOENT') { throw error; } }
        if (!data) {
            try {
                const problem = await bounded(accountProblems.get(session.server, info), 20000);
                data = { tests: problemSamples(session.config.backend, problem.content) };
                if (!validSamples(data.tests)) { throw new Error('题目样例格式无效或过大，请手动添加测试'); }
            } catch (error) { if (isAuthenticationError(error)) { accounts.change(session, 'expired', '登录已过期，请重新登录'); } throw error; }
            if (session.generation !== sessionGeneration || session.key !== sessionKey || session.state !== 'ready') { throw new Error('账号已变化，请重新打开题目的测试面板'); }
            await fs.mkdir(dir, { recursive: true }); await writeJson(file, data);
        }
        if (session.generation !== sessionGeneration || session.key !== sessionKey || session.state !== 'ready') { throw new Error('账号已变化，请重新打开题目的测试面板'); }
        return { source, file, data, title: `${session.config.backend} · ${info.contestId ? info.contestId + ' / ' : ''}${info.id}`, sessionKey, functionProblem: session.config.backend === 'leetcode' };
    };
    const run = async (source: vscode.Uri) => {
        await settleEdits();
        const session = accounts.assertReady(source);
        const entry = await load(source);
        let executableSource = source;
        if (entry.functionProblem) {
            if (!entry.data.driver) { throw new Error('函数题需要调用 Solution 的测试驱动，请打开“账号样例与自定义测试”，在“更多操作”中选择驱动文件'); }
            const file = path.resolve(session.root.fsPath, entry.data.driver);
            const relative = path.relative(session.root.fsPath, file);
            if (relative.startsWith('..') || path.isAbsolute(relative)) { throw new Error('测试驱动必须位于当前工作区'); }
            executableSource = vscode.Uri.file(file);
        }
        return runLocalTests(executableSource, entry.data.tests, entry.title, [source]);
    };
    const paint = () => {
        if (!panel || !binding) { return; }
        panel.title = binding.title + ' · 样例测试';
        panel.webview.html = accountTestsHtml(binding.title, binding.source.fsPath, binding.data, binding.generation, binding.functionProblem);
    };
    const handleMessage = async (message: any, entry: TestBinding) => {
        if (binding !== entry || message.epoch !== entry.generation) { return; }
        if (accounts.forUri(entry.source)?.key !== entry.sessionKey) { throw new Error('当前账号已变化，请重新打开题目的测试面板'); }
        let changed = !sameSamples(entry.data.tests, message.tests);
        entry.data.tests = message.tests.map((test: any) => ({ input: test.input, output: test.output }));
        if (message.command === 'add') {
            if (entry.data.tests.length >= 100) { throw new Error('最多保存 100 个测试'); }
            entry.data.tests.push({ input: '', output: '' }); changed = true;
        }
        if (message.command === 'driver' && entry.functionProblem) {
            const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: '选择包含入口及调用逻辑的测试驱动' });
            const root = accounts.forUri(entry.source)!.root;
            if (picked?.[0]) {
                const relative = path.relative(root.fsPath, picked[0].fsPath);
                if (relative.startsWith('..') || path.isAbsolute(relative)) { throw new Error('测试驱动必须位于当前工作区'); }
                changed = changed || entry.data.driver !== relative;
                entry.data.driver = relative;
            }
        }
        if (changed) { await writeJson(entry.file, entry.data); }
        if (binding !== entry) { return; }
        if (message.command === 'add' || message.command === 'driver') { entry.generation = ++generation; paint(); }
        if (message.command === 'run') { void vscode.commands.executeCommand('ojassist.runAccountSamples', entry.source); }
        if (message.command === 'save') { vscode.window.showInformationMessage('账号题目测试已保存'); }
    };
    const register = (command: string, callback: (...args: any[]) => Promise<any>) => context.subscriptions.push(vscode.commands.registerCommand(command, async (...args: any[]) => {
        try { return await callback(...args); } catch (error) { vscode.window.showWarningMessage(safeMessage(error, accounts.current?.config?.credentials)); }
    }));
    register('ojassist.runAccountSamples', arg => run(resolveSource(arg)));
    register('ojassist.accountTests', async arg => {
        const epoch = ++generation;
        await settleEdits();
        const entry = await load(resolveSource(arg));
        if (epoch !== generation) { return; }
        binding = { ...entry, generation: epoch };
        if (!panel) {
            panel = vscode.window.createWebviewPanel('ojassist.accountTests', '账号样例与自定义测试', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true });
            panel.onDidDispose(() => { edits.dispose(); panel = undefined; binding = undefined; generation++; }, undefined, context.subscriptions);
            panel.webview.onDidReceiveMessage(message => {
                if (edits.receive(message)) { return; }
                const entry = binding;
                if (!entry || message?.epoch !== entry.generation || !['autosave', 'save', 'run', 'add', 'driver'].includes(message.command) || !validSamples(message.tests)) { return; }
                saving = saving.then(() => handleMessage(message, entry)).catch(error => { vscode.window.showWarningMessage(safeMessage(error)); });
            }, undefined, context.subscriptions);
        }
        paint(); panel.reveal(vscode.ViewColumn.Beside, true);
    });
    context.subscriptions.push(edits, { dispose: () => panel?.dispose() });
}
