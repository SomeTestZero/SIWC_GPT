// Codex V2 collaboration wire format and task-scoped scheduler. The model
// supplies encrypted requests; the client only routes them to named workers.
import {randomUUID} from 'node:crypto';

const ROOT='/root', NS='collaboration';
export const defaults=Object.freeze({parallel:4,depth:2,effort:'auto',rounds:0,timeout:0,budget:256,output:0});
const ranges={parallel:[1,32],depth:[1,8],rounds:[0,10000],timeout:[0,1440],budget:[0,100000],output:[0,128000]};
const ordinary=['low','medium','high','xhigh','max'];
export const isOrdinaryEffort=level=>ordinary.includes(level);

export function policy(value={}) {
    if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('无效协作设置');
    for (const [key,n] of Object.entries(value)) {
        if (key==='effort' && (n==='auto' || isOrdinaryEffort(n))) continue;
        const r=Object.hasOwn(ranges,key) && ranges[key];
        if (!r || !Number.isSafeInteger(n) || n<r[0] || n>r[1] || (key==='output' && n && n<128))
            throw Error('协作设置无效：'+key);
    }
    return {...defaults,...value};
}

// Only ordinary Codex levels are valid worker overrides. "auto" is a local
// preference, and ultra/persistent are not ordinary Responses efforts.
export function workerEfforts(levels) {
    if (!Array.isArray(levels)) return [];
    const offered=new Set(levels.map(item=>typeof item==='string'?item:item?.effort));
    return ordinary.filter(level=>offered.has(level));
}

export function effortFor(options,level) {
    if (options.effort!=='auto') return options.effort;
    if (['minimal','off'].includes(level)) return 'low';
    return isOrdinaryEffort(level)?level:'high';
}

const encrypted={type:'string',encrypted:true};
const name={type:'string',description:'Lowercase letters, digits and underscores, up to 48 characters.'};
const destination={type:'string',description:'Canonical task path returned by spawn_agent.'};
const fn=(name,description,properties,required=Object.keys(properties))=>({type:'function',name,description,strict:false,
    // Codex validates these reserved functions. Optional-only schemas must
    // omit required (not []); timeout_ms is a number on the wire.
    parameters:{type:'object',properties,...(required.length?{required}:{}),additionalProperties:false}});
const send=fn('send_message','Queue a message for an existing agent. Does not start a turn.',{target:destination,message:encrypted});
function spawnTool(choices=[],parentEffort) {
    // The reserved Codex schema accepts an optional string, but rejects an
    // enum even when it contains exactly the catalog values. Check it locally.
    const inherited=isOrdinaryEffort(parentEffort)?' ('+parentEffort+')':'';
    const properties={task_name:name,message:encrypted};
    if (choices.length) properties.reasoning_effort={type:'string',
        description:'Reasoning effort for this task: '+choices.join(', ')+'. Lower favors speed, higher favors depth. '+
            'Omit to inherit the parent effort'+inherited+'.'};
    return fn('spawn_agent','Start an independent worker. Supply a self-contained task and relative paths. Assign distinct files, collect results with wait_agent.',
        properties,['task_name','message']);
}
export const actions=[
    spawnTool(),
    send,
    fn('followup_task','Start another task on an idle worker with its previous context.',{target:destination,message:encrypted}),
    fn('list_agents','List workers and current state.',{path_prefix:{type:'string'}},[]),
    fn('wait_agent','Service pending Pi tool requests and wait for mailbox updates. Answers arrive as agent_message items.',
        {timeout_ms:{type:'number',description:'Milliseconds, 1–120000. Default 60000.'}},[]),
    fn('interrupt_agent','Interrupt a running worker.',{target:destination})
];
export function namespace(options,path=ROOT,effort=options.effort) {
    const canSpawn=path.split('/').length-2<options.depth;
    const scope=options.mode==='dev'?'Active Pi coding tools, shared workspace':'Read-only';
    return {type:'namespace',name:NS,description:`Codex V2. Your path: ${path}. ${scope}. Parallelism ${options.parallel}. `+
        'Use list_agents to find reusable workers; send_message queues mail without starting a turn.',
        tools:canSpawn?actions.map(t=>t.name==='spawn_agent'?spawnTool(options.choices,effort):t):[send]};
}
const taskName=/^[a-z0-9_]{1,48}$/;
const pathName=/^(?:\/root(?:\/[a-z0-9_]{1,48}){0,8}|[a-z0-9_]{1,48})$/;
const wireId=s=>typeof s==='string' && /^[\w-]{1,128}$/.test(s);
const must=ok=>{if (!ok) throw Error('invalid Codex collaboration item');};
const canonical=(path,actor)=>path.startsWith('/')?path:actor+'/'+path;
const clip=text=>text.length>24000?text.slice(0,24000)+'\n[truncated]':text;

export function parseCall(call,choices=[]) {
    must(call.type==='function_call' && call.status==='completed' && wireId(call.id) && call.id.startsWith('fc_') &&
        wireId(call.call_id) && typeof call.arguments==='string' && call.arguments.length<=512*1024);
    const args=JSON.parse(call.arguments);
    must(args && typeof args==='object' && !Array.isArray(args));
    if (call.namespace===NS) {
        const spec=call.name==='spawn_agent'?spawnTool(choices).parameters:actions.find(t=>t.name===call.name)?.parameters;
        must(spec && (spec.required??[]).every(k=>Object.hasOwn(args,k)) && Object.keys(args).every(k=>Object.hasOwn(spec.properties,k)));
        for (const [key,v] of Object.entries(args)) {
            if (key==='timeout_ms') must(Number.isSafeInteger(v) && v>=1);
            else {
                must(typeof v==='string');
                // Reject plaintext in encrypted fields. Never decode, re-encrypt,
                // log or substitute a user message for this opaque value.
                if (key==='message') must(/^gAAAA[A-Za-z0-9_-]{75,}={0,2}$/.test(v));
                else if (key==='reasoning_effort') must(choices.includes(v));
                else must((key==='task_name'?taskName:pathName).test(v));
            }
        }
    }
    return args;
}

export function envelope(kind,author,recipient,payload) {
    const final=kind==='FINAL_ANSWER';
    const content=[{type:'input_text',text:`Message Type: ${kind}\nTask name: ${recipient}\nSender: ${author}\nPayload:\n`+(final?payload:'')}];
    if (!final) content.push({type:'encrypted_content',encrypted_content:payload});
    return {type:'agent_message',author,recipient,content};
}

// Limit simultaneous inferences, not the number of tasks ever started. An
// agent waiting for another agent or for Pi never holds a slot. Idle WS
// connections can be released under contention; history is always replayable.
class Slots {
    active=new Set();
    pending=[];
    sockets=new Set();
    constructor(limit) {this.limit=limit;}
    async turn(w,signal,run) {
        if (this.active.size>=this.limit) {
            w.stage='queued';
            await new Promise((resolve,reject)=>{
                const ready=()=>{signal.removeEventListener('abort',abort);this.active.add(w);resolve();};
                const abort=()=>{this.pending.splice(this.pending.indexOf(ready),1);reject(signal.reason);};
                this.pending.push(ready);signal.addEventListener('abort',abort,{once:true});
            });
        } else this.active.add(w);
        try {
            signal.throwIfAborted();
            if (!this.sockets.has(w) && this.sockets.size>=this.limit) {
                const idle=[...this.sockets].find(x=>!this.active.has(x));
                if (idle) {idle.session.release?.();this.sockets.delete(idle);}
            }
            this.sockets.add(w);w.stage='thinking';
            return await run();
        } finally {
            this.active.delete(w);this.pending.shift()?.();
        }
    }
}

// One mailbox per task tree. Only root wait_agent owns a live Pi tool
// context. Even requests from grandchildren go through that exact context.
export class Mailbox {
    workers=new Map();
    mail=[];
    owners=new Map();
    waiting=new Set();
    requests=0;
    finished=0;
    delivered=0;
    failed=0;
    closed=false;
    constructor(open,tools,execute,changed=()=>{},options=defaults,saved=[]) {
        this.open=open;this.tools=tools;this.execute=execute;this.changed=changed;
        this.options=options;
        this.slots=new Slots(options.parallel);
        for (const w of saved) this.workers.set(w.path,{...w,inbox:[],turns:0,toolCount:0,tokens:0});
    }
    get running() {return [...this.workers.values()].filter(w=>w.state==='running').length;}
    wake() {for (const wake of this.waiting) wake();}
    // Keep only completed, in-memory conversations. Do not retain an API
    // client, Pi context, pending action or callback across user messages.
    close(remember=false) {
        this.closed=true;this.failed+=this.running;
        const saved=[];
        let bytes=0;
        for (const w of this.workers.values()) {
            w.controller?.abort();w.session?.close();
            if (!remember || w.state!=='completed' || (w.parent!==ROOT && !saved.some(x=>x.path===w.parent))) continue;
            const {path,parent,input,sid,ids,state,turns,toolCount,tokens,effort,selection,reported}=w;
            const size=Buffer.byteLength(JSON.stringify(input));
            if (bytes+size>32*1024*1024) continue;
            bytes+=size;
            saved.push({path,parent,input,sid,ids,state,turns,toolCount,tokens,effort,selection,reported});
        }
        this.wake();this.workers.clear();this.mail=[];
        return saved;
    }
    interrupt(path) {
        let count=0;
        for (const w of this.workers.values()) {
            if (w.state==='running' && (w.path===path || w.path.startsWith(path+'/'))) {
                w.controller.abort();count++;
            }
        }
        this.wake();return count;
    }
    send(author,args) {
        let path=canonical(args.target,author);
        // A relative name denotes a child first, otherwise a sibling. Absolute
        // paths, including /root, must always resolve exactly as given.
        if (author!==ROOT && !args.target.startsWith('/') && !this.workers.has(path))
            path=canonical(args.target,this.workers.get(author).parent);
        const inbox=path===ROOT?this.mail:this.workers.get(path)?.inbox;
        if (!inbox || author===path || inbox.length>=64) return {error:'Unknown, self or full mailbox'};
        inbox.push(envelope('MESSAGE',author,path,args.message));this.wake();
        return {queued:true};
    }
    local(w,call,args,signal) {
        return new Promise((resolve,reject)=>{
            const abort=()=>reject(signal.reason);
            signal.addEventListener('abort',abort,{once:true});
            w.stage=call.name;
            w.pending={name:call.name,actor:w.path,args,signal,finish:value=>{
                signal.removeEventListener('abort',abort);resolve(value);
            }};
            this.wake();this.changed();
        });
    }
    async run(w,signal) {
        const collab=namespace(this.options,w.path,w.effort);
        const {rounds,budget}=this.options;
        for (let round=0;!rounds || round<rounds;round++) {
            signal.throwIfAborted();
            let tools;
            const output=await this.slots.turn(w,signal,()=>{
                if (budget && this.requests>=budget) throw Error('budget');
                tools=[collab,...this.tools()];
                this.requests++;w.turns++;
                w.input.push(...w.inbox.splice(0));
                return w.session.turn(w.input,tools,signal);
            });
            signal.throwIfAborted();
            must(output.every(x=>['reasoning','message','function_call'].includes(x?.type)));
            const calls=output.filter(x=>x.type==='function_call');
            if (!calls.length) {
                const last=output.findLast(x=>x.type==='message' && x.role==='assistant' && x.status==='completed' && x.phase!=='commentary');
                const text=last?.content?.filter(c=>c.type==='output_text').map(c=>c.text).join('\n').trim();
                must(text);w.input.push(...output);return clip(text);
            }
            // Validate the entire batch before the first potential side effect.
            const planned=calls.map(call=>{
                must(!w.ids.has(call.call_id));w.ids.add(call.call_id);
                must(call.namespace===NS ? collab.tools.some(t=>t.name===call.name) :
                    call.namespace==null && tools.some(t=>t.type==='function' && t.name===call.name));
                return [call,parseCall(call,this.options.choices)];
            });
            const results=[],mail=[];
            for (const [call,args] of planned) {
                signal.throwIfAborted();w.toolCount++;
                let value;
                if (call.namespace===NS) {
                    w.stage=call.name;
                    const r=await this.dispatch(call.name,args,undefined,signal,w.path);
                    value=JSON.stringify(r.value);
                    if (r.mail) mail.push(...r.mail);
                } else value=await this.local(w,call,args,signal);
                results.push({type:'function_call_output',call_id:call.call_id,output:value});
            }
            w.input.push(...output,...results,...mail);
        }
        throw Error('rounds');
    }
    start(w,message,parent) {
        w.inbox.push(envelope('NEW_TASK',w.parent,w.path,message));
        w.state='running';w.controller=new AbortController();
        w.session??=this.open(w.sid,(usage,reported)=>{
            w.tokens+=(usage?.input_tokens??0)+(usage?.output_tokens??0);
            w.reported=isOrdinaryEffort(reported)?reported:undefined;
        },w.effort);
        const signal=parent?AbortSignal.any([parent,w.controller.signal]):w.controller.signal;
        const timer=this.options.timeout?setTimeout(()=>w.controller.abort(),this.options.timeout*60000):undefined;
        const finish=(state,text)=>{
            clearTimeout(timer);w.pending=undefined;
            if (this.closed) return;
            w.state=state;w.stage=state;
            this.interrupt(w.path);
            if (state==='completed') this.finished++;else this.failed++;
            const inbox=w.parent===ROOT?this.mail:this.workers.get(w.parent)?.inbox;
            inbox?.push(envelope('FINAL_ANSWER',w.path,w.parent,text));
            this.wake();this.changed();
        };
        this.run(w,signal).then(text=>finish('completed',text),error=>{
            if (signal.aborted) finish('interrupted','Worker interrupted or timed out. Check any file changes before continuing.');
            else if (['budget','rounds'].includes(error?.message)) finish('errored','Worker stopped at the configured '+error.message+' limit.');
            else finish('errored','Worker failed: Codex response rejected, unavailable, malformed or over the context limit.');
        });
        this.changed();
    }
    async wait(ctx,signal,timeout=60000,actor=ROOT) {
        const until=Date.now()+Math.min(timeout,120000);
        const root=actor===ROOT,inbox=root?this.mail:this.workers.get(actor).inbox;
        const busy=()=>root?this.running:[...this.workers.values()].some(w=>w.parent===actor && w.state==='running');
        while (!this.closed && !inbox.length && busy() && Date.now()<until) {
            signal?.throwIfAborted();
            const w=root && [...this.workers.values()].find(x=>x.pending);
            if (w) {
                const job=w.pending;w.pending=undefined;
                const combined=signal?AbortSignal.any([signal,job.signal]):job.signal;
                try {
                    combined.throwIfAborted();
                    const result=await this.execute(ctx,job,combined,this.owners);
                    if (result.error) w.toolErrors=(w.toolErrors??0)+1;
                    job.finish(result.text);
                } catch {
                    w.toolErrors=(w.toolErrors??0)+1;
                    job.finish('Tool execution failed or interrupted. Check state before retrying.');
                }
                continue;
            }
            await new Promise(resolve=>{
                const wake=()=>{clearTimeout(timer);signal?.removeEventListener('abort',wake);this.waiting.delete(wake);resolve();};
                const timer=setTimeout(wake,Math.max(0,until-Date.now()));
                this.waiting.add(wake);signal?.addEventListener('abort',wake,{once:true});
            });
        }
        signal?.throwIfAborted();
        const mail=inbox.splice(0);
        const updated=[...new Set(mail.map(x=>x.author))];
        return {mail,value:{timed_out:!mail.length && !!busy(),
            message:updated.length?'Updates: '+updated.join(', '):busy()?'Timed out':'No running workers'}};
    }
    async dispatch(action,args,ctx,signal,actor=ROOT) {
        must(!this.closed);signal?.throwIfAborted();
        if (action==='wait_agent') return this.wait(ctx,signal,args.timeout_ms,actor);
        if (action==='list_agents') return {value:{agents:[...this.workers.values()]
            .filter(w=>!args.path_prefix || w.path.startsWith(canonical(args.path_prefix,actor)))
            .map(w=>({agent_name:w.path,agent_status:w.state}))}};
        if (action==='send_message') return {value:this.send(actor,args)};
        const path=canonical(action==='spawn_agent'?args.task_name:args.target,actor);
        const w=this.workers.get(path);
        if (action==='interrupt_agent') {
            if (!w || (actor!==ROOT && w.parent!==actor)) return {value:{error:'Unknown or unrelated worker'}};
            const previous_status=w.state;
            this.interrupt(path);
            return {value:{previous_status}};
        }
        if (this.options.budget && this.requests>=this.options.budget) return {value:{error:'Child request budget exhausted'}};
        if (action==='spawn_agent') {
            if (w) return {value:{error:'Task already exists. Use followup_task on the idle worker.'}};
            if (actor.split('/').length-2>=this.options.depth || this.workers.size>=64)
                return {value:{error:'Team depth or session capacity reached. Reuse an existing worker.'}};
            const selected=args.reasoning_effort;
            if (selected!==undefined) must(this.options.choices?.includes(selected));
            // Resolve once when spawned. A grandchild inherits its immediate
            // parent's actual selection, not the root or a sibling's level.
            const inherited=actor===ROOT?this.options.effort:this.workers.get(actor).effort;
            const effort=selected??inherited;
            const selection=selected?'模型指定':actor===ROOT && this.options.fixed?'自定义':'跟随父级';
            const child={path,parent:actor,effort,selection,sid:randomUUID(),input:[],ids:new Set(),inbox:[],turns:0,toolCount:0,tokens:0};
            this.workers.set(path,child);this.start(child,args.message,signal);
            return {value:{task_name:path}};
        }
        must(action==='followup_task');
        if (!w || w.parent!==actor || w.state==='running') return {value:{error:'Unknown, unrelated or busy worker'}};
        this.start(w,args.message,signal);return {value:{task_name:w.path}};
    }
}
