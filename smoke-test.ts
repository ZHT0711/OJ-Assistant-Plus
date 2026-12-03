/** Live network smoke checks. No credentials or submissions; the optional
 * --auth-probe flag additionally sends deliberately invalid login input.
 * npm run smoke -- --live [--auth-probe]
 */
import './emacs/bridge'; // Installs the editor-independent API for shared backends.
import { backends } from './src/backend';
import axios from 'axios';
import axiosCookieJarSupport from '@3846masa/axios-cookiejar-support';
import { CookieJar } from 'tough-cookie';
import * as cheerio from 'cheerio';

if (!process.argv.includes('--live')) { throw new Error('Live network checks require --live; no requests were sent'); }
console.log('backends:', Object.keys(backends).join(', '));

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: boolean, detail?: string): void {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`);
}

(async () => {
    // 1. Luogu problem detail (anonymous JSON endpoint)
    try {
        const luogu = new backends.luogu({ backend: 'luogu', credentials: {} });
        const problem = await luogu.getProblem({ id: 'P1001', contestId: undefined });
        const ok = /A\+B/.test(problem.content.title)
            && problem.content.sampleInput.length > 0
            && problem.content.desc.includes('<p>');
        check('luogu getProblem(P1001)', ok,
            `title="${problem.content.title}" samples=${problem.content.sampleInput.length} descLen=${problem.content.desc.length}`);
        if (problem.content.sampleInput.length > 0) {
            console.log('       sample#1 input:', JSON.stringify(problem.content.sampleInput[0].slice(0, 40)));
            console.log('       sample#1 output:', JSON.stringify((problem.content.sampleOutput[0] || '').slice(0, 40)));
        }
    } catch (e) {
        check('luogu getProblem(P1001)', false, e.message);
    }

    // 2. LeetCode problem detail (WAF challenge + GraphQL)
    try {
        const lc = new backends.leetcode({ backend: 'leetcode', credentials: {} });
        const problem = await lc.getProblem({ id: 'two-sum', contestId: undefined });
        const ok = /两数之和|Two Sum/.test(problem.content.title)
            && problem.content.sampleInput.length > 0
            && problem.content.sampleInput[0].includes('<pre>');
        check('leetcode getProblem(two-sum)', ok,
            `title="${problem.content.title}" samples=${problem.content.sampleInput.length}`);
        console.log('       sample#1 input:', JSON.stringify((problem.content.sampleInput[0] || '').replace(/<[^>]+>/g, '').slice(0, 60)));
        console.log('       sample#1 output:', JSON.stringify((problem.content.sampleOutput[0] || '').slice(0, 40)));
        console.log('       note:', (problem.content.note || '').replace(/<[^>]+>/g, '').slice(0, 60));
    } catch (e) {
        check('leetcode getProblem(two-sum)', false, e.message);
    }

    // 3. NEU OJ: public problem list API reachable (login needs captcha UI)
    try {
        const resp = await axios.get<{ success?: boolean; data?: unknown[] }>('https://oj.neu.edu.cn/api/problems', { timeout: 120000 });
        const ok = resp.data?.success === true && Array.isArray(resp.data.data) && resp.data.data.length > 0;
        check('neuoj /api/problems reachable', ok, `count=${resp.data?.data?.length}`);
    } catch (e) {
        check('neuoj /api/problems reachable', false, e.message);
    }

    // 4. CSECG auth gate responds as documented
    try {
        let status = 0, body = '';
        try {
            const resp = await axios.post('http://neucsecg.neu.edu.cn/api/assignment', {},
                { validateStatus: () => true, timeout: 15000 });
            status = resp.status; body = JSON.stringify(resp.data);
        } catch (e) { throw e; }
        const ok = status === 401 && /missing token/.test(body);
        check('csecg /api auth gate', ok, `HTTP ${status} ${body.slice(0, 60)}`);
    } catch (e) {
        check('csecg /api auth gate', false, e.message);
    }

    // 5. NEU OJ Livewire login protocol (negative test: wrong captcha -> structured error)
    if (process.argv.includes('--auth-probe')) { try {
        axiosCookieJarSupport(axios);
        const jar = new CookieJar();
        const cfg = { jar, withCredentials: true, headers: { 'User-Agent': 'Mozilla/5.0' } };
        const page = await axios.get<string>('https://oj.neu.edu.cn/login', cfg);
        const $ = cheerio.load(page.data);
        let snapshot: string | null = null;
        $('div[wire\\:snapshot]').each((i, el) => {
            const attr = $(el).attr('wire:snapshot');
            if (attr && attr.includes('login.tab-login')) { snapshot = attr; }
        });
        const csrf = (page.data.match(/data-csrf="([^"]+)"/) || [])[1];
        if (!snapshot || !csrf) { throw new Error('snapshot/csrf missing'); }
        const payload = {
            components: [{
                snapshot,
                updates: { username: '__no_such_user__', password: 'x', captcha: '0000', remember: false },
                calls: [{ path: '', method: 'loginWithPassword', params: [] }],
            }],
        };
        const resp = await axios.post('https://oj.neu.edu.cn/livewire-dfa52f1f/update', payload, {
            jar: cfg.jar,
            withCredentials: true,
            headers: {
                'Content-Type': 'application/json', Accept: 'application/json',
                'X-Livewire': 'true', 'X-CSRF-TOKEN': csrf,
            },
            validateStatus: () => true,
        });
        // The response embeds the component's new snapshot; a structured
        // validation error in memo.errors proves the endpoint processed our
        // updates (a broken protocol would answer 404/419 instead).
        let structuredErrors: Record<string, unknown> | null = null;
        try {
            const comp = (resp.data.components || [])[0];
            const parsed = JSON.parse(comp.snapshot);
            structuredErrors = (parsed.memo && parsed.memo.errors) || null;
        } catch { /* fall through */ }
        const ok = resp.status === 200 && structuredErrors !== null && Object.keys(structuredErrors).length > 0;
        check('neuoj livewire login protocol', ok,
            `HTTP ${resp.status} validationErrors=${JSON.stringify(structuredErrors)}`);
    } catch (e) {
        check('neuoj livewire login protocol', false, e.message);
    } }

    // ---- summary ----
    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
