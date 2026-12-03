import * as vscode from 'vscode';
import { accounts } from '../account/session';
import { parseSourceFile } from '../utils/sourceUtils';

/** Compatibility entry point for users who still keep a sibling .in file. */
export default async function openData(editor: vscode.TextEditor): Promise<string | undefined> {
    const source = parseSourceFile(editor.document.uri, accounts.forUri(editor.document.uri)?.config as any, '');
    if (!source) { vscode.window.showWarningMessage('请先打开账号题目的代码文件'); return; }
    let document: vscode.TextDocument;
    try { document = await vscode.workspace.openTextDocument(source.dataInputFile); }
    catch { document = await vscode.workspace.openTextDocument(source.dataInputFile.with({ scheme: 'untitled' })); }
    await vscode.window.showTextDocument(document, { preview: false });
    return source.dataInputFile.fsPath;
}
