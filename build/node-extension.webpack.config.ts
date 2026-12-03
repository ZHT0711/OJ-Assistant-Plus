import * as path from 'path';
import type { Configuration } from 'webpack';
import { projectRoot } from '../scripts/paths';

const moduleRules: NonNullable<Configuration['module']> = { rules: [{
    test: /\.ts$/, exclude: /node_modules/,
    use: [{ loader: 'ts-loader', options: {
        configFile: path.join(projectRoot, 'tsconfig.tools.json'),
        compilerOptions: { module: 'esnext', moduleResolution: 'node', target: 'es2018' },
    } }],
}] };
const extension: Configuration = {
    name: 'extension', context: projectRoot, target: 'node', mode: 'none',
    entry: { extension: './src/extension.ts', 'compat-runner': './assets/runner.ts' },
    output: { path: path.join(projectRoot, 'dist'), filename: '[name].js',
        libraryTarget: 'commonjs2', chunkFilename: '[name].extension.js', clean: true },
    devtool: 'source-map', externals: { vscode: 'commonjs vscode' },
    resolve: { extensions: ['.ts', '.js'] }, module: moduleRules,
};
// Build after the extension's clean step so the two outputs cannot erase one another.
const emacs: Configuration = {
    name: 'emacs', dependencies: ['extension'], context: projectRoot, target: 'node', mode: 'none',
    entry: { 'emacs-bridge': './emacs/main.ts', 'emacs-vscode': './emacs/vscode.ts' },
    output: { path: path.join(projectRoot, 'dist'), filename: '[name].js',
        libraryTarget: 'commonjs2', chunkFilename: '[name].emacs.js' },
    devtool: 'source-map',
    // Runtime-only substitution: do not alias the TypeScript vscode declarations.
    // Both the CLI and backends must use the same shim instance and event emitter.
    externals: { vscode: 'commonjs ./emacs-vscode.js', './vscode': 'commonjs ./emacs-vscode.js' },
    resolve: { extensions: ['.ts', '.js'] },
    module: moduleRules,
};
module.exports = [extension, emacs];
