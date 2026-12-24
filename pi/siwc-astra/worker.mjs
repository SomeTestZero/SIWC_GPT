// One independent Responses conversation per Codex worker. No CLI, parent
// transcript, shared previous_response_id, or generic subagent fallback.
import {randomUUID} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {Capture,MODEL,PROVIDER,target} from './protocol.mjs';
import {Transport} from './transport.mjs';

const MAX_BYTES=16*1024*1024;
const development=new Set(['read','ls','find','grep','edit','write','bash','powershell']);
const shells=new Set(['bash','powershell']);
const modifies=new Set(['edit','write']);
const denied='Tool unavailable or denied by workspace or Pi permissions.';

// Intersect the profile with the actual Pi loadout, including --tools. Never
// expose arbitrary extension tools with matching names, or a larger schema.
export function workerTools(pi,mode) {
    const active=new Set(pi.getActiveTools());
    return pi.getAllTools().filter(t=>active.has(t.name) && t.sourceInfo?.source==='builtin' &&
        (mode==='dev'?development.has(t.name):t.name==='read') && t.parameters?.type==='object')
        .map(t=>({type:'function',name:t.name,strict:false,description:t.description??t.name,
            parameters:JSON.parse(JSON.stringify(t.parameters))}));
}

// Pi expands ~, @ and several Unicode spaces. Reject those spellings, links,
// devices and alternate streams, including a dangling link on a new write path.
async function projectPath(cwd,raw,name) {
    if (!raw || typeof raw!=='string' || raw.length>4096 || isAbsolute(raw) || /^[@~]/.test(raw) ||
        /[:*?"<>|\x00-\x1f]|[^\S ]/u.test(raw)) return;
    const parts=raw.split(/[\\/]/).filter(x=>x && x!=='.');
    const search=['find','ls','grep'].includes(name);
    if (!parts.length && !search) return;
    let full=await realpath(cwd);
    for (const [i,part] of parts.entries()) {
        if (part.trim()!==part || part.endsWith('.') ||
            /^(?:\.git|\.pi|\.env|credentials\.json|auth\.json|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|\.(pem|key)$/i.test(part)) return;
        full=join(full,part);
        const st=await lstat(full).catch(e=>{if (name!=='write' || e.code!=='ENOENT') throw e;});
        if (!st) continue;
        if (st.isSymbolicLink()) return;
        if (i<parts.length-1 ? !st.isDirectory() : !(st.isFile() || (search && st.isDirectory()))) return;
        if (i===parts.length-1 && modifies.has(name) && st.nlink!==1) return;
    }
    return parts.join('/') || '.';
}

// Always run in the current Pi tool scope. Validation, tool_call/tool_result,
// approvals, the editor's mutation queue and cancellation remain Pi's.
export async function runProjectTool(pi,mode,ctx,job,signal,owners) {
    const {name,actor}=job,args={...job.args};
    const allowed=()=>!signal.aborted && workerTools(pi,mode).some(t=>t.name===name);
    if (!allowed()) return {error:true,text:denied};
    let key;
    if (!shells.has(name)) {
        const path=await projectPath(ctx.cwd,args.path??'.',name).catch(()=>undefined);
        if (!path || !allowed()) return {error:true,text:denied};
        args.path=path;
        if (modifies.has(name)) {
            key=process.platform==='linux'?path:path.toLowerCase();
            const owner=owners.get(key);
            if (owner && owner!==actor) return {error:true,text:'Another worker owns this file: '+owner};
        }
    }
    // No spawn(), no filesystem writes and no fallback around a denied tool.
    // A shell has the same OS access as the parent's shell, not a sandbox.
    const {result,isError}=await ctx.executeTool(name,args,{signal});
    if (key && !isError) owners.set(key,actor);
    const text=result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
    if (isError && name==='read') return {error:true,text:denied};
    return {error:!!isError,text:(isError?'Error: ':'')+(text.length>60000?text.slice(0,60000)+'\n[truncated]':text || '(no text output)')};
}

// The gateway emits one JSON data line per event over both transports. Never
// execute a partial tool call or trust an HTTP 200 without a completed turn.
export async function completedTurn(response,signal) {
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel();throw Error('worker response rejected');
    }
    const capture=new Capture(), decoder=new TextDecoder();
    let pending='',bytes=0,started;
    for await (const chunk of response.body) {
        signal.throwIfAborted();
        if ((bytes+=chunk.byteLength)>MAX_BYTES) throw Error('worker stream too large');
        const lines=(pending+decoder.decode(chunk,{stream:true})).split('\n');
        pending=lines.pop();
        for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data=line.slice(5).trim();
            if (data==='[DONE]') throw Error('missing terminal');
            const ev=JSON.parse(data);
            if (ev.type==='response.created') {
                if (started || !ev.response?.id) throw Error('invalid response id');
                started=ev.response.id;
            }
            if (['error','response.failed','response.incomplete'].includes(ev.type)) throw Error('worker failed');
            capture.receive(ev);
            if (ev.type==='response.completed') {
                if (!started || capture.complete?.id!==started || !capture.complete.output.length || ev.response.error)
                    throw Error('invalid terminal');
                return {output:capture.complete.output,usage:ev.response.usage,effort:ev.response.reasoning?.effort};
            }
        }
    }
    throw Error('interrupted response');
}

function recordUsage(pi,u) {
    if (!Number.isSafeInteger(u?.input_tokens) || !Number.isSafeInteger(u?.output_tokens) || u.output_tokens<0) return;
    const cached=u.input_tokens_details?.cached_tokens??0;
    if (!Number.isSafeInteger(cached) || cached<0 || cached>u.input_tokens) return;
    pi.appendUsage({kind:'subagent',note:'Codex V2',provider:PROVIDER,model:MODEL,usage:{
        input:u.input_tokens-cached,output:u.output_tokens,cacheRead:cached,cacheWrite:0,
        totalTokens:u.input_tokens+u.output_tokens,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
}

export function workerSession(pi,ctx,base,transport,only,options={}) {
    const {sid=randomUUID(),effort='high',output=0,instructions='',meter}=options;
    const endpoint=base.replace(/\/$/,'')+'/responses';
    // A child must never reuse the parent's socket, credentials from another
    // provider, or an HTTP fallback when the user requires WS Only.
    const socket=transport && !transport.disabled ? new Transport(()=>{},globalThis.WebSocket,{
        only:true,resume:transport.resume,uploadProgress:transport.uploadProgress}) : undefined;
    return {
        release:()=>socket?.release(),
        close:()=>socket?.dispose(),
        async turn(input,tools,signal) {
            if (only && !socket) throw Error('WS Only unavailable');
            const model=ctx.model;
            if (!target(model) || model.baseUrl!==base) throw Error('worker scope changed');
            const auth=await ctx.modelRegistry.getApiKeyAndHeaders(model);
            if (!auth.ok || !auth.apiKey || (auth.baseUrl && new URL(auth.baseUrl).href!==new URL(base).href))
                throw Error('gateway authorization unavailable');
            signal.throwIfAborted();
            const body=JSON.stringify({model:MODEL,store:false,stream:true,prompt_cache_key:sid,instructions,
                reasoning:{effort},...(output?{max_output_tokens:output}:{}),include:['reasoning.encrypted_content'],input,tools});
            if (Buffer.byteLength(body)>MAX_BYTES) throw Error('worker context limit');
            const init={method:'POST',redirect:'error',signal,body,headers:{Authorization:'Bearer '+auth.apiKey,
                'Content-Type':'application/json',Accept:'text/event-stream','session-id':sid,'X-SIWC-Upstream':'codex'}};
            const response=socket ? await socket.send(endpoint,init,fetch,endpoint,signal,120000) : await fetch(endpoint,init);
            const turn=await completedTurn(response,signal);
            signal.throwIfAborted();
            recordUsage(pi,turn.usage);
            meter?.(turn.usage,turn.effort);
            return turn.output;
        }
    };
}
