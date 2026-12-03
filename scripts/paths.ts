import * as path from 'path';

// Emitted scripts live in out-tools/scripts; sources are never run implicitly.
export const projectRoot = path.resolve(__dirname, '../..');

/** Shape of private Node hooks used only by offline VS Code stubs. */
export interface ModuleHooks {
    _load(request: string, parent?: NodeJS.Module, isMain?: boolean): any;
    _resolveFilename(request: string, parent?: NodeJS.Module, isMain?: boolean, options?: { paths?: string[] }): string;
}
