// Pi-side bridge. Only verified collaboration items can invoke a worker;
// encrypted arguments and mailbox contents are never copied into tool receipts.
import {isDeepStrictEqual} from 'node:util';
import {target} from './protocol.mjs';
import {workerTools,runProjectTool,workerSession} from './worker.mjs';
import {Mailbox,actions,parseCall,namespace,defaults,policy,effortFor,workerEfforts,isOrdinaryEffort} from './team.mjs';

const NS='collaboration', BRIDGE='astra_collaboration';
const generic=['subagent','subagent_models'];
const must=ok=>{if (!ok) throw Error('invalid Codex collaboration item');};

export class CodexAgents {
    registered=false;
    base='';
    preset='readonly';
    choices=[];
    calls=new Map();
    last='';
    saved=[];
    lastList='';
    scope='';
    options={...defaults};
    constructor(pi) {this.pi=pi;}
    get enabled() {return !!this.base;}
    get mode() {return this.preset==='readonly'?'readonly':'dev';}
    get profile() {
        if (this.preset==='on') return '自主开发 · '+(this.choices.length?'按任务选档':'跟随父级');
        return this.mode==='dev'?'自定义开发':'只读';
    }
    configure(value) {this.options=policy(value);}
    useCustomEffort() {
        if (this.preset==='on') {this.preset='dev';this.choices=[];}
    }
    // Older Codex validators can reject a new property of a reserved tool.
    // Only a specific HTTP schema refusal before the first call is evidence;
    // a generic WS rejection, network error or partial response is not.
    rejectEffort(status,message) {
        if (status!==400 || !this.choices.length || !this.box || this.calls.size || this.box.requests ||
            !/Function ['"]collaboration\.spawn_agent['"] is reserved for use by this model and must match the configured schema/i.test(message??'')) return false;
        this.choices=[];this.box.options.choices=[];
        return true;
    }
    settings(level) {
        const s=this.options;
        const effort=this.preset==='on' ? (this.choices.length?'模型选择，未指定跟随父级':'跟随父级') : effortFor(s,level);
        return '并发 '+s.parallel+' · 深度 '+s.depth+' · 子推理 '+effort+
            ' · 超时 '+(s.timeout?s.timeout+'min':'无')+' · 轮次 '+(s.rounds||'不限')+' · 子请求预算 '+(s.budget||'不限')+
            ' · 输出 '+(s.output||'模型默认');
    }
    status(ending=false) {
        const box=this.box;
        if (!box) return this.last;
        const team=[...box.workers.values()];
        const count=k=>team.reduce((total,w)=>total+(w[k]??0),0);
        const cancelled=ending?box.running:0;
        return `运行 ${box.running-cancelled} · 成功 ${box.finished} · 失败/中断 ${box.failed+cancelled} · 已回传 ${box.delivered} · 子请求 ${box.requests}`+
            ` · 工具 ${count('toolCount')}（失败 ${count('toolErrors')}） · ${count('tokens')} tokens`;
    }
    list(ending=false) {
        if (!this.box) return this.lastList || '暂无工作者';
        return [...this.box.workers.values()].map(w=>{
            const stage=ending && w.state==='running'?'interrupted':w.stage??w.state;
            const effort=w.effort+'（'+w.selection+'）'+(w.reported?' · 回报 '+w.reported:'');
            return w.path+' · '+stage+' · '+effort+' · '+w.turns+' 轮 · '+w.toolCount+' 工具 · '+w.tokens+' tokens';
        }).join('\n') || '暂无工作者';
    }
    stop(path) {
        const key=path==='all'?'/root':path.startsWith('/')?path:'/root/'+path;
        return this.box?.interrupt(key)??0;
    }
    allowed(ctx) {return this.enabled && target(ctx.model) && this.base===ctx.model.baseUrl && this.pi.getActiveTools().includes(BRIDGE);}
    /** @param {unknown} [levels] Codex catalog's supported_reasoning_levels. */
    enable(base,preset='dev',levels) {
        must(['on','dev','readonly'].includes(preset));
        const pi=this.pi;
        if (pi.getAllTools().some(t=>actions.some(a=>a.name===t.name) && pi.getActiveTools().includes(t.name)))
            throw Error('协作工具名冲突');
        if (!this.registered) {
            if (pi.getAllTools().some(t=>t.name===BRIDGE)) throw Error('工具名冲突');
            // Internal dispatcher, never offered as an ordinary function or exposed
            // to codemode. Pi still performs its normal authorization and accounting.
            pi.registerTool({name:BRIDGE,label:'Codex V2',exposure:'model-only',defaultActive:false,
                description:'Codex V2 dispatcher',executionMode:'sequential',
                prepareLoadout:()=>({hiddenDeclarations:this.enabled?[BRIDGE,...generic]:[BRIDGE]}),
                parameters:{type:'object',properties:{action:{type:'string'},task_name:{type:'string'},target:{type:'string'},
                    reasoning_effort:{type:'string'},path_prefix:{type:'string'},timeout_ms:{type:'integer'}},required:['action'],additionalProperties:false},
                execute:async(id,args,signal,_update,ctx)=>this.execute(id,args,signal,ctx)});
            this.registered=true;
        }
        this.base=base;this.last='';this.preset=preset;
        this.choices=preset==='on'?workerEfforts(levels):[];
        pi.setActiveTools([...new Set([...pi.getActiveTools(),BRIDGE])]);
        if (!pi.getActiveTools().includes(BRIDGE)) {this.disable();throw Error('Pi 未允许协作工具');}
    }
    disable() {
        this.clear();this.base='';this.preset='readonly';this.choices=[];
        if (this.registered && this.pi.getActiveTools().includes(BRIDGE))
            this.pi.setActiveTools(this.pi.getActiveTools().filter(n=>n!==BRIDGE));
    }
    block(name) {return this.enabled && generic.includes(name);}
    begin(ctx,transport,only,changed,instructions='') {
        this.end(false);
        const scope=JSON.stringify([ctx.cwd,ctx.sessionManager?.getSessionId?.()]);
        if (scope!==this.scope) this.clear();
        this.scope=scope;
        const base=this.base,mode=this.mode;
        const fixed=this.preset!=='on' && this.options.effort!=='auto';
        const effort=effortFor(fixed?this.options:defaults,ctx.thinkingLevel);
        const options={...this.options,mode,effort,fixed,choices:this.choices};
        this.box=new Mailbox(
            (sid,meter,workerEffort)=>workerSession(this.pi,ctx,base,transport,only,
                {sid,meter,instructions,effort:workerEffort,output:options.output}),
            ()=>workerTools(this.pi,mode),
            (toolCtx,job,signal,owners)=>{
                must(this.allowed(toolCtx) && this.mode===mode && this.scope===scope && ctx.cwd===toolCtx.cwd);
                return runProjectTool(this.pi,mode,toolCtx,job,signal,owners);
            },changed,options,this.saved);
        this.saved=[];
    }
    end(remember=false) {
        if (this.box) {
            this.last=this.status(true);
            this.lastList=this.list(true);
            this.saved=this.box.close(remember);this.box=undefined;
            if (this.saved.length) this.lastList+='\n可继续：'+this.saved.map(w=>w.path).join('、');
        }
        this.calls.clear();
    }
    clear() {this.end();this.saved=[];this.last='';this.lastList='';this.scope='';}
    // Bind the Pi tool to the completed upstream item, not to a name from
    // arbitrary text or a partial SSE delta. No opaque argument in Pi history.
    message(m,response) {
        // Count delivery only after an upstream completion for that request,
        // never just because a frame was built or a retry was scheduled.
        if (this.box && response?.id && response.id===m.responseId && ['stop','toolUse'].includes(m.stopReason)) {
            for (const r of this.calls.values()) {
                if (r.projected && !r.accepted) {this.box.delivered+=r.mail.length;r.accepted=true;}
            }
        }
        const calls=m.content.filter(b=>b.type==='toolCall');
        const raw=response?.output?.filter(t=>t?.namespace===NS)??[];
        const relevant=b=>b.namespace===NS || b.name===BRIDGE || actions.some(a=>a.name===b.name);
        if (!raw.length && !calls.some(relevant)) return;
        try {
            must(this.box && response?.id && response.id===m.responseId && m.stopReason==='toolUse' && raw.length &&
                calls.filter(relevant).length===raw.length && this.calls.size+raw.length<=4096);
            const pending=new Map();
            const content=m.content.map(b=>{
                if (b.type!=='toolCall' || !relevant(b)) return b;
                const item=raw.find(t=>`${t.call_id}|${t.id}`===b.id);
                must(item && b.namespace===NS && b.name===item.name && !this.calls.has(item.call_id) && !pending.has(item.call_id));
                const args=parseCall(item,this.box.options.choices);
                must(isDeepStrictEqual(args,b.arguments));
                const {message,...visible}=args;
                const local={type:'toolCall',id:b.id,name:BRIDGE,arguments:{action:b.name,...visible}};
                pending.set(item.call_id,{item,args,local:structuredClone(local)});
                return local;
            });
            for (const [id,r] of pending) this.calls.set(id,r);
            return {...m,content};
        } catch {
            return {...m,content:[],stopReason:'error',errorMessage:'Codex V2：协作调用未确认、重复或超限，未执行。'};
        }
    }
    async execute(id,args,signal,ctx) {
        const r=this.calls.get(id.split('|')[0]);
        if (!this.box || !this.allowed(ctx) || !r || r.used || r.local.id!==id || !isDeepStrictEqual(args,r.local.arguments))
            throw Error('Codex V2：无有效的原生调用。');
        r.used=true;
        const {value,mail}=await this.box.dispatch(r.item.name,r.args,ctx,signal);
        r.result=JSON.stringify(value);r.mail=mail;
        return {content:[{type:'text',text:r.result}],details:{action:r.item.name,updates:mail?.length??0}};
    }
    request(p,{maintenance=false}={}) {
        must(!p.previous_response_id && p.store!==true && !p.background && !p.conversation);
        // Maintenance uses the same redacted history and prefix as the next task,
        // but never opens a mailbox or replays live collaboration items.
        must(maintenance ? !this.box && !this.calls.size : this.box && !this.box.closed);
        const keep=t=>t.name!==BRIDGE && !generic.includes(t.name);
        const tools=(p.tools??[]).filter(keep);
        const seen=new Set(),paired=new Set(),input=[];
        for (const x of p.input) {
            must(x.type!=='agent_message' && x.namespace!==NS);
            if (x.type==='additional_tools') {
                const defs=x.tools.filter(keep);
                if (defs.length) input.push({...x,tools:defs});
                continue;
            }
            const r=this.calls.get(x.call_id);
            if (!r) {input.push(x);continue;}
            if (x.type==='function_call') {
                must(!seen.has(x.call_id) && x.name===BRIDGE && x.id===r.item.id && isDeepStrictEqual(JSON.parse(x.arguments),r.local.arguments));
                seen.add(x.call_id);input.push(r.item);
            } else {
                must(x.type==='function_call_output' && seen.has(x.call_id) && !paired.has(x.call_id));
                if (r.used) must(x.output===r.result);
                paired.add(x.call_id);input.push(x);
                if (r.mail?.length) {input.push(...r.mail);r.projected=true;}
            }
        }
        must(seen.size===paired.size && seen.size===this.calls.size && !tools.some(t=>t.name===NS));
        if (maintenance) return {...p,input,store:false,tools:[]};
        // Resolve inheritance at the request that creates the worker (not
        // necessarily the first request of a long user turn). Pi can change
        // effort mid-conversation via a configuration_update.
        const update=p.input.findLast(x=>x.type==='configuration_update' && x.reasoning?.effort);
        const level=update?.reasoning.effort??p.reasoning_effort??p.reasoning?.effort;
        if (!this.box.options.fixed && isOrdinaryEffort(level)) this.box.options.effort=level;
        // Leave Pi's reasoning, includes and tool choice intact. Only worker
        // requests carry a model-selected effort override.
        return {...p,input,store:false,tools:[...tools,structuredClone(namespace(this.box.options))]};
    }
}
