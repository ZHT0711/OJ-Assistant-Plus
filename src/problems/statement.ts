import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import type { Problem, ProblemInfo } from '../model/Problem';
import { escapeHtml as e, sanitizeHtml } from '../practice/problem';
import { renderLatex } from '../utils/markdown';
import { problemSamples } from '../account/sampleData';
import { adapterFor } from '../backend/platforms';

type Content = Problem['content'];

export function statementMessage(message: string): string {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{font-family:var(--vscode-font-family);padding:16px;color:var(--vscode-foreground)}</style></head><body><p>${e(message)}</p></body></html>`;
}

export function accountStatementHtml(web: vscode.Webview, css: string, info: ProblemInfo, content: Content, backend: string, seq: number, translated: boolean): string {
    const nonce = randomBytes(18).toString('hex');
    const base = adapterFor(backend)?.webUrl(info) || 'https://example.invalid/';
    const section = (title: string, value: unknown) => value ? `<section><h2>${title}</h2>${renderLatex(sanitizeHtml(String(value), base))}</section>` : '';
    const samples = problemSamples(backend, content).map((sample, index) => `<section><h3>样例 ${index + 1}<button class="sample-copy" data-sample="${index}">复制输入</button><button class="sample-edit" data-sample="${index}">写入 .in</button></h3><pre id="sampleInput-${index}">${e(sample.input)}</pre><h3>预期输出</h3><pre>${e(sample.output)}</pre></section>`).join('');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${web.cspSource} https: http:; style-src ${web.cspSource} 'unsafe-inline'; font-src ${web.cspSource}; script-src 'nonce-${nonce}';"><style>${css}
    body{font-family:var(--vscode-font-family);padding:12px;line-height:1.65}h1{font-size:22px}h2{font-size:18px}h3{font-size:14px}pre{white-space:pre-wrap;overflow:auto;padding:10px;background:var(--vscode-textCodeBlock-background)}pre,code{font-family:var(--vscode-editor-font-family)}button,summary{border:0;background:var(--vscode-button-background);color:var(--vscode-button-foreground);padding:6px 9px;margin:3px;cursor:pointer}.toolbar{display:flex;flex-wrap:wrap;align-items:center;border-bottom:1px solid var(--vscode-panel-border);padding-bottom:8px}.more{position:relative}.more>div{position:absolute;right:0;min-width:140px;background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);padding:4px;z-index:2}.more button{display:block;width:100%;margin:0;text-align:left;background:transparent;color:var(--vscode-foreground)}summary{list-style:none}.sample-copy,.sample-edit{font-size:11px;background:transparent;color:var(--vscode-textLink-foreground)}img{max-width:100%}a{color:var(--vscode-textLink-foreground)}table{border-collapse:collapse}th,td{border:1px solid var(--vscode-panel-border);padding:4px 8px}button:disabled{opacity:.6;cursor:wait}
    </style></head><body><div class="toolbar"><button data-account-command="run">运行样例</button><button data-account-command="submit">提交代码</button><details class="more"><summary>更多操作</summary><div><button data-account-command="browser">打开题目网页</button><button id="translate" data-account-command="translate">${translated ? '还原原文' : '翻译成中文'}</button></div></details></div><h1>${e(String(content.title || info.id))}</h1>
    ${section('题目描述', content.desc)}${section('输入格式', content.input)}${section('输出格式', content.output)}
    <h2>样例<button data-account-command="tests">编辑 / 自定义测试</button></h2>${samples || '<p>未解析到样例，可手动添加测试。</p>'}${section('说明', content.note)}
    <script nonce="${nonce}">const vscode=acquireVsCodeApi();const seq=${seq};
    document.querySelectorAll('[data-account-command]').forEach(button=>button.addEventListener('click',()=>vscode.postMessage({command:button.dataset.accountCommand,seq})));
    document.querySelectorAll('.sample-copy,.sample-edit').forEach(button=>button.addEventListener('click',()=>vscode.postMessage({command:button.classList.contains('sample-copy')?'copy':'edit',seq,text:document.getElementById('sampleInput-'+button.dataset.sample).innerText})));
    window.addEventListener('message',event=>{const message=event.data;if(message?.type==='translationState'&&message.seq===seq){const button=document.getElementById('translate');button.disabled=message.busy;if(message.busy){button.textContent='翻译中…';}}});
    </script></body></html>`;
}
