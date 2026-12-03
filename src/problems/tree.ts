import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { adapterFor } from '../backend';
import { getPreferredLanguage, languageFileExt } from '../utils/languageState';
import { ProblemListEntry } from '../model';
import { accounts, isAuthenticationError } from '../account/session';
import { SubmissionRecord } from '../account/submissions';
import { languageById } from '../practice/languages';

/** Node of the problem browser tree. */
export class ProblemNode {
    constructor(
        public readonly label: string,
        public readonly difficulty: string | undefined,
        public readonly entry?: ProblemListEntry,
        public readonly kind?: 'hint' | 'loading' | 'more' | 'status' | 'group',
        /** For 'group' nodes: the assignment id whose problems it contains. */
        public readonly groupId?: string,
    ) { }
}

/**
 * "OJ Assistant" side panel: search the current platform's problem set and
 * create a solution file with one click - the Problem Info view then shows
 * the statement automatically (the generated names follow pathParseRule).
 */
export class ProblemTreeProvider implements vscode.TreeDataProvider<ProblemNode>, vscode.Disposable {
    private changed = new vscode.EventEmitter<ProblemNode | undefined>();
    readonly onDidChangeTreeData = this.changed.event;
    private entries: ProblemListEntry[] = [];
    private groups = new Map<string, ProblemNode[]>();
    private groupHistory = new Set<string>();
    private nodes: ProblemNode[] = [];
    private keyword = '';
    private page = 1;
    private hasMore = false;
    private loading = false;
    private initialized = false;
    private lastError = '';
    private requestSeq = 0;
    private sessionStamp = '';
    private verdicts = new Map<string, SubmissionRecord>();
    private sessionChanges: vscode.Disposable;
    private disposed = false;

    constructor() {
        this.sessionChanges = accounts.onDidChange(session => {
            if (session !== accounts.current) { return; }
            const stamp = [session?.root.toString(), session?.generation, session?.state].join('|');
            if (stamp !== this.sessionStamp) {
                this.sessionStamp = stamp; this.requestSeq++; this.entries = []; this.page = 1; this.keyword = '';
                this.loading = false; this.initialized = false; this.hasMore = false; this.lastError = ''; this.verdicts.clear();
                this.rebuildIndex();
            }
            this.refresh();
        });
    }
    applyVerdict(record: SubmissionRecord): void {
        if (record.sessionKey !== accounts.current?.key) { return; }
        this.verdicts.set(`${record.contestId || ''}|${record.problemId}`, record);
        this.refresh();
    }
    refresh(): void { if (!this.disposed) { this.changed.fire(undefined); } }
    async reload(): Promise<void> { await this.loadPage(false); }
    async search(keyword: string): Promise<void> {
        this.keyword = keyword.trim(); this.entries = []; this.rebuildIndex();
        await this.loadPage(false);
    }
    async loadMore(): Promise<void> {
        if (this.loading || !this.hasMore) { return; }
        await this.loadPage(true);
    }
    private async loadPage(append: boolean): Promise<void> {
        const session = accounts.current;
        const server = session?.state === 'ready' ? session.server : undefined;
        if (this.disposed || !server?.searchProblems) { this.refresh(); return; }
        const page = append ? this.page + 1 : 1;
        const seq = ++this.requestSeq;
        this.loading = true; this.refresh();
        try {
            const result = await server.searchProblems(this.keyword, page);
            if (seq !== this.requestSeq || server !== accounts.current?.server) { return; }
            // Advance pagination only after success; failed pages can be retried.
            this.page = page;
            const entries = append ? this.entries.concat(result.problems) : result.problems;
            this.entries = Array.from(new Map(entries.map(entry => [`${entry.contestId ?? ''}|${entry.id}`, entry])).values());
            this.hasMore = result.hasMore; this.lastError = '';
            this.rebuildIndex();
        } catch (error: any) {
            if (seq !== this.requestSeq || server !== accounts.current?.server) { return; }
            if (isAuthenticationError(error) && session) { accounts.change(session, 'expired', '登录已过期，请重新登录后刷新题库'); return; }
            this.lastError = String(error?.message ?? error);
            vscode.window.showErrorMessage(`OJ Assistant: 加载题库失败：${this.lastError}`);
        } finally {
            if (seq === this.requestSeq) { this.loading = false; this.initialized = true; this.refresh(); }
        }
    }
    /** Build groups once per data response, not once per expanded assignment. */
    private rebuildIndex(): void {
        this.groups.clear(); this.groupHistory.clear(); this.nodes = [];
        if (this.entries.length && this.entries.every(entry => entry.contestId !== undefined)) {
            const grouped = new Map<string, ProblemListEntry[]>();
            for (const entry of this.entries) {
                const id = String(entry.contestId);
                const group = grouped.get(id) || [];
                if (!grouped.has(id)) { grouped.set(id, group); }
                group.push(entry);
                if (entry.history) { this.groupHistory.add(id); }
            }
            for (const [id, entries] of grouped) {
                this.nodes.push(new ProblemNode(formatGroupLabel(entries[0], entries.length), undefined, undefined, 'group', id));
                this.groups.set(id, entries.map(entry => new ProblemNode(`${entry.id}  ${entry.title}`, describeEntry(entry), entry)));
            }
        } else {
            this.nodes = this.entries.map(entry => new ProblemNode(formatProblemLabel(entry), entry.difficulty, entry));
        }
    }
    getChildren(element?: ProblemNode): ProblemNode[] {
        if (element) { return element.kind === 'group' ? this.getChildrenForGroup(element.groupId!) : []; }
        const session = accounts.current;
        if (!session || session.state === 'unconfigured') { return []; }
        if (session.state !== 'ready' || !session.server) {
            const labels = { loading: '账号连接中…', expired: '需要重新登录', error: '账号连接失败，点击重试', untrusted: '请先信任工作区' };
            return [new ProblemNode(labels[session.state as keyof typeof labels] || '账号尚未就绪', session.message, undefined, 'status')];
        }
        if (!session.server.searchProblems) {
            return [new ProblemNode('此平台暂不支持在线题库，请按命名规则打开代码文件', undefined, undefined, 'hint')];
        }
        if (!this.initialized && !this.loading) { void this.loadPage(false); }
        if (this.loading && !this.entries.length) { return [new ProblemNode('正在加载题库…', undefined, undefined, 'loading')]; }
        if (!this.entries.length) {
            const hint = this.lastError ? `加载失败：${this.lastError}（刷新重试）` : this.keyword ? `没有找到“${this.keyword}”` : '暂无题目';
            return [new ProblemNode(hint, undefined, undefined, 'hint')];
        }
        if (this.loading) { return [...this.nodes, new ProblemNode('正在加载…', undefined, undefined, 'loading')]; }
        return this.hasMore ? [...this.nodes, new ProblemNode('加载更多', undefined, undefined, 'more')] : this.nodes;
    }
    getChildrenForGroup(groupId: string): ProblemNode[] { return this.groups.get(groupId) || []; }
    getTreeItem(node: ProblemNode): vscode.TreeItem {
        const item = new vscode.TreeItem(node.label, node.kind === 'group' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        if (node.kind === 'group') {
            item.id = 'g:' + node.groupId;
            item.iconPath = new vscode.ThemeIcon(this.groupHistory.has(node.groupId!) ? 'history' : 'folder');
            item.contextValue = 'assignmentGroup';
        } else if (node.entry) {
            const recent = this.verdicts.get(`${node.entry.contestId || ''}|${node.entry.id}`);
            item.id = `p:${node.entry.contestId ?? '-'}:${node.entry.id}`;
            item.tooltip = `${node.entry.id} - ${node.entry.title}`;
            item.description = describeEntry(node.entry);
            if (recent?.verdict) { item.description = `${recent.verdict.result === 'Accepted' ? '✓ 已AC' : recent.verdict.result} · ${item.description || ''}`; }
            item.command = { command: 'ojassist.openProblem', title: '打开题目' };
            item.contextValue = 'accountProblem';
            item.iconPath = new vscode.ThemeIcon('file-code');
        } else if (node.kind === 'status') {
            item.command = { command: 'ojassist.accountStatus', title: '账号状态' };
            item.tooltip = accounts.current?.message || node.label;
            item.iconPath = new vscode.ThemeIcon('account');
        } else if (node.kind === 'more') {
            item.command = { command: 'ojassist.loadMoreProblems', title: '加载更多' };
            item.iconPath = new vscode.ThemeIcon('chevron-down');
        } else { item.iconPath = new vscode.ThemeIcon(node.kind === 'loading' ? 'loading' : 'info'); }
        return item;
    }
    dispose(): void {
        this.disposed = true; this.requestSeq++; this.sessionChanges.dispose();
        this.entries = []; this.groups.clear(); this.nodes = []; this.verdicts.clear(); this.changed.dispose();
    }
}

const cppTemplate = `#include <bits/stdc++.h>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    return 0;
}
`;

const leetcodeTemplate = `// 在力扣题目页右侧复制代码骨架粘贴到这里并实现，
// 然后 Ctrl+Shift+P -> "OJ-Assist: Submit this code" 提交。
class Solution {
public:

};
`;

/** Create (if needed) and open the solution file for a problem. */
export async function openProblemFile(entry: ProblemListEntry): Promise<void> {
    const session = accounts.current;
    if (!session?.server || session.state !== 'ready') {
        vscode.window.showErrorMessage('OJ-Assistant: 请先打开一个工作区文件夹。');
        return;
    }
    const backend = session.config?.backend || 'luogu';
    const adapter = adapterFor(backend);
    // Extension + template follow the language chosen in the panel (if any).
    const ext = languageFileExt(getPreferredLanguage());
    const template = adapter?.id === 'leetcode' && ext === 'cpp'
        ? leetcodeTemplate
        : templateForExtension(ext);
    const relative = adapter ? adapter.solutionPath(entry, ext) : `${entry.id}.${ext}`;
    const fileUri = vscode.Uri.joinPath(session.root, relative);
    try {
        await fs.stat(fileUri.fsPath);
    } catch {
        await fs.mkdir(path.dirname(fileUri.fsPath), { recursive: true });
        await fs.writeFile(fileUri.fsPath, template, 'utf8');
    }
    const document = await vscode.workspace.openTextDocument(fileUri);
    await vscode.window.showTextDocument(document, { preview: false });
}

/** "〔09-22交·截10-18·剩8天〕 1 实验..." - dates in front of the title. */
function formatProblemLabel(e: ProblemListEntry): string {
    const parts: string[] = [];
    if (e.submittedAt) {
        parts.push(shortDate(e.submittedAt) + '交');
    }
    if (e.deadline) {
        parts.push('截' + shortDate(e.deadline) + countdown(e.deadline));
    }
    const prefix = parts.length > 0 ? '〔' + parts.join('·') + '〕 ' : '';
    return prefix + `${e.id}  ${e.title}`;
}

/** "2026-09-22 19:40:05" -> "09-22" (keeps HH:MM when given before midnight). */
function shortDate(s: string): string {
    const m = s.match(/(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2}))?/);
    if (!m) { return s.slice(0, 10); }
    return m[2] + '-' + m[3];
}

/** Human countdown to a deadline; recomputed on every tree render. */
function countdown(deadline: string): string {
    const m = deadline.match(/(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m) { return ''; }
    const target = new Date(
        Number(m[1]), Number(m[2]) - 1, Number(m[3]),
        Number(m[4] ?? 23), Number(m[5] ?? 59), Number(m[6] ?? 59));
    const diffMs = target.getTime() - Date.now();
    if (diffMs <= 0) { return '已截止'; }
    const hours = Math.floor(diffMs / 3600000);
    if (hours >= 24) {
        const days = Math.floor(hours / 24);
        return '·剩' + days + '天';
    }
    if (hours >= 1) { return '·剩' + hours + '小时'; }
    return '·剩' + Math.max(1, Math.floor(diffMs / 60000)) + '分';
}

/** "📁 第3次课后作业 〔截10-18·剩8天〕" / "…〔补交中·截10-04·已截止〕" */
function formatGroupLabel(meta: ProblemListEntry, count: number): string {
    const name = meta.assignmentName ?? ('作业 ' + meta.contestId);
    const parts: string[] = [];
    if (meta.history) { parts.push('历史'); }
    if (meta.late) { parts.push('补交中'); }
    if (meta.deadline) {
        parts.push('截' + shortDate(meta.deadline) + countdown(meta.deadline));
    }
    const suffix = parts.length > 0 ? ' 〔' + parts.join('·') + '〕' : '';
    return `📁 ${name}${suffix}`;
}

/** Row description: "10-09交 ✓ 10.00分" / "✓ 已AC" / "难度1". */
function describeEntry(e: ProblemListEntry): string | undefined {
    const bits: string[] = [];
    if (e.submittedAt) { bits.push(shortDate(e.submittedAt) + '交'); }
    if (e.status) { bits.push(e.status); }
    else if (e.difficulty) { bits.push(e.difficulty); }
    return bits.length > 0 ? bits.join(' ') : undefined;
}

/** "🌐 语言：C++（点击切换）" - current solving language. */
function formatLanguageLabel(): string {
    const pref = getPreferredLanguage();
    return pref ? `🌐 语言：${pref.label}（点击切换）` : '🌐 语言：按文件扩展名自动（点击选择）';
}

/** Source template per language family (used when creating a solution file). */
export function templateForExtension(ext: string): string {
    const registered = languageById(ext);
    if (registered) { return registered.template.replace('cin.tie(nullptr)', 'cin.tie(0)'); }
    if (ext === 'java') {
        return ['import java.util.*;',
            'import java.io.*;',
            '',
            'public class Main {',
            '    public static void main(String[] args) {',
            '        Scanner cin = new Scanner(System.in);',
            '        ',
            '    }',
            '}',
            ''].join('\n');
    }
    if (ext === 'py' || ext === 'py3') {
        return ['import sys',
            '',
            'def main():',
            '    data = sys.stdin.read().split()',
            '    ',
            '',
            'if __name__ == "__main__":',
            '    main()',
            ''].join('\n');
    }
    if (ext === 'cs') {
        return ['using System;',
            '',
            'class Program {',
            '    static void Main() {',
            '        ',
            '    }',
            '}',
            ''].join('\n');
    }
    if (ext === 'c') {
        return ['#include <stdio.h>',
            '',
            'int main(void) {',
            '    ',
            '    return 0;',
            '}',
            ''].join('\n');
    }
    if (['cpp', 'cc', 'cxx'].includes(ext)) {
        return cppTemplate;
    }
    // go / kotlin / swift / rust / others: language-agnostic placeholder
    return `// language file extension: .${ext}
// TODO: solve the problem
`;
}
