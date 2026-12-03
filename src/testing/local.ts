import * as vscode from 'vscode';
import { CaseResult, runSamples } from '../practice/runner';
import { runOptions } from '../practice/settings';
import { languageForSource } from '../practice/languages';
import type { Sample } from '../practice/problem';
import { safeMessage } from '../account/credentials';

let output: vscode.OutputChannel | undefined;
let running = false;

export function registerLocalTesting(context: vscode.ExtensionContext): void {
    context.subscriptions.push({ dispose: () => { output?.dispose(); output = undefined; } });
}
function channel(): vscode.OutputChannel {
    return output || (output = vscode.window.createOutputChannel('OJ Assistant · 样例测试'));
}

/** Account and link modes share one queue, output channel and result format. */
export async function runLocalTests(source: vscode.Uri, samples: Sample[], title: string, alsoSave: vscode.Uri[] = []): Promise<CaseResult[] | undefined> {
    if ((vscode.workspace as any).isTrusted === false) { throw new Error('请先信任工作区，再运行本地代码'); }
    if (running) { vscode.window.showInformationMessage('样例测试正在运行，完成后可运行下一题；期间可以自由切题。'); return; }
    if (!languageForSource(source.fsPath)) { throw new Error('本地运行支持 C/C++、Python、JavaScript、Java、Go、Rust'); }
    if (!samples.length) { throw new Error('该题没有测试，请先添加输入和预期输出'); }
    const tests = samples.map(sample => ({ ...sample }));
    running = true;
    const log = channel();
    try {
        const documents = new Map([source, ...alsoSave].map(uri => [uri.toString(), uri]));
        for (const uri of documents.values()) {
            if (!await (await vscode.workspace.openTextDocument(uri)).save()) { throw new Error('无法保存代码：' + uri.fsPath); }
        }
        log.clear(); log.show(true);
        log.appendLine(`${title} · ${languageForSource(source.fsPath)!.label}\n文件：${source.fsPath}\n正在编译 / 运行…`);
        return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'OJ Assistant · 运行样例' }, async () => {
            const results = await runSamples(source.fsPath, tests, runOptions(source));
            results.forEach((result, index) => {
                const status = result.timedOut ? 'TLE' : result.overflow ? '输出超限' : result.code !== 0 ? `RE (${result.code})` : result.passed ? '通过' : 'WA';
                log.appendLine(`\n#${index + 1} ${status} · ${result.elapsed} ms\n输入:\n${tests[index].input}\n预期:\n${tests[index].output}\n实际:\n${result.stdout}`);
                if (result.stderr) { log.appendLine('标准错误:\n' + result.stderr); }
            });
            const passed = results.filter(result => result.passed).length;
            log.appendLine(`\n${passed}/${results.length} 通过（忽略空白差异；本地样例结果不代表线上 AC）`);
            vscode.window.showInformationMessage(`样例测试：${passed}/${results.length} 通过`);
            return results;
        });
    } catch (error) { log.appendLine(safeMessage(error)); throw error; }
    finally { running = false; }
}
