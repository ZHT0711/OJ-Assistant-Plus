interface TestEditorOptions {
    epoch: number;
    payload: 'samples' | 'tests';
    rows: string;
    language?: boolean;
}

/** Shared browser client: collect the full test set only on idle or an action. */
export function testEditorScript(options: TestEditorOptions): string {
    return `const vscode=acquireVsCodeApi();const epoch=${options.epoch};
    let timer;let dirty=false;let composing=false;
    function collect(){return Array.from(document.querySelectorAll(${JSON.stringify(options.rows)})).map(row=>({input:row.querySelector('.input').value,output:row.querySelector('.output').value}));}
    function post(command,data){vscode.postMessage({command,epoch,${options.payload}:data${options.language ? ",language:document.getElementById('language').value" : ''}});}
    function stopTimer(){clearTimeout(timer);timer=undefined;}
    function flush(){stopTimer();if(dirty){dirty=false;post('autosave',collect());}}
    function send(command){stopTimer();const data=collect();if(['submit','browser','check'].includes(command)){if(dirty){post('autosave',data);}post(command);}else{post(command,data);}dirty=false;}
    function schedule(){dirty=true;stopTimer();if(!composing){timer=setTimeout(flush,250);}}
    document.querySelectorAll('textarea').forEach(input=>{input.addEventListener('input',schedule);input.addEventListener('change',flush);input.addEventListener('compositionstart',()=>{composing=true;stopTimer();});input.addEventListener('compositionend',()=>{composing=false;schedule();});});
    document.querySelectorAll('button[data-command]').forEach(button=>button.addEventListener('click',()=>send(button.dataset.command)));
    ${options.language ? "document.getElementById('language').addEventListener('change',()=>send('language'));" : ''}
    window.addEventListener('blur',flush);window.addEventListener('pagehide',flush);
    document.addEventListener('visibilitychange',()=>{if(document.hidden){flush();}});
    window.addEventListener('message',event=>{const message=event.data;if(message?.type==='flushTestEdits'&&message.epoch===epoch){flush();vscode.postMessage({command:'flushed',epoch,requestId:message.requestId});}});`;
}

interface FlushMessage { type: 'flushTestEdits'; epoch: number; requestId: number; }

/** Synchronize pending browser edits before a command changes or runs a page. */
export class TestEditBarrier {
    private sequence = 0;
    private pending?: { epoch: number; requestId: number; promise: Promise<void>; finish: () => void };
    constructor(private readonly send: (message: FlushMessage) => PromiseLike<boolean>, private readonly timeout = 250) { }
    flush(epoch: number): Promise<void> {
        if (this.pending?.epoch === epoch) { return this.pending.promise; }
        this.pending?.finish();
        const requestId = ++this.sequence;
        let finish!: () => void;
        const promise = new Promise<void>(resolve => {
            const timer = setTimeout(() => finish(), this.timeout);
            finish = () => { clearTimeout(timer); if (this.pending?.requestId === requestId) { this.pending = undefined; } resolve(); };
        });
        this.pending = { epoch, requestId, promise, finish };
        try { Promise.resolve(this.send({ type: 'flushTestEdits', epoch, requestId })).then(sent => { if (!sent) { finish(); } }, finish); }
        catch { finish(); }
        return promise;
    }
    receive(message: any): boolean {
        if (message?.command !== 'flushed') { return false; }
        if (this.pending && message.epoch === this.pending.epoch && message.requestId === this.pending.requestId) { this.pending.finish(); }
        return true;
    }
    dispose(): void { this.pending?.finish(); }
}
