import { test } from 'node:test';
import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';
import { createInterface } from 'readline';
import { projectRoot } from './paths';

const dist = process.env.OJ_PACKAGED_DIST_PATH || path.join(projectRoot, 'dist');
const script = (name: string) => path.join(projectRoot, 'out-tools', 'scripts', name + '.js');
const ignored = new Set(['.git', 'node_modules', 'dist', 'out', 'out-tools', '.vscode-test', '.yarn-mirror']);

function javascriptSources(directory: string): string[] {
    return fs.readdirSync(directory, { withFileTypes: true }).reduce<string[]>((files, entry) => {
        if (entry.isSymbolicLink() || ignored.has(entry.name) || entry.name.startsWith('out-tmp')) { return files; }
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) { files.push(...javascriptSources(file)); }
        else if (/\.[cm]?js$/.test(entry.name)) { files.push(path.relative(projectRoot, file)); }
        return files;
    }, []);
}

test('all first-party JavaScript source files have been migrated', () => {
    assert.deepEqual(javascriptSources(projectRoot), []);
});

test('benchmark rejects arbitrary module paths before loading them', () => {
    const result = spawnSync(process.execPath, [script('benchmark-startup'), 'package.json', '--sample'], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Benchmark target must be/);
});

test('host runner rejects unknown suites without opening VS Code', () => {
    const result = spawnSync(process.execPath, [script('run-host-tests'), 'invalid'], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Usage: node out-tools\/scripts\/run-host-tests\.js/);
});

test('live network smoke script requires an explicit flag', () => {
    const result = spawnSync(process.execPath, [path.join(projectRoot, 'out-tools', 'smoke-test.js')], { encoding: 'utf8', timeout: 15000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--live; no requests were sent/);
});

test('real browser smoke script requires an explicit flag', () => {
    const result = spawnSync(process.execPath, [path.join(projectRoot, 'out-tools', 'test-weblogin.js')], { encoding: 'utf8', timeout: 15000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--browser; no browser was launched/);
});

interface Reply { id?: number; result?: unknown; error?: string; }
function cli(file: string, cwd: string) {
    const child = spawn(process.execPath, [file], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '', sequence = 0;
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
    const input = createInterface({ input: child.stdout });
    const rejectAll = (error: Error) => {
        for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
        pending.clear();
    };
    input.on('line', line => {
        let reply: Reply;
        try { reply = JSON.parse(line) as Reply; }
        catch { rejectAll(new Error('Invalid CLI protocol output: ' + line)); return; }
        const waiter = reply.id === undefined ? undefined : pending.get(reply.id);
        if (!waiter || reply.id === undefined) { return; }
        pending.delete(reply.id); clearTimeout(waiter.timer);
        if (reply.error) { waiter.reject(new Error(reply.error)); }
        else { waiter.resolve(reply.result); }
    });
    const exit = new Promise<void>(resolve => {
        child.once('exit', code => { rejectAll(new Error('CLI exited: ' + code + ' ' + stderr)); resolve(); });
        child.once('error', error => { rejectAll(error); resolve(); });
    });
    return {
        request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
            const id = ++sequence;
            return new Promise<T>((resolve, reject) => {
                const timer = setTimeout(() => { pending.delete(id); reject(new Error('CLI timeout: ' + method + ' ' + stderr)); }, 15000);
                pending.set(id, { resolve: value => resolve(value as T), reject, timer });
                child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
            });
        },
        async close(): Promise<void> {
            child.stdin.end();
            const timer = setTimeout(() => child.kill(), 1000);
            try { await exit; } finally { clearTimeout(timer); input.close(); }
        },
    };
}

test('bundled Emacs CLI works outside the checkout without node_modules or TypeScript', async t => {
    const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oj-ts-cli-中文 空格-'));
    let client: ReturnType<typeof cli> | undefined;
    t.after(async () => { await client?.close(); await fs.promises.rm(temp, { recursive: true, force: true }); });
    const runtime = path.join(temp, 'runtime');
    await fs.promises.cp(dist, runtime, { recursive: true });
    client = cli(path.join(runtime, 'emacs-bridge.js'), temp);
    const hello = await client.request<{ languages: unknown[]; platforms: unknown[] }>('hello');
    assert.equal(hello.languages.length, 7); assert.equal(hello.platforms.length, 9);
    const root = path.join(temp, 'work');
    await client.request('init', { root, backend: 'luogu' });
    assert.equal(JSON.parse(await fs.promises.readFile(path.join(root, '.oj-assistant/emacs.json'), 'utf8')).backend, 'luogu');
    const file = path.join(temp, '题目.json');
    await fs.promises.writeFile(file, JSON.stringify({ name: 'A+B', url: 'https://www.luogu.com.cn/problem/P1001', statement: '求和', tests: [{ input: '10 20\n', output: '30\n' }] }));
    const [problem] = await client.request<Array<{ key: string }>>('practice-json', { root, file });
    const opened = await client.request<{ source: string }>('practice-open', { root, key: problem.key, language: 'js' });
    await fs.promises.writeFile(opened.source, 'process.stdin.resume();let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>console.log(s.trim().split(/\\s+/).map(Number).reduce((a,b)=>a+b,0)));');
    const results = await client.request<Array<{ passed: boolean }>>('run', { root, key: problem.key, source: opened.source });
    assert.equal(results[0].passed, true);
    await assert.rejects(client.request('unknown-operation'), /未知操作/);
    assert.equal(fs.existsSync(path.join(temp, 'node_modules')), false);
});

test('generated compatibility runner handles a Unicode C++ path and adjacent .in input', async t => {
    const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oj-ts-runner-中文 空格-'));
    t.after(() => fs.promises.rm(temp, { recursive: true, force: true }));
    const source = path.join(temp, '求和.cpp');
    await fs.promises.writeFile(source, '#include <iostream>\nint main(){int a,b;std::cin>>a>>b;std::cout<<a+b;}');
    await fs.promises.writeFile(path.join(temp, '求和.in'), '10 20\n');
    const result = spawnSync(process.execPath, [path.join(dist, 'compat-runner.js'), source], { encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[OJ\] Input:/);
    assert.match(result.stdout, /30$/);
});
