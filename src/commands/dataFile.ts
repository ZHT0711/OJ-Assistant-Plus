import * as vscode from 'vscode';
import { accounts } from '../account/session';
import { parseSourceFile } from '../utils/sourceUtils';

/** Legacy launch.json variable: resolve a path without stopping any debugger. */
export default function dataFile(): string {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { return ''; }
    return parseSourceFile(editor.document.uri, accounts.forUri(editor.document.uri)?.config as any, '')?.dataInputFile.fsPath || '';
}
