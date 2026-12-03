// Isolated cold module-load benchmark; this does not measure a real VS Code UI.
import * as path from 'path';
import { performance } from 'perf_hooks';
import { spawnSync } from 'child_process';
const Module: typeof import('module') = require('module');
import { projectRoot, ModuleHooks } from './paths';

interface Measurement {
    milliseconds: number; rssBytes: number; modules: number;
    registeredBeforeActivation: number; browserModules: number; platformModules: number;
}
const target = path.resolve(projectRoot, process.argv[2] || 'out/extension.js');
const sourceEntry = path.join(projectRoot, 'out', 'extension.js');
const bundledEntry = path.join(projectRoot, 'dist', 'extension.js');
if (target !== sourceEntry && target !== bundledEntry) { throw new Error('Benchmark target must be out/extension.js or dist/extension.js'); }
const hooks = Module as typeof Module & ModuleHooks;

if (process.argv.includes('--sample')) {
    let commands = 0;
    class EventEmitter {
        readonly event = () => ({ dispose() {} });
        fire(): void {}
        dispose(): void {}
    }
    const vscode = { EventEmitter, commands: {
        registerCommand() { commands++; return { dispose() {} }; },
        registerTextEditorCommand() { commands++; return { dispose() {} }; },
    } };
    const originalLoad = hooks._load;
    hooks._load = function (name, parent, isMain) {
        return name === 'vscode' ? vscode : originalLoad.call(this, name, parent, isMain);
    };
    const memory = process.memoryUsage().rss;
    const start = performance.now();
    if (target === sourceEntry) { require('../../out/extension.js'); }
    else { require('../../dist/extension.js'); }
    const files = Object.keys(require.cache);
    const measurement: Measurement = {
        milliseconds: performance.now() - start,
        rssBytes: process.memoryUsage().rss - memory,
        modules: files.length,
        registeredBeforeActivation: commands,
        browserModules: files.filter(file => /[\\/]puppeteer(?:-core)?[\\/]/.test(file)).length,
        platformModules: files.filter(file => /[\\/]backend[\\/][^\\/]+[\\/](?:.+OJ|CSECG|HNUCG)\.js$/.test(file)).length,
    };
    console.log(JSON.stringify(measurement));
} else {
    const samples: Measurement[] = [];
    for (let i = 0; i < 7; i++) {
        const result = spawnSync(process.execPath, [__filename, target, '--sample'], { encoding: 'utf8', timeout: 30000 });
        if (result.status !== 0) { throw new Error(result.stderr || result.stdout || 'Benchmark child failed'); }
        const lastLine = result.stdout.trim().split('\n').pop();
        if (!lastLine) { throw new Error('Benchmark child returned no measurement'); }
        samples.push(JSON.parse(lastLine) as Measurement);
    }
    const median = (field: keyof Measurement): number => [...samples].sort((a, b) => a[field] - b[field])[Math.floor(samples.length / 2)][field];
    console.log(JSON.stringify({
        target: path.relative(projectRoot, target), node: process.version, samples: samples.length,
        medianMilliseconds: Number(median('milliseconds').toFixed(2)), medianRssBytes: median('rssBytes'),
        modules: median('modules'), registeredBeforeActivation: median('registeredBeforeActivation'),
        browserModules: median('browserModules'), platformModules: median('platformModules'), measurements: samples,
    }, null, 2));
}
