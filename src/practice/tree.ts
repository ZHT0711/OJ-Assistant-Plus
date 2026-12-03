import * as vscode from 'vscode';
import * as path from 'path';
import type { PracticeProblem } from './problem';
import { listProblems, loadListedProblem } from './store';
import { mapConcurrent } from '../utils/async';

export interface PracticeEntry { problem: PracticeProblem; root: string; }
export type PracticeItem = PracticeEntry | { group: string; label: string; root: string };

/** A collection index, not a second command palette. Group children are cached. */
export class PracticeTree implements vscode.TreeDataProvider<PracticeItem>, vscode.Disposable {
    private changed = new vscode.EventEmitter<PracticeItem | undefined>();
    readonly onDidChangeTreeData = this.changed.event;
    private entries = new Map<string, PracticeEntry>();
    private groups = new Map<string, PracticeEntry[]>();
    private roots: PracticeItem[] = [];
    private searchText = new Map<string, string>();
    private filter = '';
    private revision = 0;
    private refreshing?: Promise<void>;
    private refreshRequested = false;
    private fileRevisions = new Map<string, number>();
    private fileSequence = 0;
    private indexDirty = false;
    private notifyTimer: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;
    initialized = false;

    constructor(
        private readonly loadAll = listProblems,
        private readonly loadOne = loadListedProblem,
        private readonly folders = () => (vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath),
    ) { }

    refresh(): Promise<void> {
        if (this.disposed) { return Promise.resolve(); }
        this.refreshRequested = true;
        if (!this.refreshing) {
            this.refreshing = this.scan().finally(() => { this.refreshing = undefined; });
        }
        return this.refreshing;
    }
    private async scan(): Promise<void> {
        do {
            this.refreshRequested = false;
            const revision = ++this.revision;
            const folders = this.folders();
            const lists = await mapConcurrent(folders, 2, root => this.loadAll(root));
            if (this.disposed) { return; }
            if (revision !== this.revision) { continue; }
            this.entries.clear(); this.searchText.clear();
            lists.forEach((problems, index) => problems.forEach(problem => this.put(folders[index], problem)));
            this.initialized = true;
            this.notify();
        } while (this.refreshRequested && !this.disposed);
    }
    private id(root: string, key: string): string { return root + '|' + key; }
    private put(root: string, problem: PracticeProblem): void {
        const id = this.id(root, problem.key);
        const previous = this.entries.get(id);
        if (previous) { previous.problem = problem; } else { this.entries.set(id, { root, problem }); }
        this.searchText.set(id, `${problem.title} ${problem.platform} ${problem.url} ${problem.group}`.toLowerCase());
    }
    upsert(root: string, problem: PracticeProblem): void {
        if (this.disposed) { return; }
        const id = this.id(root, problem.key), previous = this.entries.get(id);
        const structural = !previous || (['title', 'group', 'platform', 'url'] as const).some(field => previous.problem[field] !== problem[field]);
        const countChanged = previous && previous.problem.samples.length !== problem.samples.length;
        this.fileRevisions.delete(id);
        this.revision++; if (this.refreshing) { this.refreshRequested = true; }
        this.put(root, problem);
        if (structural) { this.notify(); } else if (countChanged) { this.changed.fire(previous); }
    }
    remove(root: string, key: string): void {
        if (this.disposed) { return; }
        this.revision++; if (this.refreshing) { this.refreshRequested = true; }
        const id = this.id(root, key);
        this.fileRevisions.delete(id);
        if (this.entries.delete(id)) { this.searchText.delete(id); this.notify(); }
    }
    async refreshProblem(root: string, key: string): Promise<void> {
        const id = this.id(root, key), revision = ++this.fileSequence;
        this.fileRevisions.set(id, revision);
        const problem = await this.loadOne(root, key);
        if (this.disposed || revision !== this.fileRevisions.get(id)) { return; }
        this.fileRevisions.delete(id);
        if (problem) { this.upsert(root, problem); } else { this.remove(root, key); }
    }
    search(filter: string): void {
        const value = filter.trim().toLowerCase();
        if (!this.disposed && value !== this.filter) { this.filter = value; this.notify(); }
    }
    /** Coalesce collection changes; indexing is rebuilt lazily on the next read. */
    private notify(): void {
        this.indexDirty = true;
        if (this.notifyTimer) { return; }
        this.notifyTimer = setTimeout(() => { this.notifyTimer = undefined; if (!this.disposed) { this.changed.fire(undefined); } }, 50);
    }
    private rebuild(): void {
        this.groups.clear(); this.roots = [];
        for (const [id, entry] of this.entries) {
            if (!this.searchText.get(id)!.includes(this.filter)) { continue; }
            const group = this.id(entry.root, entry.problem.group);
            let children = this.groups.get(group);
            if (!children) {
                children = []; this.groups.set(group, children);
                this.roots.push({ group, label: entry.problem.group, root: entry.root });
            }
            children.push(entry);
        }
        this.indexDirty = false;
    }
    getChildren(item?: PracticeItem): PracticeItem[] {
        if (this.indexDirty) { this.rebuild(); }
        if (!item) { return this.roots; }
        return 'group' in item ? this.groups.get(item.group) || [] : [];
    }
    getTreeItem(item: PracticeItem): vscode.TreeItem {
        if (this.indexDirty) { this.rebuild(); }
        if ('group' in item) {
            const row = new vscode.TreeItem(item.label, this.filter ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
            row.id = 'practice-group:' + item.group;
            row.description = `${this.groups.get(item.group)?.length || 0} 题` + (this.folders().length > 1 ? ' · ' + path.basename(item.root) : '');
            row.iconPath = new vscode.ThemeIcon('folder'); return row;
        }
        const row = new vscode.TreeItem(item.problem.title);
        row.id = this.id(item.root, item.problem.key);
        row.description = item.problem.samples.length + ' 个测试';
        row.tooltip = item.problem.url;
        row.contextValue = 'practiceProblem';
        row.iconPath = new vscode.ThemeIcon('file-code');
        row.command = { command: 'ojassist.openPractice', title: '打开题目' };
        return row;
    }
    dispose(): void {
        this.disposed = true; this.revision++;
        if (this.notifyTimer) { clearTimeout(this.notifyTimer); }
        this.fileRevisions.clear(); this.entries.clear(); this.groups.clear(); this.searchText.clear(); this.roots = []; this.changed.dispose();
    }
}
