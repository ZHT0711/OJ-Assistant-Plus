import type { OJ } from '../model/OJ';
import { platformAdapters } from './platforms';

type BackendConstructor = new (config: any) => OJ;

// Keep the synchronous registry API for the Emacs bridge and fixture backends,
// but do not evaluate nine platform implementations when the extension loads.
const loaders: { [key: string]: () => BackendConstructor } = {
    fjutacm: () => require('./fjutacm/FJUTACMOJ').FJUTACMOJ,
    codeforces: () => require('./codeforces/CodeforcesOJ').CodeforcesOJ,
    neuoj: () => require('./neuoj/NEUOJ').NEUOJ,
    csecg: () => require('./csecg/CSECG').CSECG,
    luogu: () => require('./luogu/LuoguOJ').LuoguOJ,
    leetcode: () => require('./leetcode/LeetCodeOJ').LeetCodeOJ,
    hnuacm: () => require('./hnuacm/HNUACMOJ').HNUACMOJ,
    hnucg: () => require('./hnucg/HNUCG').HNUCG,
    hdoj: () => require('./hdoj/HDOJ').HDOJ,
};

export const backends: { [key: string]: BackendConstructor } = {};
for (const adapter of platformAdapters) {
    const load = loaders[adapter.id];
    if (!load) { continue; }
    let implementation: BackendConstructor | undefined;
    Object.defineProperty(backends, adapter.id, {
        enumerable: true,
        configurable: true,
        get: () => implementation || (implementation = load()),
        set: value => { implementation = value; },
    });
    for (const alias of adapter.aliases) {
        Object.defineProperty(backends, alias, {
            enumerable: true,
            configurable: true,
            get: () => backends[adapter.id],
            set: value => { backends[adapter.id] = value; },
        });
    }
}

export { adapterFor, platformAdapters } from './platforms';
export type { LoginSpec, PlatformAdapter } from './platforms';
