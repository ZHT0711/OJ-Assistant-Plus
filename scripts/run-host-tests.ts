import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from 'vscode-test';
import { projectRoot } from './paths';

// Each suite runs in a fresh Extension Development Host, never the user's profile.
async function main(): Promise<void> {
    const project = projectRoot;
    const extension = process.env.OJ_EXTENSION_PATH ? path.resolve(process.env.OJ_EXTENSION_PATH) : project;
    const tests = process.env.OJ_HOST_TEST_PATH ? path.resolve(process.env.OJ_HOST_TEST_PATH) : path.join(project, 'out', 'test');
    const requested = process.argv[2] || 'all';
    const suites = requested === 'all' ? ['practice', 'account'] : [requested];
    if (suites.some(suite => !['practice', 'account'].includes(suite))) {
        throw new Error('Usage: node out-tools/scripts/run-host-tests.js [all|practice|account]');
    }
    for (const suite of suites) {
        const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-host-' + suite + '-'));
        const folders = [path.join(temp, 'one'), path.join(temp, 'two')];
        for (const folder of folders) { await fs.mkdir(folder); }
        const workspace = path.join(temp, 'tests.code-workspace');
        await fs.writeFile(workspace, JSON.stringify({ folders: folders.map(folder => ({ path: folder })), settings: { 'security.workspace.trust.enabled': false } }));
        console.log('Host suite:', suite, 'Artifacts:', temp);
        const result = await runTests({
            vscodeExecutablePath: process.env.OJ_VSCODE_PATH || undefined,
            extensionDevelopmentPath: extension,
            extensionTestsPath: path.join(tests, suite + 'Host.js'),
            extensionTestsEnv: { ELECTRON_RUN_AS_NODE: undefined },
            launchArgs: [workspace, '--user-data-dir=' + path.join(temp, 'profile'), '--extensions-dir=' + path.join(temp, 'extensions'),
                '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--new-window'],
        });
        if (result !== 0) { throw new Error(suite + ' host failed: ' + result); }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
