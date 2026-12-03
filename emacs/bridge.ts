/* OJ Assistant's editor-independent service for the native Emacs frontend. */
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomBytes, createHash } from 'crypto';
import { spawn } from 'child_process';
import { createInterface } from 'readline';
const Module: typeof import('module') = require('module');
import type { OJ } from '../src/model/OJ';
import type { ProblemInfo, SourceFile as Source } from '../src/model/Problem';
import type { PracticeProblem, Sample } from '../src/practice/problem';
import type { RunOptions } from '../src/practice/runner';
import type { SubmissionJob, SubmissionRecord } from '../src/account/submissions';
import type { Browser, ChromeReleaseChannel } from 'puppeteer-core';
import type { ModuleHooks } from '../scripts/paths';
import * as vscode from './vscode';
import { Uri, setEmitter, BridgeEvent } from './vscode';

// In the emitted CLI, backends use this small editor-independent API. The
// webpack build externalizes vscode to the same shim and needs no runtime compiler.
const sourceRoot = path.resolve(__dirname, '../src');
const hooks = Module as typeof Module & ModuleHooks;
const originalLoad = hooks._load;
hooks._load = function (name, parent, isMain) {
    if (name === 'vscode' && parent?.filename.startsWith(sourceRoot + path.sep)) { return vscode; }
    return originalLoad.call(this, name, parent, isMain);
};

const { backends, adapterFor, platformAdapters }: typeof import('../src/backend') = require('../src/backend');
const { identify, parseManual, problemKey, sanitizeHtml }: typeof import('../src/practice/problem') = require('../src/practice/problem');
const { fetchProblem, collectionTargets }: typeof import('../src/practice/importer') = require('../src/practice/importer');
const store: typeof import('../src/practice/store') = require('../src/practice/store');
const solutions: typeof import('../src/practice/solutions') = require('../src/practice/solutions');
const { languages, tools, languageForSource, languageById }: typeof import('../src/practice/languages') = require('../src/practice/languages');
const { runSamples, checkTools }: typeof import('../src/practice/runner') = require('../src/practice/runner');
const { SourceFile }: typeof import('../src/model/Problem') = require('../src/model/Problem');
const { matchLanguages }: typeof import('../src/account/language') = require('../src/account/language');
const { SubmissionTracker, recordOf, submissionAccountKey }: typeof import('../src/account/submissions') = require('../src/account/submissions');
const { writeJson, safeMessage }: typeof import('../src/account/credentials') = require('../src/account/credentials');
const { sampleText, validSamples }: typeof import('../src/account/sampleData') = require('../src/account/sampleData');

export interface Credentials { [name: string]: string | undefined; }
export interface SavedAccount { id: string; backend: string; baseUrl?: string; label: string; credentials: Credentials; }
export interface Vault { list(): Promise<SavedAccount[]>; save(account: SavedAccount): Promise<void>; }
interface ServiceConfig { backend: string; baseUrl?: string; accountId?: string; label?: string; credentials?: Credentials; [field: string]: unknown; }
export type BridgeBackend = Omit<OJ, 'login'> & { login(): Promise<{ user?: string; username?: string; handle?: string }>; baseUrl?: string };
export type BackendRegistry = Record<string, new (config: ServiceConfig) => BridgeBackend>;
export interface ServiceOptions {
    vault?: Vault; backends?: BackendRegistry; emit?: (value: BridgeEvent) => void;
    pollTimeout?: number; requestTimeout?: number; pollInterval?: number; uploadTimeout?: number;
}
// Requests and results cross a dynamic JSON protocol. Internal caches and
// callbacks use concrete types; this index signature is the protocol boundary.
export interface RequestParams { root?: string; tools?: Partial<RunOptions>; [field: string]: any; }
interface Session { server: BridgeBackend; cfg: ServiceConfig; account: string; sessionKey: string; credentials: Credentials; }
interface CachedProblem extends PracticeProblem { kind?: 'account'; backend?: string; sessionKey?: string; id?: string; contestId?: string; functionProblem?: boolean; }

const storageRoot = path.join(os.homedir(), '.oj-assistant-emacs');

async function readJson<T>(file: string, fallback?: T): Promise<T> {
    try { return JSON.parse(await fs.readFile(file, 'utf8')) as T; }
    catch (error) { if (error.code === 'ENOENT') { return fallback as T; } throw error; }
}

// Windows DPAPI encrypts the account catalog for the current Windows user.
// Credentials travel over stdin, never command-line arguments or project files.
export function protect(value: string, decrypt = false): Promise<string> {
    const script = '$ErrorActionPreference="Stop";' +
        '[void][Reflection.Assembly]::LoadWithPartialName("System.Security");' +
        '[Console]::InputEncoding=[Text.UTF8Encoding]::new();' +
        '[Console]::OutputEncoding=[Text.UTF8Encoding]::new();' +
        '$value=[Console]::In.ReadToEnd();' + (decrypt
            ? '$bytes=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($value),$null,0);[Console]::Write([Text.Encoding]::UTF8.GetString($bytes))'
            : '$bytes=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($value),$null,0);[Console]::Write([Convert]::ToBase64String($bytes))');
    return new Promise<string>((resolve, reject) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
            { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        let output = '';
        const timer = setTimeout(() => child.kill(), 15000);
        child.stdout.setEncoding('utf8').on('data', text => { output += text; });
        child.stderr.resume();
        child.stdin.on('error', () => {});
        child.on('error', () => { clearTimeout(timer); reject(new Error('无法启动 Windows 凭据加密服务')); });
        child.on('close', code => {
            clearTimeout(timer);
            if (code === 0) { resolve(output); }
            else { reject(new Error('Windows 凭据存储无法读取或写入，请使用原 Windows 账号重试')); }
        });
        child.stdin.end(value, 'utf8');
    });
}

export class AccountVault implements Vault {
    private pending: Promise<void> = Promise.resolve();
    private memory: SavedAccount[] = [];
    constructor(private readonly directory = storageRoot) { }
    async list(): Promise<SavedAccount[]> {
        if (process.platform !== 'win32') { return this.memory; }
        let encrypted;
        try { encrypted = await fs.readFile(path.join(this.directory, 'accounts.dpapi'), 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') { return []; } throw error; }
        return JSON.parse(await protect(encrypted, true));
    }
    save(account: SavedAccount): Promise<void> {
        const operation = this.pending.catch(() => {}).then(async () => {
            const accounts = await this.list();
            const next = [account, ...accounts.filter(item => item.id !== account.id)];
            if (process.platform !== 'win32') { this.memory = next; return; }
            const encrypted = await protect(JSON.stringify(next));
            if (await protect(encrypted, true) !== JSON.stringify(next)) { throw new Error('凭据存储回读校验失败'); }
            await fs.mkdir(this.directory, { recursive: true });
            const file = path.join(this.directory, 'accounts.dpapi');
            const temp = file + '.' + randomBytes(6).toString('hex');
            try { await fs.writeFile(temp, encrypted, { mode: 0o600 }); await fs.rename(temp, file); }
            finally { await fs.unlink(temp).catch(() => {}); }
        });
        this.pending = operation;
        return operation;
    }
}

export function createService(options: ServiceOptions = {}) {
    const vault = options.vault || new AccountVault();
    // SAFETY: adapters implement OJ; login identities are read only through optional string fields.
    const registry = options.backends || backends as unknown as BackendRegistry;
    const sessions = new Map<string, Session>();
    const connections = new Map<string, Promise<Session>>();
    const generations = new Map<string, number>();
    const tracker = new SubmissionTracker();
    const cancellations = new Map<string, AbortController>();
    const pendingUploads = new Set<string>();
    const locks = new Map<string, Promise<unknown>>();
    const running = new Set<string>();
    const activeBrowsers = new Set<Browser>();
    const browserLogins = new Set<string>();
    const notify: (value: BridgeEvent) => void = options.emit || (() => {});
    const canonicalRoot = (root: string) => path.resolve(root);
    const configFile = (root: string) => path.join(root, '.oj-assistant/emacs.json');
    const historyFile = (root: string) => path.join(root, '.oj-assistant/emacs-history.json');
    const cacheFile = (root: string, key: string) => path.join(root, '.oj-assistant/emacs-problems', key, 'problem.json');

    async function serial<T>(root: string, fn: () => Promise<T>): Promise<T> {
        const key = canonicalRoot(root);
        const operation = (locks.get(key) || Promise.resolve()).catch(() => {}).then(fn);
        locks.set(key, operation);
        try { return await operation; }
        finally { if (locks.get(key) === operation) { locks.delete(key); } }
    }
    async function config(root: string): Promise<ServiceConfig> {
        const own = await readJson<ServiceConfig | null>(configFile(root), null);
        const legacy = await readJson<ServiceConfig>(path.join(root, '.ojassistconfig.json'), { backend: '' });
        const canonical = (value: string) => adapterFor(value)?.id || value;
        if (!own) { return { ...legacy, backend: canonical(legacy.backend) }; }
        const compatible = canonical(own.backend) === canonical(legacy.backend) &&
            (own.baseUrl || '') === (legacy.baseUrl || '');
        const inherited: Partial<ServiceConfig> = compatible ? legacy : {};
        return { ...inherited, ...own, backend: canonical(own.backend),
            credentials: own.accountId ? undefined : inherited.credentials };
    }
    async function configure(root: string, value: ServiceConfig): Promise<void> {
        await fs.mkdir(path.dirname(configFile(root)), { recursive: true });
        await writeJson(configFile(root), value);
    }
    function invalidate(root: string): void {
        sessions.delete(root);
        connections.delete(root);
        generations.set(root, (generations.get(root) || 0) + 1);
    }
    async function loadSession(root: string, generation: number): Promise<Session> {
        const cfg = await config(root);
        if (!registry[cfg.backend]) { throw new Error('请先初始化账号工作区并登录'); }
        const saved = (await vault.list()).find(account => account.id === cfg.accountId);
        const credentials = saved?.credentials || cfg.credentials;
        if (!credentials || !Object.keys(credentials).some(key => /cookie|password|token/i.test(key))) {
            throw new Error('请先登录。VS Code 凭据需在 Emacs 中重新登录一次');
        }
        const server = new registry[cfg.backend]({ ...cfg, credentials });
        let user;
        try { user = await server.login(); }
        catch (error) { throw new Error(safeMessage(error, credentials)); }
        const account = String(user?.username || user?.user || user?.handle || credentials.username || '当前会话');
        const sessionKey = createHash('sha256').update(JSON.stringify([cfg.backend, cfg.baseUrl || '', account])).digest('hex');
        const session = { server, cfg, account, sessionKey, credentials };
        if ((generations.get(root) || 0) !== generation) { throw new Error('登录期间账号已切换，请重试'); }
        sessions.set(root, session);
        return session;
    }
    async function connect(root: string): Promise<Session> {
        const existing = sessions.get(root);
        if (existing) { return existing; }
        const connection = connections.get(root);
        if (connection) { return connection; }
        const pending = loadSession(root, generations.get(root) || 0);
        connections.set(root, pending);
        try { return await pending; }
        finally { if (connections.get(root) === pending) { connections.delete(root); } }
    }
    async function remember(root: string, cfg: Pick<ServiceConfig, 'backend' | 'baseUrl'>, credentials: Credentials, id?: string, label?: string) {
        const account = { id: id || randomBytes(12).toString('hex'), backend: cfg.backend,
            baseUrl: cfg.baseUrl, label: label || cfg.backend, credentials };
        // Verify credentials before replacing the workspace's selected account.
        const server = new registry[cfg.backend]({ ...cfg, credentials });
        try { await server.login(); }
        catch (error) { throw new Error(safeMessage(error, credentials)); }
        await vault.save(account);
        await configure(root, { backend: cfg.backend, baseUrl: cfg.baseUrl, accountId: account.id, label: account.label });
        invalidate(root);
        return { label: account.label, persistent: process.platform === 'win32' };
    }
    async function history(root: string): Promise<SubmissionRecord[]> { return readJson<SubmissionRecord[]>(historyFile(root), []); }
    async function persist(root: string, job: SubmissionJob): Promise<void> {
        await serial(root, async () => {
            const records = await history(root);
            await fs.mkdir(path.dirname(historyFile(root)), { recursive: true });
            await writeJson(historyFile(root), [recordOf(job), ...records.filter(item => item.localId !== job.localId)].slice(0, 300));
        });
        notify({ event: 'judgement', record: recordOf(job), root });
    }
    function keyFor(session: Session, info: ProblemInfo): string {
        return problemKey(JSON.stringify([session.sessionKey, info.contestId || '', info.id]));
    }
    async function getProblem(root: string, params: RequestParams): Promise<CachedProblem> {
        if (!/^[a-f0-9]{20}$/.test(params.key || '')) { throw new Error('无效的题目编号'); }
        const file = params.kind === 'account' ? cacheFile(root, params.key) : path.join(store.problemDir(root, params.key), 'problem.json');
        const problem = await readJson<CachedProblem | undefined>(file);
        if (!problem) { throw new Error('题目缓存不存在，请重新打开题目'); }
        return problem;
    }
    function runOptions(params: RequestParams = {}): RunOptions {
        const defaults: RunOptions = { cpp: tools.cpp.command, c: tools.c.command, python: tools.python.command, timeout: 2000 };
        for (const key of Object.keys(tools) as Array<keyof typeof tools>) { defaults[key] = tools[key].command; }
        return { ...defaults, ...params.tools, timeout: Math.max(100, Math.min(600000, Number(params.timeout) || 2000)) };
    }
    async function openAccount(root: string, params: RequestParams) {
        const session = await connect(root);
        const info = { id: String(params.id), contestId: params.contestId == null ? undefined : String(params.contestId) };
        const key = keyFor(session, info);
        let problem = await readJson<CachedProblem | undefined>(cacheFile(root, key));
        if (!problem || params.refresh) {
            let fetched;
            try { fetched = await session.server.getProblem(info); }
            catch (error) { throw new Error(safeMessage(error, session.credentials)); }
            const adapter = adapterFor(session.cfg.backend);
            const content = fetched.content;
            const url = adapter?.webUrl(info) || '';
            const htmlSamples = session.cfg.backend === 'leetcode' || adapter?.sampleHtml !== false;
            const samples = (content.sampleInput || []).map((input, index) => ({
                input: sampleText(String(input || ''), htmlSamples),
                output: sampleText(String(content.sampleOutput[index] || ''), htmlSamples),
            }));
            const sections = [['题目描述', content.desc], ['输入', content.input], ['输出', content.output], ['提示', content.note]];
            problem = { version: 1, key, kind: 'account', backend: session.cfg.backend, sessionKey: session.sessionKey,
                ...info, url, submitUrl: url, title: content.title, platform: session.cfg.backend, group: params.assignmentName || info.contestId || '',
                statement: sanitizeHtml(sections.filter(([, text]) => text).map(([title, text]) => `<h2>${title}</h2>${text}`).join(''), url || 'https://example.com'),
                samples, functionProblem: session.cfg.backend === 'leetcode' };
            await fs.mkdir(path.dirname(cacheFile(root, key)), { recursive: true });
            await writeJson(cacheFile(root, key), problem);
        }
        const language = languageById(params.language || 'cpp');
        if (!language) { throw new Error('不支持的本地语言'); }
        const relative = adapterFor(session.cfg.backend)?.solutionPath({ ...info, title: problem.title }, language.id) || path.join('problems', `${info.id}.${language.id}`);
        const source = path.resolve(root, relative);
        if (!source.startsWith(root + path.sep)) { throw new Error('平台返回的文件名超出工作区'); }
        await fs.mkdir(path.dirname(source), { recursive: true });
        try { await fs.writeFile(source, language.template, { flag: 'wx' }); }
        catch (error) { if (error.code !== 'EEXIST') { throw error; } }
        const metadata = path.join(root, '.oj-assistant/emacs-sources.json');
        await serial(root, async () => {
            const files = await readJson<Record<string, { key: string; kind: string }>>(metadata, {});
            files[path.relative(root, source)] = { key, kind: 'account' };
            await writeJson(metadata, files);
        });
        return { problem, source };
    }
    async function poll(root: string, job: SubmissionJob, credentials: Credentials): Promise<SubmissionRecord> {
        if (cancellations.has(job.localId)) { throw new Error('该提交正在查询中'); }
        const controller = new AbortController();
        cancellations.set(job.localId, controller);
        const token = {
            get isCancellationRequested() { return controller.signal.aborted; },
            onCancellationRequested(listener: () => void) {
                controller.signal.addEventListener('abort', listener, { once: true });
                return { dispose: () => controller.signal.removeEventListener('abort', listener) };
            },
        };
        try {
            await tracker.poll(job, { timeout: options.pollTimeout || 120000,
                requestTimeout: options.requestTimeout || 15000, interval: options.pollInterval || 1500, token,
                onChange: () => {
                    if (job.verdict?.details) { job.verdict.details = safeMessage(job.verdict.details, credentials); }
                    notify({ event: 'judgement', root, record: recordOf(job) });
                } });
        } catch (error) { job.message = safeMessage(error, credentials); }
        finally { cancellations.delete(job.localId); }
        await persist(root, job);
        return recordOf(job);
    }
    async function browserLogin(root: string, params: RequestParams) {
        const cfg = await config(root);
        const spec = adapterFor(cfg.backend)?.login;
        if (!spec) { throw new Error('该平台请使用用户名密码登录'); }
        const id = randomBytes(12).toString('hex');
        const profile = path.join(storageRoot, 'browser', cfg.backend, cfg.accountId || id);
        await fs.mkdir(profile, { recursive: true });
        const puppeteer: typeof import('puppeteer-core') = require('puppeteer-core');
        let browser: Browser | undefined, lastError: unknown;
        for (const channel of ['msedge', 'chrome'] as ChromeReleaseChannel[]) {
            try {
                browser = await puppeteer.launch({ channel, headless: false, defaultViewport: null,
                    userDataDir: profile, args: ['--no-first-run', '--no-default-browser-check'] });
                break;
            } catch (error) { lastError = error; }
        }
        if (!browser) { throw new Error('无法启动 Chrome/Edge。' + safeMessage(lastError)); }
        activeBrowsers.add(browser);
        try {
            const page = await browser.newPage();
            await page.goto(spec.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
            const deadline = Date.now() + 300000;
            while (Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 1500));
                const cookies = (await browser.cookies()).filter(cookie => {
                    const domain = cookie.domain.replace(/^\./, '');
                    return domain === spec.domainSuffix || domain.endsWith('.' + spec.domainSuffix);
                });
                const values = Object.fromEntries(cookies.map(cookie => [cookie.name, cookie.value]));
                if (!spec.cookieCheck(values)) { continue; }
                const header = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
                if (spec.probe && !await spec.probe(header).catch(() => false)) { continue; }
                return await serial(root, async () => {
                    if (JSON.stringify(await config(root)) !== JSON.stringify(cfg)) { throw new Error('登录期间工作区账号配置已变化，请重试'); }
                    return remember(root, cfg, { cookies: header }, cfg.accountId || id, params.label);
                });
            }
            throw new Error('浏览器登录等待超时，请重试');
        } finally { activeBrowsers.delete(browser); await browser.close().catch(() => {}); }
    }

    async function dispatch(method: string, params: RequestParams = {}): Promise<any> {
        params = params || {};
        const root = canonicalRoot(params.root || process.cwd());
        switch (method) {
            case 'hello': return { languages, platforms: platformAdapters.map(item => ({ id: item.id, browser: !!item.login })) };
            case 'init': return serial(root, async () => {
                if (!registry[params.backend]) { throw new Error('未知平台'); }
                if ((await config(root)).backend && !params.replace) { throw new Error('此目录已有账号配置，请用切换账号或重新登录'); }
                await configure(root, { backend: params.backend, label: params.label || params.backend });
                invalidate(root);
                return { backend: params.backend };
            });
            case 'accounts': return (await vault.list()).map(({ credentials, ...account }) => account);
            case 'account-use': return serial(root, async () => {
                const saved = (await vault.list()).find(account => account.id === params.id);
                if (!saved) { throw new Error('保存的账号不存在'); }
                return remember(root, saved, saved.credentials, saved.id, saved.label);
            });
            case 'login': return serial(root, async () => {
                const cfg = await config(root);
                if (!registry[cfg.backend]) { throw new Error('请先初始化账号工作区'); }
                return remember(root, cfg, params.credentials, cfg.accountId, params.label);
            });
            case 'browser-login': {
                if (browserLogins.has(root)) { throw new Error('此工作区正在等待浏览器登录'); }
                browserLogins.add(root);
                try { return await browserLogin(root, params); }
                finally { browserLogins.delete(root); }
            }
            case 'status': {
                const cfg = await config(root);
                return { backend: cfg.backend || '', label: cfg.label || '', ready: sessions.has(root) };
            }
            case 'account-list': {
                const session = await connect(root);
                if (!session.server.searchProblems) { throw new Error('此平台未提供题库搜索，请按题号打开'); }
                try {
                    const page = await session.server.searchProblems(params.keyword || '', params.page || 1);
                    const records = (await history(root)).filter(record => record.sessionKey === session.sessionKey && record.state === 'completed');
                    page.problems = page.problems.map(problem => {
                        const record = records.find(item => item.problemId === problem.id && (item.contestId || '') === (problem.contestId || '') &&
                            /accepted|已通过|得分|\d+(?:\.\d+)?\s*分/i.test(item.verdict?.result || ''));
                        return record?.verdict ? { ...problem, status: record.verdict.result === 'Accepted' ? '✓ 已AC' : record.verdict.result } : problem;
                    });
                    return { ...page, account: session.account };
                }
                catch (error) { throw new Error(safeMessage(error, session.credentials)); }
            }
            case 'account-open': return openAccount(root, params);
            case 'account-languages': {
                const session = await connect(root);
                return matchLanguages(languageForSource(params.source)?.id || '', session.server.listLanguages?.() || []);
            }
            case 'practice-import': {
                const targets = await collectionTargets(identify(params.url));
                const imported: PracticeProblem[] = [], failed: Array<{ url: string; message: string }> = [];
                for (const target of targets) {
                    try {
                        const problem = await fetchProblem(target);
                        await serial(root, () => store.saveProblem(root, problem));
                        imported.push(problem);
                        notify({ event: 'progress', message: `已导入 ${imported.length}/${targets.length} ${problem.title}` });
                    } catch (error) { failed.push({ url: target.url, message: safeMessage(error) }); }
                }
                return { imported, failed };
            }
            case 'practice-json': {
                const value = JSON.parse(await fs.readFile(params.file, 'utf8'));
                const problems = (Array.isArray(value) ? value : [value]).map(parseManual);
                for (const problem of problems) { await serial(root, () => store.saveProblem(root, problem)); }
                return problems;
            }
            case 'practice-list': return store.listProblems(root);
            case 'practice-remove': return serial(root, () => store.removeProblem(root, params.key));
            case 'practice-open': {
                const problem = await getProblem(root, params);
                const language = params.language || await solutions.readProblemLanguage(root, params.key) || 'cpp';
                return serial(root, async () => {
                    const source = await solutions.ensureSolution(root, params.key, language);
                    await solutions.saveProblemLanguage(root, params.key, language);
                    return { source, problem };
                });
            }
            case 'source-info': {
                const source = path.resolve(params.source);
                const practice = store.readPractice(root, source);
                if (practice) { return { kind: 'practice', key: practice.key }; }
                return (await readJson<Record<string, { key: string; kind: string }>>(path.join(root, '.oj-assistant/emacs-sources.json'), {}))[path.relative(root, source)] || null;
            }
            case 'problem': return getProblem(root, params);
            case 'tests': {
                const problem = await getProblem(root, params);
                if (params.kind !== 'account') { return problem.samples; }
                return (await readJson<{ tests: Sample[] }>(path.join(path.dirname(cacheFile(root, params.key)), 'tests.json'), { tests: problem.samples })).tests;
            }
            case 'tests-save': return serial(root, async () => {
                if (!validSamples(params.tests)) {
                    throw new Error('测试应为包含 input/output 字符串的数组，至多 100 项，每项至多 2 MiB');
                }
                const problem = await getProblem(root, params);
                if (params.kind === 'account') {
                    await writeJson(path.join(path.dirname(cacheFile(root, params.key)), 'tests.json'), { tests: params.tests });
                } else { await store.saveProblem(root, { ...problem, samples: params.tests }, true); }
                return params.tests;
            });
            case 'tools': return checkTools(params.language || 'cpp', runOptions(params));
            case 'run': {
                const source = path.resolve(params.source);
                if (running.has(source)) { throw new Error('此文件正在测试'); }
                const problem = await getProblem(root, params);
                if (problem.functionProblem && !params.driver) { throw new Error('力扣函数题请用带前缀参数的运行命令选择自包含测试驱动'); }
                const tests: Sample[] = await dispatch('tests', params);
                if (!tests.length) { throw new Error('尚无样例，请先编辑测试'); }
                running.add(source);
                try {
                    const results = await runSamples(params.driver ? path.resolve(params.driver) : source, tests, runOptions(params));
                    return results.map((result, index) => ({ ...result, input: tests[index].input, expected: tests[index].output }));
                }
                finally { running.delete(source); }
            }
            case 'history': return history(root);
            case 'submit': {
                const session = await connect(root);
                const problem = await getProblem(root, { ...params, kind: 'account' });
                if (problem.sessionKey !== session.sessionKey) { throw new Error('当前账号与此题缓存不匹配，请用当前账号重新打开题目'); }
                const source = path.resolve(params.source);
                const sourceType = languageForSource(source)?.id;
                const choices = matchLanguages(sourceType || '', session.server.listLanguages?.() || []).choices;
                if (!choices.some(choice => String(choice.value) === String(params.language))) { throw new Error('提交语言与文件类型不匹配'); }
                if (!sourceType || !problem.id) { throw new Error('当前文件或账号题目元数据无效'); }
                const problemId = problem.id;
                // SAFETY: submission backends only read fsPath/path/toString from this URI shim.
                const file = new SourceFile(problemId, problem.contestId, sourceType, await fs.readFile(source, 'utf8'), Uri.file(source) as unknown as Source['uri'], params.language);
                const scope = JSON.stringify([root, session.sessionKey, problem.contestId || '', problem.id]);
                let job!: SubmissionJob;
                await serial(root, async () => {
                    const records = await history(root);
                    const rateLimitKey = submissionAccountKey(session.cfg.backend, session.server.baseUrl || session.cfg.baseUrl, session.account);
                    tracker.restore(records.filter(record => record.sessionKey === session.sessionKey), rateLimitKey);
                    const prior = records.find(record => record.scope === scope && !['completed', 'failed'].includes(record.state));
                    if (prior) { throw new Error('该题有未结束的提交，请从历史继续查询或到原站确认后解除阻止'); }
                    job = tracker.create({ scope, sessionKey: session.sessionKey, backend: session.cfg.backend, account: session.account,
                        problemId, contestId: problem.contestId, relativeFile: path.relative(root, source), language: params.language, rateLimitKey });
                    await fs.mkdir(path.dirname(historyFile(root)), { recursive: true });
                    await writeJson(historyFile(root), [recordOf(job), ...await history(root)].slice(0, 300));
                });
                pendingUploads.add(job.localId);
                try {
                    const sending = tracker.send(job, () => session.server.submit(file), options.uploadTimeout || 30000);
                    job.upload?.then(() => pendingUploads.delete(job.localId), () => pendingUploads.delete(job.localId));
                    await sending;
                }
                catch (error) { job.message = safeMessage(error, session.credentials); }
                // If an upload finishes after its timeout, persist its record ID too.
                if (job.state === 'unknown') { job.upload?.then(() => persist(root, job), () => persist(root, job)).catch(() => {}); }
                await persist(root, job);
                return job.resolver ? poll(root, job, session.credentials) : recordOf(job);
            }
            case 'resume': {
                const session = await connect(root);
                const record = (await history(root)).find(item => item.localId === params.id);
                if (!record) { throw new Error('没有找到该提交'); }
                if (record.sessionKey !== session.sessionKey) { throw new Error('请切换到提交时的账号'); }
                if (record.state === 'completed' || record.state === 'failed') { return record; }
                let job = tracker.jobs.get(record.localId);
                if (!job) {
                    if (!record.recordId || !session.server.resumeSubmission) { throw new Error('平台无法恢复此提交，请在原站查看记录后解除阻止'); }
                    // SAFETY: resume implementations use the same filesystem-only URI surface.
                    const source = new SourceFile(record.problemId, record.contestId, '', '', Uri.file(path.join(root, record.relativeFile)) as unknown as Source['uri'], record.language);
                    job = { ...record, resolver: session.server.resumeSubmission(record.recordId, source) as SubmissionJob['resolver'] };
                    tracker.jobs.set(job.localId, job);
                }
                if (!job.resolver) { throw new Error('上传结果尚未确认，请查看原站记录'); }
                return poll(root, job, session.credentials);
            }
            case 'pause': {
                const record = (await history(root)).find(item => item.localId === params.id);
                if (!record) { throw new Error('没有找到该提交'); }
                const controller = cancellations.get(record.localId);
                if (!controller) { throw new Error('此提交当前未在等待评测'); }
                controller.abort();
                return { paused: true };
            }
            case 'submission-dismiss': return serial(root, async () => {
                const records = await history(root);
                const record = records.find(item => item.localId === params.id);
                const live = tracker.jobs.get(params.id);
                if (pendingUploads.has(params.id) || cancellations.has(params.id)) { throw new Error('该提交仍在上传或等待评测，请稍后处理'); }
                if (!record) { throw new Error('提交不存在'); }
                record.state = 'failed'; record.message = '用户已在原站确认并解除重交阻止';
                if (live) { Object.assign(live, record); }
                await writeJson(historyFile(root), records);
                return record;
            });
            default: throw new Error('未知操作 ' + method);
        }
    }
    return { dispatch, close: async () => { await Promise.allSettled([...activeBrowsers].map(browser => browser.close())); } };
}

export function runEmacsService(): void {
    const output = (value: unknown) => { process.stdout.write(JSON.stringify(value) + '\n'); };
    setEmitter(output);
    // Backend diagnostics must never corrupt the JSON protocol or expose credentials.
    console.log = console.warn = console.error = () => {};
    const service = createService({ emit: output });
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    input.on('line', line => {
        let request: { id: string | number | null; method: string; params?: RequestParams };
        try { request = JSON.parse(line); }
        catch { output({ id: null, error: '无效的 JSON 请求' }); return; }
        service.dispatch(request.method, request.params).then(
            result => output({ id: request.id, result: result === undefined ? null : result }),
            error => output({ id: request.id, error: safeMessage(error) }),
        );
    });
    input.on('close', () => { service.close().finally(() => process.exit(0)); });
}

if (require.main === module) { runEmacsService(); }
