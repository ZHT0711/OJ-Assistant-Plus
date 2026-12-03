/** Opt-in browser timeout smoke test for the shared webLogin command.
 * Uses an isolated profile, never logs in, and verifies actual browser cleanup.
 * npm run smoke:browser -- --browser
 * This is not a VS Code UI or real-account login test.
 */
import * as path from 'path';
import * as os from 'os';
import { promises as fs } from 'fs';
import { strict as assert } from 'assert';
import type * as VSCode from 'vscode';
import type { Browser } from 'puppeteer-core';
import type { ModuleHooks } from './scripts/paths';
import { Uri } from './emacs/vscode';

const Module: typeof import('module') = require('module');
const puppeteer: typeof import('puppeteer-core') = require('puppeteer-core');

class EventEmitter<T> {
    private readonly listeners = new Set<(value: T) => unknown>();
    readonly event = (listener: (value: T) => unknown): VSCode.Disposable => {
        this.listeners.add(listener);
        return { dispose: () => { this.listeners.delete(listener); } };
    };
    fire(value: T): void { for (const listener of this.listeners) { listener(value); } }
    dispose(): void { this.listeners.clear(); }
}

async function main(): Promise<void> {
    if (!process.argv.includes('--browser')) { throw new Error('Browser smoke test requires --browser; no browser was launched'); }
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ojassist-weblogin-'));
    const disposables: VSCode.Disposable[] = [];
    const messages: string[] = [];
    const capture: { browser?: Browser } = {};
    const secrets = new Map<string, string>();
    const secretEvents = new EventEmitter<{ key: string }>();
    const root = Uri.file(workspace);
    const stub = {
        Uri, EventEmitter, ProgressLocation: { Notification: 15 },
        commands: { executeCommand: async () => undefined },
        workspace: { isTrusted: true, workspaceFolders: [{ uri: root }], getWorkspaceFolder: () => ({ uri: root }) },
        window: {
            showErrorMessage: (message: string) => { messages.push(message); console.log('[error]', message); },
            showWarningMessage: (message: string) => { messages.push(message); },
            showInformationMessage: (message: string) => { console.log('[info]', message); },
            withProgress<T>(_options: unknown, task: (progress: VSCode.Progress<{ message?: string }>, token: VSCode.CancellationToken) => Thenable<T>): Thenable<T> {
                return task({ report: value => console.log('[progress]', value.message || '') },
                    { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
            },
        },
    };
    const hooks = Module as typeof Module & ModuleHooks;
    const originalLoad = hooks._load;
    const instrumentedBrowser = { ...puppeteer, launch: async (...args: Parameters<typeof puppeteer.launch>) => {
        capture.browser = await puppeteer.launch(...args);
        return capture.browser;
    } };
    hooks._load = function (request, parent, isMain) {
        if (request === 'vscode') { return stub; }
        if (request === 'puppeteer-core') { return instrumentedBrowser; }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        await fs.writeFile(path.join(workspace, '.ojassistconfig.json'), JSON.stringify({ backend: 'luogu', credentials: {}, webLoginTimeout: 10 }));
        const { accounts }: typeof import('./src/account/session') = require('./src/account/session');
        const webLogin: typeof import('./src/commands/webLogin')['default'] = require('./src/commands/webLogin').default;
        // SAFETY: this command uses only subscriptions, secrets and globalStorageUri from the context.
        accounts.initialize({ subscriptions: disposables, globalStorageUri: Uri.file(path.join(workspace, 'storage')),
            secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); },
                delete: async (key: string) => { secrets.delete(key); }, onDidChange: secretEvents.event },
        } as unknown as VSCode.ExtensionContext);
        // SAFETY: webLogin and account roots only use fsPath/path/toString on this URI.
        await webLogin(root as unknown as VSCode.Uri);
        assert.ok(messages.some(message => /not completed within 10s/.test(message)), JSON.stringify(messages));
        assert.ok(capture.browser, 'No browser was launched');
        assert.equal(capture.browser.connected, false, 'Browser still connected after timeout');
        assert.equal(JSON.parse(await fs.readFile(path.join(workspace, '.ojassistconfig.json'), 'utf8')).credentials.cookies, undefined);
        console.log('PASS: shared command timed out, closed its browser, and saved no credentials');
    } finally {
        hooks._load = originalLoad;
        if (capture.browser?.connected) { await capture.browser.close(); }
        for (const disposable of disposables) { disposable.dispose(); }
        secretEvents.dispose();
        await fs.rm(workspace, { recursive: true, force: true });
    }
}
main().catch(error => { console.error('FAIL:', error); process.exitCode = 1; });
