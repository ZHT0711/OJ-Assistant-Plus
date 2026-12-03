import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { escapeHtml as e, PracticeProblem, sanitizeHtml } from './problem';
import { renderLatex } from '../utils/markdown';
import { languages, languageById, PracticeLanguageId } from './languages';
import { testEditorScript } from '../webview/testEditor';

export interface StatementBinding { source: vscode.Uri; root: string; key: string; language: PracticeLanguageId; epoch: number; }

/** Presentation only; persistence and command routing stay in the controller. */
export function statementHtml(problem: PracticeProblem, web: vscode.Webview, extensionUri: vscode.Uri, binding: StatementBinding): string {
    const nonce = randomBytes(18).toString('hex');
    const katex = web.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'assets', 'katex', 'katex.min.css'));
    const samples = problem.samples.map((sample, index) => `<section class="sample"><h3>测试 ${index + 1}</h3><label>输入<textarea class="input" spellcheck="false">${e(sample.input)}</textarea></label><label>预期输出<textarea class="output" spellcheck="false">${e(sample.output)}</textarea></label></section>`).join('');
    const options = languages.map(language => `<option value="${language.id}" ${language.id === binding.language ? 'selected' : ''}>${e(language.label)}</option>`).join('');
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http:; style-src ${web.cspSource} 'unsafe-inline'; font-src ${web.cspSource}; script-src 'nonce-${nonce}';">
    <link rel="stylesheet" href="${katex}"><style>
    body{font-family:var(--vscode-font-family);line-height:1.7;padding:16px;max-width:1000px;margin:auto}h1{font-size:24px}a{color:var(--vscode-textLink-foreground)}img{max-width:100%}pre{overflow:auto;white-space:pre-wrap;background:var(--vscode-textCodeBlock-background);padding:12px}button,summary{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:7px 12px;cursor:pointer;margin:4px}button:hover,summary:hover{background:var(--vscode-button-hoverBackground)}.toolbar{position:sticky;top:0;background:var(--vscode-editor-background);padding:8px 0;border-bottom:1px solid var(--vscode-panel-border);display:flex;align-items:center;flex-wrap:wrap;gap:4px}.muted{opacity:.7;font-size:12px}textarea{display:block;box-sizing:border-box;width:100%;min-height:90px;resize:vertical;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border);font-family:var(--vscode-editor-font-family);padding:8px}.sample{border-top:1px solid var(--vscode-panel-border);padding-bottom:12px}table{border-collapse:collapse}td,th{border:1px solid var(--vscode-panel-border);padding:5px 10px}
    select{background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);border:1px solid var(--vscode-dropdown-border);padding:5px;max-width:220px}.more{position:relative}.more>div{position:absolute;right:0;min-width:170px;background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);padding:4px;z-index:2}.more button{display:block;width:100%;margin:0;text-align:left;background:transparent;color:var(--vscode-foreground)}summary{list-style:none}
    </style></head><body><div class="toolbar"><label>做题语言 <select id="language" aria-label="选择做题语言">${options}</select></label><button data-command="run">运行样例</button><button data-command="submit">复制代码并提交</button><details class="more"><summary>更多操作</summary><div><button data-command="check">检查编译环境</button><button data-command="browser">打开原题网页</button><button data-command="save">立即保存测试</button></div></details></div>
    <p class="muted">${e(problem.platform)} · ${e(languageById(binding.language)!.label)} · 题面已缓存</p><h1>${e(problem.title)}</h1>${renderLatex(sanitizeHtml(problem.statement, problem.url))}
    <h2 id="tests">样例与自定义测试</h2><p class="muted">输入和预期输出自动保存；不同语言保留各自代码，共用测试。对比忽略空白差异，本地结果不代表线上 AC。</p>${samples}<button data-command="add">添加测试</button>
    <script nonce="${nonce}">${testEditorScript({ epoch: binding.epoch, payload: 'samples', rows: '.sample', language: true })}</script></body></html>`;
}
