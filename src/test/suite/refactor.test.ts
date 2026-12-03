import * as assert from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import * as vm from 'vm';
import { spawnSync } from 'child_process';
import { AccountProblemCache } from '../../account/problemCache';
import { AccountRootResolver } from '../../account/roots';
import { mapConcurrent } from '../../utils/async';
import { TestEditBarrier, testEditorScript } from '../../webview/testEditor';
import type { PracticeProblem } from '../../practice/problem';
import type { PracticeTree } from '../../practice/tree';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function loadMocked(relative: string, mocks: { [name: string]: any }): any {
    const file = path.resolve(__dirname, relative);
    const exports = {};
    const requireReal = createRequire(file);
    vm.runInNewContext('(function(require,exports){' + readFileSync(file, 'utf8') + '\n})', { setTimeout, clearTimeout, console }, { filename: file })(
        (name: string) => Object.prototype.hasOwnProperty.call(mocks, name) ? mocks[name] : requireReal(name), exports);
    return exports;
}
class Events {
    listeners = new Set<(value: any) => void>();
    event = (listener: (value: any) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
    fire(value: any) { for (const listener of this.listeners) { listener(value); } }
    dispose() { this.listeners.clear(); }
}
function practice(key: string, group = 'Contest', title = key): PracticeProblem {
    return { version: 1, key, group, title, url: 'https://example.com/' + key, submitUrl: 'https://example.com/' + key, platform: 'generic', statement: '', samples: [{ input: '1', output: '2' }] };
}
function tree(loadAll: (root: string) => Promise<PracticeProblem[]> = async () => [], loadOne: (root: string, key: string) => Promise<PracticeProblem | undefined> = async () => undefined): PracticeTree {
    const { PracticeTree: Tree } = loadMocked('../../practice/tree.js', { vscode: {
        EventEmitter: Events, TreeItem: class { constructor(public label: string) {} }, ThemeIcon: class {},
        TreeItemCollapsibleState: { Expanded: 2, Collapsed: 1 },
    } });
    return new Tree(loadAll, loadOne, () => ['root']);
}
const info = { id: 'A', contestId: undefined };
function problem(title: string, desc = ''): any {
    return { ...info, content: { title, desc, input: '', output: '', sampleInput: [], sampleOutput: [] } };
}

suite('Refactor: bounded caches and async work', () => {
    test('concurrent mapping preserves order and bounds active work', async () => {
        let active = 0, peak = 0;
        const values = await mapConcurrent(Array.from({ length: 17 }, (_, i) => i), 3, async (value, index) => {
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setTimeout(resolve, 1 + (value % 3)));
            active--; assert.strictEqual(index, value); return value * 2;
        });
        assert.strictEqual(peak, 3); assert.deepStrictEqual(values, Array.from({ length: 17 }, (_, i) => i * 2));
        assert.deepStrictEqual(await mapConcurrent([], 3, async () => 1), []);
    });
    test('mapping accepts a zero worker request and propagates errors', async () => {
        assert.deepStrictEqual(await mapConcurrent([1, 2], 0, async value => value), [1, 2]);
        await assert.rejects(() => mapConcurrent([1], 2, async () => { throw new Error('read failed'); }), /read failed/);
    });
    test('account roots share directory hits, invalidate and evict at the bound', () => {
        let reads = 0;
        const cache = new AccountRootResolver((_file, root) => root + ':' + ++reads, 2);
        const file = (dir: string, name: string) => path.join('workspace', dir, name);
        assert.strictEqual(cache.resolve(file('a', 'one.cpp'), 'workspace'), cache.resolve(file('a', 'two.py'), 'workspace'));
        cache.resolve(file('b', 'one.cpp'), 'workspace'); cache.resolve(file('c', 'one.cpp'), 'workspace');
        cache.resolve(file('a', 'one.cpp'), 'workspace'); assert.strictEqual(reads, 4);
        cache.invalidate(); cache.resolve(file('a', 'one.cpp'), 'workspace'); assert.strictEqual(reads, 5);
    });
    test('account root cache separates workspace boundaries', () => {
        let reads = 0;
        const cache = new AccountRootResolver(() => String(++reads));
        cache.resolve('same.cpp', 'one'); cache.resolve('same.cpp', 'two'); assert.strictEqual(reads, 2);
    });
    test('statement cache deduplicates pending requests and separates servers and contests', async () => {
        const cache = new AccountProblemCache(); let reads = 0;
        const pending = deferred<any>();
        const server: any = { getProblem: () => { reads++; return pending.promise; } };
        const first = cache.get(server, info); assert.strictEqual(cache.get(server, info), first);
        await Promise.resolve(); assert.strictEqual(reads, 1);
        pending.resolve(problem('first')); assert.strictEqual((await first).content.title, 'first');
        await cache.get(server, { ...info, contestId: 'contest' }); assert.strictEqual(reads, 2);
        await cache.get({ getProblem: async () => problem('other') } as any, info);
        assert.strictEqual((await cache.get(server, info)).content.title, 'first');
    });
    test('statement cache retries rejected requests', async () => {
        const cache = new AccountProblemCache(); let reads = 0;
        const server: any = { getProblem: async () => { if (++reads === 1) { throw new Error('offline'); } return problem('retry'); } };
        await assert.rejects(() => cache.get(server, info), /offline/);
        assert.strictEqual((await cache.get(server, info)).content.title, 'retry'); assert.strictEqual(reads, 2);
    });
    test('statement cache uses LRU eviction and enforces the byte budget', async () => {
        let reads = 0;
        const server: any = { getProblem: async (entry: any) => { reads++; return problem(entry.id); } };
        const cache = new AccountProblemCache(2);
        await cache.get(server, info); await cache.get(server, { ...info, id: 'B' }); await cache.get(server, info);
        await cache.get(server, { ...info, id: 'C' }); await cache.get(server, { ...info, id: 'B' }); assert.strictEqual(reads, 4);
        const tiny = new AccountProblemCache(24, 1);
        await tiny.get(server, info); await tiny.get(server, info); assert.strictEqual(reads, 6);
    });
    test('clearing a pending cache entry does not corrupt a later entry', async () => {
        const cache = new AccountProblemCache(1); const pending = deferred<any>(); let reads = 0;
        const server: any = { getProblem: () => ++reads === 1 ? pending.promise : Promise.resolve(problem('new')) };
        const old = cache.get(server, info); await Promise.resolve(); cache.clear();
        const current = cache.get(server, info); await current; pending.resolve(problem('old')); await old;
        assert.strictEqual(cache.get(server, info), current); assert.strictEqual(reads, 2);
    });
});

suite('Refactor: practice collection index', () => {
    test('groups and child arrays are reused until a structural change', () => {
        const index = tree();
        try {
            index.upsert('root', practice('a')); index.upsert('root', practice('b'));
            const groups = index.getChildren(), children = index.getChildren(groups[0]);
            assert.strictEqual(index.getChildren(), groups); assert.strictEqual(index.getChildren(groups[0]), children); assert.strictEqual(children.length, 2);
            index.upsert('root', { ...practice('a'), samples: [{ input: 'updated', output: 'test' }] });
            assert.strictEqual(index.getChildren(), groups); assert.strictEqual((children[0] as any).problem.samples[0].input, 'updated');
            index.upsert('root', practice('a', 'Other'));
            assert.strictEqual(index.getChildren().length, 2);
            index.search('OTHER'); assert.strictEqual(index.getChildren().length, 1);
            index.remove('root', 'a'); assert.strictEqual(index.getChildren().length, 0);
        } finally { index.dispose(); }
    });
    test('sample count changes notify one row without rebuilding all groups', () => {
        const index = tree();
        try {
            index.upsert('root', practice('a')); const groups = index.getChildren();
            const events: any[] = []; index.onDidChangeTreeData(value => events.push(value));
            index.upsert('root', { ...practice('a'), samples: [] });
            assert.strictEqual(events.length, 1); assert.strictEqual(index.getChildren(), groups);
            assert.strictEqual(index.getTreeItem(events[0]).description, '0 个测试');
        } finally { index.dispose(); }
    });
    test('refresh requests coalesce but rescan if a local edit invalidates the in-flight scan', async () => {
        const pending = deferred<PracticeProblem[]>(); let reads = 0;
        const index = tree(async () => ++reads === 1 ? pending.promise : [practice('a', 'New')]);
        try {
            const scan = index.refresh(); assert.strictEqual(index.refresh(), scan);
            index.upsert('root', practice('a', 'New')); pending.resolve([practice('a', 'Old')]); await scan;
            assert.strictEqual(reads, 2); assert.strictEqual((index.getChildren()[0] as any).label, 'New');
        } finally { index.dispose(); }
    });
    test('the latest file refresh wins and a stale result cannot resurrect a removed row', async () => {
        const requests = [deferred<PracticeProblem | undefined>(), deferred<PracticeProblem | undefined>()]; let reads = 0;
        const index = tree(undefined, () => requests[reads++].promise);
        try {
            const old = index.refreshProblem('root', 'a'), recent = index.refreshProblem('root', 'a');
            requests[1].resolve(practice('a', 'Recent')); await recent;
            requests[0].resolve(practice('a', 'Old')); await old;
            assert.strictEqual((index.getChildren()[0] as any).label, 'Recent');
        } finally { index.dispose(); }
        const pending = deferred<PracticeProblem | undefined>(); const removed = tree(undefined, () => pending.promise);
        try {
            removed.upsert('root', practice('a')); const refresh = removed.refreshProblem('root', 'a'); removed.remove('root', 'a');
            pending.resolve(practice('a')); await refresh; assert.strictEqual(removed.getChildren().length, 0);
        } finally { removed.dispose(); }
    });
    test('a failed scan is retryable and disposal prevents late scan results', async () => {
        let reads = 0; const pending = deferred<PracticeProblem[]>();
        const index = tree(async () => { if (++reads === 1) { throw new Error('unavailable'); } return pending.promise; });
        await assert.rejects(() => index.refresh(), /unavailable/);
        const refresh = index.refresh(); index.dispose(); pending.resolve([practice('a')]); await refresh;
        assert.strictEqual(index.getChildren().length, 0); assert.strictEqual(index.initialized, false);
    });
});

suite('Refactor: pending browser edit synchronization', () => {
    test('barrier coalesces requests and ignores stale acknowledgements', async () => {
        const sent: any[] = [];
        const barrier = new TestEditBarrier(async message => { sent.push(message); return true; }, 1000);
        try {
            const waiting = barrier.flush(3); assert.strictEqual(barrier.flush(3), waiting); assert.strictEqual(sent.length, 1);
            let finished = false; void waiting.then(() => { finished = true; });
            barrier.receive({ command: 'flushed', epoch: 2, requestId: sent[0].requestId }); await Promise.resolve(); assert.strictEqual(finished, false);
            assert.strictEqual(barrier.receive({ command: 'autosave' }), false);
            barrier.receive({ command: 'flushed', epoch: 3, requestId: sent[0].requestId }); await waiting;
        } finally { barrier.dispose(); }
    });
    test('barrier releases waits on send rejection, unavailable view, timeout or disposal', async () => {
        await new TestEditBarrier(async () => { throw new Error('closed'); }).flush(1);
        await new TestEditBarrier(async () => false).flush(1);
        await new TestEditBarrier(async () => true, 1).flush(1);
        const barrier = new TestEditBarrier(async () => true, 1000), pending = barrier.flush(1);
        barrier.dispose(); await pending;
    });
    test('a newer page releases an old barrier without accepting its acknowledgement', async () => {
        const sent: any[] = []; const barrier = new TestEditBarrier(async message => { sent.push(message); return true; }, 1000);
        try {
            const old = barrier.flush(1), current = barrier.flush(2); await old;
            let finished = false; void current.then(() => { finished = true; });
            barrier.receive({ command: 'flushed', epoch: 1, requestId: sent[0].requestId }); await Promise.resolve(); assert.strictEqual(finished, false);
            barrier.receive({ command: 'flushed', epoch: 2, requestId: sent[1].requestId }); await current;
        } finally { barrier.dispose(); }
    });
});

function editorClient() {
    const listeners = new Map<string, () => void>(), windowEvents = new Map<string, (event?: any) => void>();
    const posted: any[] = [], timers = new Map<number, () => void>(); let timerId = 0, collections = 0;
    const input = { value: 'typed', addEventListener: (name: string, callback: () => void) => listeners.set(name, callback) };
    const buttons = ['submit', 'run', 'add'].map(command => ({ dataset: { command }, addEventListener: (_name: string, callback: () => void) => listeners.set(command, callback) }));
    const language = { value: 'py', addEventListener: (_name: string, callback: () => void) => listeners.set('language', callback) };
    const document = {
        hidden: true,
        querySelectorAll: (selector: string) => selector === 'textarea' ? [input] : selector === 'button[data-command]' ? buttons : (collections++, [{ querySelector: () => input }]),
        getElementById: () => language,
        addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
    };
    vm.runInNewContext(testEditorScript({ epoch: 7, payload: 'samples', rows: '.sample', language: true }), {
        document, window: { addEventListener: (name: string, callback: (event?: any) => void) => windowEvents.set(name, callback) },
        acquireVsCodeApi: () => ({ postMessage: (message: any) => posted.push(JSON.parse(JSON.stringify(message))) }),
        setTimeout: (callback: () => void) => { timers.set(++timerId, callback); return timerId; }, clearTimeout: (id: number) => timers.delete(id),
    });
    return { posted, timers, collections: () => collections, input: (event = 'input') => listeners.get(event)!(), window: (event: string, data?: any) => windowEvents.get(event)!(data), tick: () => { for (const callback of [...timers.values()]) { callback(); } } };
}

suite('Refactor: shared test editor client and activation', () => {
    test('ordinary typing is debounced without collecting the entire test set per key', () => {
        const client = editorClient();
        for (let i = 0; i < 100; i++) { client.input(); }
        assert.strictEqual(client.collections(), 0); assert.strictEqual(client.timers.size, 1);
        client.tick(); assert.strictEqual(client.posted.length, 1); assert.strictEqual(client.collections(), 1);
        assert.deepStrictEqual(client.posted[0], { command: 'autosave', epoch: 7, samples: [{ input: 'typed', output: 'typed' }], language: 'py' });
    });
    test('IME composition waits until composition ends', () => {
        const client = editorClient(); client.input('compositionstart'); client.input();
        assert.strictEqual(client.timers.size, 0); client.input('compositionend'); client.tick(); assert.strictEqual(client.posted.length, 1);
    });
    test('submit flushes edits first and language/run actions include the full current tests', () => {
        const client = editorClient(); client.input(); client.input('submit');
        assert.deepStrictEqual(client.posted.map(message => message.command), ['autosave', 'submit']); assert.strictEqual(client.timers.size, 0);
        client.input('language'); assert.strictEqual(client.posted[2].language, 'py'); assert.ok(client.posted[2].samples);
        client.input('run'); assert.ok(client.posted[3].samples);
    });
    test('host flush acknowledgement follows autosave, and blur does not duplicate saves', () => {
        const client = editorClient(); client.input();
        client.window('message', { data: { type: 'flushTestEdits', epoch: 7, requestId: 5 } });
        assert.deepStrictEqual(client.posted.map(message => message.command), ['autosave', 'flushed']);
        client.window('blur'); assert.strictEqual(client.posted.length, 2);
        client.input(); client.window('pagehide'); assert.strictEqual(client.posted.length, 3);
    });
    test('cold extension loading has no command, browser or platform side effects', () => {
        const result = spawnSync(process.execPath, [path.resolve(__dirname, '../../../out-tools/scripts/benchmark-startup.js'), 'out/extension.js', '--sample'], { encoding: 'utf8', timeout: 30000 });
        assert.strictEqual(result.status, 0, result.stderr);
        const sample = JSON.parse(result.stdout.trim());
        assert.strictEqual(sample.registeredBeforeActivation, 0); assert.strictEqual(sample.browserModules, 0); assert.strictEqual(sample.platformModules, 0);
    });
    test('closing the last editor clears run/submit enablement', () => {
        const flags = new Map<string, any>(); const editors = new Events();
        const noOp = () => ({ dispose() {} });
        const vscode = {
            window: { activeTextEditor: undefined, onDidChangeActiveTextEditor: editors.event, registerWebviewViewProvider: noOp },
            commands: { executeCommand: (name: string, key: string, value: any) => { if (name === 'setContext') { flags.set(key, value); } }, registerCommand: noOp },
            workspace: { isTrusted: true, createFileSystemWatcher: () => ({ dispose() {}, onDidCreate: noOp, onDidDelete: noOp }), onDidChangeWorkspaceFolders: noOp },
            ExtensionMode: { Test: 3 },
        };
        const accounts = { initialize() {}, current: undefined, onDidChange: noOp, discover: async () => undefined };
        const extension = loadMocked('../../extension.js', {
            vscode, './account/session': { accounts }, './account/controller': { submissions: {} }, './backend': { backends: {} },
            './commands': { registerCommands() {} }, './practice/controller': { isPracticeUri: () => true },
            './practice/languages': { languageForSource: () => ({ id: 'cpp' }) }, './testing/local': { registerLocalTesting() {} },
            './utils/sourceUtils': {}, './window': { ProblemInfoViewProvider: class { invalidate() {} } },
        });
        const context = { subscriptions: [], extensionMode: 3 }; extension.activate(context);
        assert.strictEqual(flags.get('ojassist.canRun'), false);
        editors.fire({ document: { uri: { fsPath: 'main.cpp' } } }); assert.strictEqual(flags.get('ojassist.canRun'), true);
        editors.fire(undefined); assert.strictEqual(flags.get('ojassist.activeSource'), 'none'); assert.strictEqual(flags.get('ojassist.canRun'), false); assert.strictEqual(flags.get('ojassist.canSubmit'), false);
    });
});
