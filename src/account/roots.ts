import * as path from 'path';
import { existsSync } from 'fs';

export function containsPath(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

/** A nested config owns its files; never search above the opened workspace. */
export function nearestAccountRoot(file: string, workspaceRoot: string): string {
    let directory = path.dirname(file);
    while (containsPath(workspaceRoot, directory)) {
        if (existsSync(path.join(directory, '.ojassistconfig.json'))) { return directory; }
        const parent = path.dirname(directory);
        if (parent === directory) { break; }
        directory = parent;
    }
    return workspaceRoot;
}

/** Bounded hot-path cache; config watchers and explicit reloads invalidate it. */
export class AccountRootResolver {
    private cache = new Map<string, string>();
    constructor(private readonly resolveRoot = nearestAccountRoot, private readonly limit = 512) { }
    resolve(file: string, workspaceRoot: string): string {
        const key = workspaceRoot + '\0' + path.dirname(file);
        const previous = this.cache.get(key);
        if (previous !== undefined) { return previous; }
        const root = this.resolveRoot(file, workspaceRoot);
        if (this.cache.size >= this.limit) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) { this.cache.delete(oldest); }
        }
        this.cache.set(key, root);
        return root;
    }
    invalidate(): void { this.cache.clear(); }
}
