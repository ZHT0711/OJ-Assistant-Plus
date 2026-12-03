import * as path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';

export type BridgeEvent = { event: string; [field: string]: unknown };
let emit: (value: BridgeEvent) => void = () => undefined;
export function setEmitter(listener: (value: BridgeEvent) => void): void { emit = listener; }

/** Minimal URI and browser escape hatch required by shared platform backends. */
export class Uri {
    readonly fsPath: string;
    readonly path: string;
    constructor(private readonly value: string) {
        this.fsPath = value.startsWith('file:') ? fileURLToPath(value) : value;
        this.path = this.fsPath.replace(/\\/g, '/');
    }
    toString(): string { return this.value; }
    static file(file: string): Uri { return new Uri(pathToFileURL(file).href); }
    static parse(value: string): Uri { return new Uri(value); }
    static joinPath(uri: Uri, ...parts: string[]): Uri { return Uri.file(path.resolve(uri.fsPath, ...parts)); }
}
export const env = { openExternal: async (uri: Uri): Promise<boolean> => { emit({ event: 'open', url: uri.toString() }); return true; } };
export const window = { showInputBox: async (): Promise<never> => { throw new Error('请使用 Emacs 的登录命令或浏览器登录完成验证'); } };
