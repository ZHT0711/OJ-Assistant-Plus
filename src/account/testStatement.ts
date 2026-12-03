import { randomBytes } from 'crypto';
import { escapeHtml as e } from '../practice/problem';
import type { Sample } from '../practice/problem';
import { testEditorScript } from '../webview/testEditor';

export interface TestData { tests: Sample[]; driver?: string; }

export function accountTestsHtml(title: string, source: string, data: TestData, epoch: number, functionProblem: boolean): string {
    const nonce = randomBytes(16).toString('hex');
    const driver = functionProblem ? '<button data-command="driver">选择测试驱动</button>' : '';
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>
    body{font-family:var(--vscode-font-family);padding:16px;line-height:1.6}textarea{display:block;width:100%;box-sizing:border-box;min-height:90px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-family:var(--vscode-editor-font-family);border:1px solid var(--vscode-input-border);padding:8px;resize:vertical}button,summary{margin:4px;padding:7px 12px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;cursor:pointer}.muted{opacity:.7;font-size:12px}section{margin-bottom:20px}.toolbar{display:flex;align-items:center;flex-wrap:wrap}.more{position:relative}.more>div{position:absolute;right:0;min-width:160px;background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);padding:4px;z-index:2}.more button{display:block;width:100%;margin:0;text-align:left;background:transparent;color:var(--vscode-foreground)}summary{list-style:none}
    </style></head><body><h2>${e(title)}</h2><p class="muted">${e(source)}</p><div class="toolbar"><button data-command="run">运行样例</button><button data-command="add">添加测试</button><details class="more"><summary>更多操作</summary><div><button data-command="save">立即保存测试</button>${driver}</div></details></div><p class="muted">编辑后自动保存；本地测试忽略空白差异，不代表线上 AC。${functionProblem ? data.driver ? '<br>测试驱动：' + e(data.driver) : '<br>函数题需要在“更多操作”中选择包含入口和调用逻辑的测试驱动。' : ''}</p>
    ${data.tests.map((test, index) => `<section><h3>测试 ${index + 1}</h3><label>输入<textarea class="input" spellcheck="false">${e(test.input)}</textarea></label><label>预期输出<textarea class="output" spellcheck="false">${e(test.output)}</textarea></label></section>`).join('')}
    <script nonce="${nonce}">${testEditorScript({ epoch, payload: 'tests', rows: 'section' })}</script></body></html>`;
}
