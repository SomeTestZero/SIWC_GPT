import {isDeepStrictEqual} from 'node:util';
import {patchTool, PATCH, grammar} from './patch.mjs';
import {isClientClock, target} from './protocol.mjs';

const SEARCH='tool_search';
const id=value=>typeof value==='string' && /^[\w-]{1,128}$/.test(value);
const builtinSearch=t=>t.name===SEARCH && t.exposure==='model-only' && t.sourceInfo?.source==='builtin';
const clientTool={type:SEARCH,execution:'client',
    description:'Discover and load relevant deferred Pi or MCP tools by keyword. Search before calling an undeclared tool. Use one search at a time.',
    parameters:{type:'object',properties:{query:{type:'string'},limit:{type:'integer',minimum:1,maximum:8}},required:['query'],additionalProperties:false}};

// Only the adapter sees these flags. No mutations of models.json, the registry's
// shared model object, other sessions, or the Pi transcript are needed.
export function toolModel(model,additionalTools=true,grammar=true) {
    return {...model,compat:{...model.compat,supportsAdditionalTools:additionalTools,
        supportsOpenAIGrammarTools:grammar,supportsToolSearch:false,
        ...(additionalTools?{supportsMidConvoSystemMessages:true,supportsDeveloperRole:true}:{})}};
}

// Keep the server allowlist in the value, so switching back to client/off
// cannot leave a stale list behind. It is still checked against Pi locally.
export const validSearch=value=>typeof value==='string' &&
    (/^(client|off)$/.test(value) || /^server(?: [\w-]{1,128}){1,32}$/.test(value));

export function toolChange(arg) {
    if (arg==='on' || arg==='off') return {toolSearch:arg==='on'?'client':'off',additionalTools:arg==='on',grammar:arg==='on'};
    const toggle=/^(additional|additionalTools|grammar) (on|off)$/.exec(arg);
    if (toggle) return {[toggle[1]==='grammar'?'grammar':'additionalTools']:toggle[2]==='on'};
    const value=arg.replace(/^search\s+/,'').split(/\s+/).join(' ');
    if (validSearch(value)) return {toolSearch:value};
}

function queryArgs(args) {
    return args && typeof args.query==='string' && args.query.trim() && args.query.length<=512 &&
        Object.keys(args).every(k=>k==='query'||k==='limit') &&
        (args.limit===undefined || (Number.isInteger(args.limit) && args.limit>=1 && args.limit<=8));
}

// Use Pi's actual tool_search implementation for ranking, MCP readiness, CLI
// allowlists and activation. Never promote an arbitrary inactive direct tool.
export class AstraTools {
    mode='off';
    additionalTools=false;
    grammar=false;
    registered=false;
    owned=new Set();
    server=new Set();
    records=new Map();
    constructor(pi, completed) { this.pi=pi; this.completed=completed; }
    get enabled() {return this.mode!=='off' || this.additionalTools || this.grammar;}
    get options() {
        const toolSearch=this.mode==='server'?'server '+[...this.server].join(' '):this.mode;
        return {toolSearch,additionalTools:this.additionalTools,grammar:this.grammar};
    }
    clear() {this.records.clear();}
    disable() {
        this.mode='off';this.additionalTools=false;this.grammar=false;this.clear();this.server.clear();
        if (this.owned.size) this.pi.setActiveTools(this.pi.getActiveTools().filter(n=>!this.owned.has(n)));
        this.owned.clear();
    }
    configure(mode,names=[],additionalTools=true,grammar=true) {
        if (mode==='off' && !additionalTools && !grammar) {this.disable();return;}
        const pi=this.pi, all=pi.getAllTools(), active=pi.getActiveTools();
        if (mode==='client' && !all.some(builtinSearch)) throw Error('需要 Pi 内置 tool_search；请检查 --tools 和已加载扩展。');
        if (mode==='server' && (!names.length || names.length>32 || names.some(n=>!id(n) || !active.includes(n) ||
            !all.some(t=>t.name===n && t.exposure==='direct') || ['curr_time',SEARCH,PATCH].includes(n))))
            throw Error('server 只接受 1–32 个当前已启用的 direct 函数名，空格分隔。');
        if (!['client','server','off'].includes(mode)) throw Error('无效的搜索模式。');
        if (grammar && !this.registered && all.some(t=>t.name===PATCH)) throw Error('已有同名 astra_patch 工具，请先处理冲突。');
        this.disable();
        const before=pi.getActiveTools();
        if (grammar && !this.registered && before.includes('edit')) {
            pi.registerTool(patchTool((key,patch,ctx)=>{
                const available=pi.getActiveTools();
                return this.grammar && target(ctx.model) && available.includes('edit') && available.includes(PATCH) &&
                    this.completed()?.output.some(t=>t.type==='custom_tool_call' && t.status==='completed' &&
                        t.name===PATCH && t.input===patch && `${t.call_id}|${t.id}`===key);
            }));
            this.registered=true;
        }
        const desired=mode==='client'?[SEARCH]:[];
        if (grammar && this.registered && before.includes('edit')) desired.push(PATCH);
        this.owned=new Set(desired.filter(n=>!before.includes(n)));
        pi.setActiveTools([...new Set([...before,...desired])]);
        if (mode==='client' && !pi.getActiveTools().includes(SEARCH)) {
            this.disable();throw Error('Pi 不允许启用 tool_search。');
        }
        this.mode=mode;this.server=new Set(names);
        this.additionalTools=additionalTools;this.grammar=grammar;
    }
    status() {
        const active=this.pi.getActiveTools();
        const patch=this.grammar && active.includes(PATCH) && active.includes('edit');
        return `Astra 原生工具：搜索 ${this.options.toolSearch} · additionalTools=${this.additionalTools} · grammar=${this.grammar} · `+
            `Lark 补丁 ${patch?'开':this.grammar?'关（需允许 edit 和 astra_patch）':'关'}`;
    }
    // The stock Responses adapter handles custom_tool_call, but ignores native
    // tool_search_call. Bridge only a complete, uniquely identified search into
    // Pi's normal tool loop. Never execute anything from the raw event handler.
    message(m,response) {
        if (!this.enabled || !['stop','toolUse'].includes(m.stopReason)) return;
        const locals=m.content.filter(b=>b.type==='toolCall');
        const matched=response?.id && response.id===m.responseId;
        // Do not silently accept an ordinary function of the same name in place
        // of either native protocol. Check the final response before Pi dispatches.
        if (locals.some(b=>(this.mode!=='off' && b.name===SEARCH) || (b.name===PATCH && (!matched || !response.output.some(t=>
            t?.type==='custom_tool_call' && t.status==='completed' && t.name===PATCH &&
            `${t.call_id}|${t.id}`===b.id && t.input===b.arguments.patch)))))
            return {...m,content:[],stopReason:'error',errorMessage:'Astra：原生工具调用未确认，未执行。'};
        if (this.mode!=='client' || !matched) return;
        const calls=response.output.filter(t=>t?.type==='tool_search_call');
        if (!calls.length) return;
        const c=calls[0];
        if (calls.length!==1 || response.output.at(-1)!==c || c.status!=='completed' || c.execution!=='client' ||
            !id(c.call_id) || !id(c.id) || !queryArgs(c.arguments) || m.stopReason!=='stop' ||
            locals.length || response.output.some(t=>!['message','reasoning','tool_search_call'].includes(t?.type)) ||
            this.records.has(c.call_id) || this.records.size>=256 ||
            !this.pi.getActiveTools().includes(SEARCH) || !this.pi.getAllTools().some(builtinSearch))
            return {...m,content:[],stopReason:'error',errorMessage:'Astra：搜索响应无效、重复或超限，未执行工具。'};
        const key=`${c.call_id}|fc_${c.id.slice(0,60)}`;
        const call={id:c.id,type:c.type,execution:c.execution,status:c.status,call_id:c.call_id,arguments:{...c.arguments},
            ...(c.created_by===null || id(c.created_by)?{created_by:c.created_by}:{})};
        this.records.set(c.call_id,{key,call,loaded:[],before:new Set(this.pi.getActiveTools())});
        return {...m,stopReason:'toolUse',content:[...m.content,{type:'toolCall',name:SEARCH,id:key,arguments:{...c.arguments}}]};
    }
    results(results=[]) {
        for (const r of results) {
            if (r.toolName!==SEARCH) continue;
            const item=this.records.get(r.toolCallId.split('|')[0]);
            if (!item?.before || item.key!==r.toolCallId) continue;
            const {before}=item;
            delete item.before;
            if (r.isError || !Array.isArray(r.details?.loaded)) continue;
            const active=this.pi.getActiveTools();
            const eligible=this.pi.getAllTools().filter(t=>['codemode','deferred'].includes(t.exposure));
            item.loaded=r.details.loaded.filter(n=>!before.has(n) && active.includes(n) &&
                eligible.some(t=>t.name===n)).slice(0,item.call.arguments.limit??8);
            for (const name of item.loaded) this.owned.add(name);
        }
    }
    // Pi serializes transcript-anchored tools as developer additional_tools.
    // Promote only the search declaration and explicitly deferred server tools.
    // Other tool additions stay in place, including late registrations.
    /** @param {boolean} [clock] Own curr_time only if registered by this extension. */
    request(p,clock) {
        const active=this.pi.getActiveTools();
        const promoted=new Map();
        let search=false;
        const keep=t=>{
            if (this.mode!=='off' && t.name===SEARCH && t.type==='function') {search=true;return false;}
            if (clock!==undefined && isClientClock(t)) {if (clock) promoted.set(t.name,t);return false;}
            if (t.name===PATCH) {
                if (!this.grammar || !active.includes(PATCH) || !active.includes('edit')) return false;
                if (t.type!=='custom' || t.format?.syntax!=='lark' || t.format.definition!==grammar)
                    throw Error('未收到 Pi 的 Lark 工具声明');
            }
            if (!this.server.has(t.name)) return true;
            if (t.type!=='function' || !active.includes(t.name)) throw Error('托管搜索工具已变更或停用');
            promoted.set(t.name,{...t,defer_loading:true});return false;
        };
        const tools=(p.tools??[]).filter(keep);
        let input=p.input.flatMap(x=>{
            if (x.type!=='additional_tools') return [x];
            const defs=x.tools.filter(keep);
            return defs.length?[{...x,tools:defs}]:[];
        });
        if (this.mode!=='off' && tools.some(t=>t.type===SEARCH)) throw Error('已有工具搜索声明');
        if (this.mode==='client') {
            if (!search || !active.includes(SEARCH) || !this.pi.getAllTools().some(builtinSearch)) throw Error('缺少 Pi 内置搜索工具');
            tools.push(structuredClone(clientTool));
            input=this.replay(input,tools);
        } else if (this.mode==='server') {
            if ([...this.server].some(n=>!promoted.has(n))) throw Error('缺少托管搜索声明');
            tools.push({type:SEARCH,execution:'server'});
        }
        return {...p,input,tools:[...tools,...promoted.values()]};
    }
    replay(input,topLevel) {
        // Convert only our local, paired search turns. A later unrelated tool
        // registration must never become a result for an earlier query.
        const result=input.slice();
        for (let i=0;i<input.length;i++) {
            const x=input[i];
            if (x.type!=='function_call' || x.name!==SEARCH) continue;
            const r=this.records.get(x.call_id);
            if (!r || `${x.call_id}|${x.id}`!==r.key) continue;
            const out=input[i+1];
            if (!isDeepStrictEqual(JSON.parse(x.arguments),r.call.arguments) || out?.type!=='function_call_output' || out.call_id!==x.call_id)
                throw Error('搜索调用与结果不匹配');
            const tools=[];
            // Without additional_tools Pi folds every active definition into the
            // top level. Move only actual matches to the search result instead.
            if (!this.additionalTools) for (const name of r.loaded) {
                const index=topLevel.findIndex(t=>t.name===name && ['function','custom'].includes(t.type));
                if (index>=0) tools.push({...topLevel.splice(index,1)[0],defer_loading:true});
            }
            for (let j=i+2;this.additionalTools && j<input.length && ['developer','system'].includes(input[j].role);j++) {
                const item=input[j];
                if (item.type!=='additional_tools') continue;
                const rest=item.tools.filter(t=>{
                    if (!r.loaded.includes(t.name) || !['function','custom'].includes(t.type)) return true;
                    tools.push({...t,defer_loading:true});return false;
                });
                result[j]=rest.length?{...item,tools:rest}:null;
                break;
            }
            result[i]=r.call;
            result[i+1]={type:'tool_search_output',status:'completed',execution:'client',call_id:x.call_id,tools};
        }
        return result.filter(Boolean);
    }
}
