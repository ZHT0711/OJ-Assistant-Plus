import type { OJ } from '../model/OJ';
import type { Problem, ProblemInfo } from '../model/Problem';

interface CachedProblem { promise: Promise<Problem>; bytes: number; }

/** Bounded statement cache, shared by the statement and local sample loader. */
export class AccountProblemCache {
    private servers = new WeakMap<object, number>();
    private sequence = 0;
    private entries = new Map<string, CachedProblem>();
    private bytes = 0;
    constructor(private readonly limit = 24, private readonly byteLimit = 8 * 1024 * 1024) { }
    get(server: OJ, info: ProblemInfo): Promise<Problem> {
        let id = this.servers.get(server);
        if (id === undefined) { id = ++this.sequence; this.servers.set(server, id); }
        const key = JSON.stringify([id, info.contestId, info.id]);
        const previous = this.entries.get(key);
        if (previous) { this.entries.delete(key); this.entries.set(key, previous); return previous.promise; }
        const entry: CachedProblem = { promise: Promise.resolve().then(() => server.getProblem(info)), bytes: 0 };
        entry.promise = entry.promise.then(problem => {
            if (this.entries.get(key) === entry) {
                try { entry.bytes = JSON.stringify(problem.content).length * 2; }
                catch { this.remove(key); return problem; }
                this.bytes += entry.bytes; this.trim();
            }
            return problem;
        }, error => { if (this.entries.get(key) === entry) { this.remove(key); } throw error; });
        this.entries.set(key, entry); this.trim();
        return entry.promise;
    }
    private remove(key: string): void {
        this.bytes -= this.entries.get(key)?.bytes || 0;
        this.entries.delete(key);
    }
    private trim(): void {
        while (this.entries.size > this.limit || this.bytes > this.byteLimit) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) { break; }
            this.remove(oldest);
        }
    }
    clear(): void { this.entries.clear(); this.bytes = 0; }
}
export const accountProblems = new AccountProblemCache();
