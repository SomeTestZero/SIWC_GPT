// Per-extension transport. Pi's OpenAI adapter still owns prompt conversion, SSE
// parsing, tool calls, usage, diagnostics, callbacks, and its session transcript.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {MODEL} from './protocol.mjs';
import {retryTime} from './native.mjs';

export const UPSTREAM_INTERRUPTED = 'WS 上游响应流已中断';
const encoder = new TextEncoder();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ends = new Set(['response.completed','response.failed','response.incomplete','error']);
const IDLE_MS = 200_000;
const MAX_AGE_MS = 39 * 60_000;
const BACKOFF = [2000,4000,8000];
const MAX_QUEUE = 32 * 1024 * 1024;
// Give the gateway (30 s idle / 15 min absolute) time to report a rejection.
// A local timer expiring is NOT evidence that a create did not execute.
const UPLOAD_IDLE_MS = 45_000;
const UPLOAD_LIMIT_MS = 15 * 60_000 + 15_000;

function progressSize(bytes,total) {
    const [scale,unit]=total>=1e6 ? [1e6,'MB'] : total>=1000 ? [1000,'KB'] : [1,'B'];
    const fmt=n=>(n/scale).toFixed(scale===1 ? 0 : 1);
    return fmt(bytes)+'/'+fmt(total)+' '+unit;
}

// The SDK header deadline is disabled for our WS fetch. Restore the original
// header timeout if "on" actually falls back to HTTP, not during SSE streaming.
async function httpFallback(fetcher,url,init,signal,ms) {
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),ms);
    timer.unref?.();
    try {
        const combined=AbortSignal.any([controller.signal,init?.signal,signal].filter(Boolean));
        return await fetcher(url,{...init,signal:combined});
    } finally { clearTimeout(timer); }
}

// Pi emits the normalized assistant message on the next request. Only remove
// fields with known empty/default wire values. An edit must force a full input.
function outputMatches(expected, actual) {
    if (expected?.type !== actual?.type || !expected?.id || expected.id !== actual.id) return false;
    // Some clients preserve the wire object, including empty logprobs. Others (Pi)
    // rebuild it from content. Exact replay never needs normalization.
    if (isDeepStrictEqual(expected, actual)) return true;
    if (expected.type === 'message') {
        if (expected.role !== 'assistant' || actual.role !== 'assistant' || expected.phase !== actual.phase ||
            !Array.isArray(expected.content) || expected.content.length !== 1 || expected.content[0].type !== 'output_text') return false;
        const {annotations = [], logprobs = [], ...content} = expected.content[0];
        if (annotations?.length || logprobs?.length) return false;
        return isDeepStrictEqual(actual, {type:'message',id:expected.id,role:'assistant',status:'completed',
            ...(expected.phase == null ? {} : {phase:expected.phase}),content:[{...content,annotations:[]}]});
    }
    if (expected.type==='function_call') {
        try {
            return isDeepStrictEqual({...expected,arguments:JSON.stringify(JSON.parse(expected.arguments))}, actual);
        } catch { return false; }
    }
    return isDeepStrictEqual(expected,actual);
}

export function plan(body, last) {
    const {input, stream, background, max_output_tokens, ...settings}=body;
    const signature=digest(settings);
    const mark={signature,length:input.length,hash:digest(input)};
    const full={type:'response.create',...settings,input};
    if (max_output_tokens!==undefined) full.max_output_tokens=max_output_tokens;
    if (last && last.signature===signature && input.length>last.length+last.output.length &&
        digest(input.slice(0,last.length))===last.hash &&
        last.output.every((item,i)=>outputMatches(item,input[last.length+i]))) {
        return {mark,frame:{...full,previous_response_id:last.id,input:input.slice(last.length+last.output.length)}};
    }
    return {mark,frame:full};
}

// A different account cannot resolve server-side files, vector stores or
// containers. Check the full Pi input even if the wire frame was a delta.
function accountBound(body) {
    return (Array.isArray(body.tools) && body.tools.some(t=>['file_search','video_read','code_interpreter'].includes(t?.type))) ||
        body.input.some(item=>item?.file_id || item?.container_id ||
            (Array.isArray(item?.content) && item.content.some(part=>part?.file_id)));
}

// Regeneration is different from resubscribing. Only allow an exact-input
// retry for known text/reasoning streams with no possible hosted execution.
function localRequest(body) {
    const local=tools=>tools===undefined || (Array.isArray(tools) && tools.every(t=>
        t?.type==='function' || t?.type==='custom' || (t?.type==='tool_search' && t.execution==='client')));
    return !accountBound(body) && !body.reasoning?.experimental?.persistent && local(body.tools) &&
        body.input.every(item=>local(item?.tools));
}

function textEvent(e,first) {
    if (first!==(e.type==='response.created') || e.error || e.response?.error) return false;
    switch (e.type) {
        case 'response.created': case 'response.in_progress':
            return e.response?.status==='in_progress' && (!first || (typeof e.response.id==='string' && !!e.response.id)) &&
                (e.response.output===undefined || (Array.isArray(e.response.output) && !e.response.output.length));
        case 'response.output_item.added': case 'response.output_item.done':
            return e.item?.type==='reasoning' || (e.item?.type==='message' && e.item.role==='assistant' &&
                Array.isArray(e.item.content) && e.item.content.every(p=>p?.type==='output_text'));
        case 'response.content_part.added': case 'response.content_part.done':
            return e.part?.type==='output_text';
        default:
            return /^response\.(?:output_text|reasoning_text|reasoning_summary_text)\.(?:delta|done)$/.test(e.type) ||
                /^response\.reasoning_summary_part\.(?:added|done)$/.test(e.type);
    }
}

export function wsOnlyError(message='WS Only：本轮无法使用 WebSocket，未发送 HTTP 推理请求。') {
    return Response.json({error:{type:'siwc_ws_only',message}}, {status:400});
}

function errorResponse(reason) {
    // A deterministic response rather than a fetch exception: the SDK must not
    // retry a possibly executed create as an ordinary network failure.
    return Response.json({error:{type:'siwc_ws_interrupted',message:'WebSocket 中断：'+reason+'。无法确认上游执行结果，未自动重发，请先核对上轮操作。'}}, {status:400});
}

export class Transport {
    constructor(report, Socket=globalThis.WebSocket, {only=false,resume=false,upstreamInterrupt=false,uploadProgress=false}={}) {
        this.report=report;
        this.Socket=Socket;
        this.only=only;
        this.resume=resume;
        this.upstreamInterrupt=resume && upstreamInterrupt;
        this.uploadProgress=resume && uploadProgress;
        this.stats={full:0,delta:0,fallback:0,reconnect:0,resumes:0,retries:0,uploadTimeouts:0,bytes:0,fullBytes:0,input:0,read:0};
        this.disabled=false;
    }
    release(code=1000) {
        clearTimeout(this.expiry);
        const ws=this.socket;
        this.socket=undefined;
        this.last=undefined;
        this.scope=undefined;
        if (ws && ws.readyState<2) {try {ws.close(code);} catch { /* already disconnected */ }}
    }
    dispose() {
        this.disabled=true;
        this.cancel?.();
        this.release();
    }
    async send(url, init, originalFetch, endpoint, signal, idleMs, retryKey='') {
        idleMs ||= 300_000;
        const fallback=()=>{
            if (retryKey) return Response.json({error:{code:'siwc_ws_retry_changed',
                message:'请求或会话条件已改变，未重试原请求。'}},{status:400});
            return this.only ? wsOnlyError() : httpFallback(originalFetch,url,init,signal,idleMs);
        };
        if (init?.signal?.aborted || signal?.aborted) throw new DOMException('Cancelled','AbortError');
        if (this.disabled || !this.Socket || this.busy || init?.method!=='POST' || typeof init.body!=='string'
            || String(url)!==endpoint) return fallback();
        let dest,h,body;
        try {dest=new URL(endpoint);h=new Headers(init.headers);body=JSON.parse(init.body);}
        catch {return fallback();}
        if (dest.pathname!=='/v1/responses' || dest.username || dest.password || dest.search || dest.hash ||
            !['https:','http:'].includes(dest.protocol)) return fallback();
        const auth=h.get('authorization'), sid=h.get('session-id'), route=h.get('x-siwc-upstream');
        if (!auth?.startsWith('Bearer ') || !sid || (route && !['siwc','codex'].includes(route))) return fallback();
        if (body?.model!==MODEL || !body.stream || body.store!==false || !body.prompt_cache_key ||
            !Array.isArray(body.input) || !body.input.length || body.previous_response_id || body.background ||
            ['conversation','stream_id','generate','reasoning_effort','type'].some(k=>k in body)) return fallback();
        const scope=digest([endpoint,auth,sid,route,body.prompt_cache_key]);
        // Fingerprint Pi's full body, not a socket-local delta. Never keep a
        // second transcript or send a retry with edited input or changed scope.
        const fingerprint=()=>createHash('sha256').update(scope).update(init.body).digest('hex');
        if (retryKey && retryKey!==fingerprint()) return fallback();
        const signals=[...new Set([signal,init.signal].filter(Boolean))];
        const safeFallback=()=>{
            this.release();this.disabled=true;this.stats.fallback++;
            this.report('SSE');
            return fallback();
        };
        clearTimeout(this.expiry);
        if (retryKey || this.scope!==scope || this.socket?.readyState!==1 || Date.now()-this.opened>=MAX_AGE_MS) this.release();
        const {mark,frame}=plan(body,this.last);
        let encoded=JSON.stringify(frame);
        let delta=!!frame.previous_response_id;
        const headers={Authorization:auth,'session-id':sid};
        if (route) headers['X-SIWC-Upstream']=route;
        dest.protocol=dest.protocol==='https:'?'wss:':'ws:';
        let ws=this.socket, fresh=!ws;
        this.busy=true;
        return new Promise((resolve,reject)=>{
            let timer,finished=false,sent=false,delivered=false,controller;
            let preparing=false,ticket,resuming=false,received=0,attempts=0,textOnly=this.upstreamInterrupt;
            let uploading=false,uploadTimer,confirmed=0,total=0;
            const resetTimer=(ms,reason)=>{
                clearTimeout(timer);timer=setTimeout(()=>interrupted(reason),ms);timer.unref?.();
            };
            const uploadStatus=()=>{
                const retry=attempts ? ' · 重连 '+attempts+'/'+BACKOFF.length : '';
                this.report((delta?'WS 增量':'WS 全量')+'上传 '+progressSize(confirmed,total)+retry);
                resetTimer(UPLOAD_IDLE_MS,'上传进度超时');
            };
            const detach=(keep,recovering=false)=>{
                clearTimeout(timer);clearTimeout(uploadTimer);uploading=false;
                if (ws) ws.onmessage=ws.onopen=ws.onclose=ws.onerror=null;
                if (keep) {
                    this.expiry=setTimeout(()=>this.release(),IDLE_MS);this.expiry.unref?.();
                    const saved=ws;
                    ws.onclose=()=>{if(this.socket===saved)this.release();};
                } else {
                    // A voluntary timeout while a ticket is live is not an Esc/cancel.
                    this.release(recovering ? 4001 : 1000);ws=undefined;
                }
            };
            const cleanup=keep=>{
                finished=true;this.busy=false;this.cancel=undefined;
                for (const s of signals) s.removeEventListener('abort',abort);
                detach(keep);
            };
            const abort=()=>{
                if (finished) return;
                cleanup(false);
                this.report('WS 已取消');
                const err=new DOMException('Cancelled','AbortError');
                if (delivered) controller.error(err); else reject(err);
            };
            const stop=(reason='协议异常')=>{
                cleanup(false);
                if (!this.only && !this.resume) this.disabled=true;
                this.lastReason=reason;
                this.report('WS 中断：'+reason);
                if (delivered) controller.error(Error(`WS interrupted; not replayed（${reason}）`));
                else resolve(sent ? errorResponse(reason) : wsOnlyError('WebSocket：'+reason+'，未回退 HTTP。'));
            };
            // A lost connection is not a negative acknowledgement. Once sent,
            // only subscribe to the old request; never send another create unless
            // the gateway explicitly confirms that the old one did not execute.
            const reconnect=reason=>{
                this.lastReason=reason;
                if (sent && !ticket) {stop(reason+'，网关不支持断线续收');return;}
                if (attempts>=BACKOFF.length) {stop(reason+'，重连次数已用尽');return;}
                detach(false,sent);
                fresh=true;preparing=false;resuming=sent;
                if (!resuming) {
                    ticket=undefined;
                    if (delta) {delta=false;encoded=JSON.stringify(plan(body).frame);}
                }
                const delay=BACKOFF[attempts++];
                this.stats.reconnect++;
                this.report('WS '+reason+(resuming?' · 续收 ':' · 重连 ')+attempts+'/'+BACKOFF.length);
                timer=setTimeout(connect,delay);
            };
            const interrupted=(reason=uploading?'上传连接中断':'连接中断')=>{
                if (finished) return;
                if (this.only || retryKey || (sent && ticket)) {reconnect(reason);return;}
                if (!sent) {this.lastReason=reason;cleanup(false);resolve(safeFallback());return;}
                stop(reason+'，网关不支持断线续收');
            };
            const submit=(progress=false)=>{
                sent=true;this.last=undefined;
                uploading=progress;confirmed=0;total=Buffer.byteLength(encoded);
                try {ws.send(encoded);} catch {interrupted();return;}
                if (retryKey) this.stats.retries++;
                this.stats[delta?'delta':'full']++;
                this.stats.bytes+=total;this.stats.fullBytes+=Buffer.byteLength(init.body);
                if (uploading) {
                    uploadTimer=setTimeout(()=>interrupted('上传达到总时限'),UPLOAD_LIMIT_MS);
                    uploadTimer.unref?.();
                    uploadStatus();
                } else {
                    this.report(delta?'WS Δ':'WS full');resetTimer(idleMs,'等待首帧超时');
                }
            };
            const start=()=>{
                if (finished) return;
                if (signals.some(s=>s.aborted)) {abort();return;}
                if (!this.resume) {submit();return;}
                preparing=!resuming;
                try {
                    ws.send(JSON.stringify(resuming ? {type:'siwc.ws.resume',id:ticket,offset:received} :
                        {type:'siwc.ws.prepare',upload_progress:this.uploadProgress || undefined}));
                } catch {interrupted();return;}
                resetTimer(resuming ? idleMs : 7000,resuming?'等待续收超时':'准备上传超时');
            };
            const message=event=>{
                if (finished) return;
                let e;
                try {e=JSON.parse(event.data);} catch {stop();return;}
                if (!e || typeof e.type!=='string') {stop();return;}
                if (preparing) {
                    if (e.type!=='siwc.ws.ready' || typeof e.id!=='string' || !/^[0-9a-f]{48}$/.test(e.id)) {
                        stop();return;
                    }
                    preparing=false;ticket=e.id;submit(this.uploadProgress && e.upload_progress===true);return;
                }
                if (e.type==='siwc.ws.upload') {
                    // Receipts never count as delivered output, advance the resume
                    // offset, or grant permission to resend on a lost connection.
                    if (!uploading || !Number.isSafeInteger(e.bytes) || e.bytes<=confirmed || e.bytes>total ||
                        typeof e.complete!=='boolean' || e.complete!==(e.bytes===total)) {
                        stop('上传回执异常');return;
                    }
                    confirmed=e.bytes;
                    if (!e.complete) {uploadStatus();return;}
                    clearTimeout(uploadTimer);uploading=false;
                    this.report((delta?'WS Δ':'WS full')+' · 等待响应');
                    resetTimer(idleMs,'等待上游首帧超时');
                    return;
                }
                if (resuming && delivered && this.upstreamInterrupt && e.type==='siwc.ws.interrupted') {
                    // Only after *all* missing frames, including possible tool calls.
                    // An in-band error lets Pi drain queued text; controller.error()
                    // would discard the tail replayed just before this marker.
                    const eligible=!retryKey && controller.desiredSize>0 && textOnly && localRequest(body);
                    const reason=UPSTREAM_INTERRUPTED+(e.reason==='upstream_timeout'?'（上游读取超时）':'');
                    this.report(reason,eligible ? fingerprint() : undefined);
                    e={type:'error',code:'siwc_ws_interrupted',message:reason};
                }
                if (e.type==='siwc.ws.unknown') {
                    const why=resuming ? this.lastReason+'，' : '';
                    stop(e.reason==='upstream_timeout'?'等待上游首帧超时，结果未知':why+'续收记录不可用，结果未知');return;
                }
                const code=e.error?.code ?? e.response?.error?.code ?? e.code;
                const unavailable=e.type==='siwc.ws.unavailable';
                if (uploading && !unavailable) {stop('缺少上传完成回执');return;}
                const lost=delta && code==='previous_response_not_found' && e.type==='error' && !e.response && !e.response_id;
                if (!delivered && (unavailable || lost ||
                    (e.type==='error' && e.code==='siwc_ws_busy')) && accountBound(body)) {
                    cleanup(false);this.report('WS 账号专属资源，未重发');
                    resolve(Response.json({error:{code:'siwc_ws_bound',message:'本轮引用账号专属资源，未自动重发。'}},
                        {status:400}));return;
                }
                if (sent && !delivered && (unavailable || lost)) {
                    let reason=lost?'增量引用失效':'网关确认未提交';
                    if (unavailable && e.reason==='upload_timeout') {
                        this.stats.uploadTimeouts++;
                        reason=e.cause==='idle'?'上传停滞超时':e.cause==='limit'?'上传达到总时限':
                            e.cause==='age'?'连接到期，上传未完成':'上传超时';
                    }
                    this.lastReason=reason;
                    if (retryKey) {stop('原请求重试未成功：'+reason);return;}
                    if (this.only) {sent=false;reconnect(reason);return;}
                    cleanup(false);
                    if (!fresh && unavailable) resolve(this.send(url,init,originalFetch,endpoint,signal,idleMs));
                    else resolve(safeFallback());
                    return;
                }
                if (!sent || e.type.startsWith('siwc.')) {stop();return;}
                if (e.type==='error' && e.code==='siwc_ws_busy') {
                    // Old gateways also used this code for response.failed. Require
                    // explicit pre-generation confirmation. Only Pi owns retries.
                    if (!retryKey && sent && !delivered && e.status_code===429 && e.retryable===true) {
                        cleanup(false);this.lastReason='上游限流（429）';this.report('WS 429');
                        const at=Math.max(retryTime(e.headers,e),retryTime({},e.error));
                        const retry=at ? {'retry-after-ms':String(Math.max(1,at-Date.now()))} : {};
                        resolve(Response.json({error:{code:'siwc_ws_busy',message:'上游暂时限流，本轮尚未开始。'}},
                            {status:429,headers:retry}));return;
                    }
                    // Never let a status or provider text restart a partial stream.
                    e={type:'error',code:e.code,message:delivered ? '本轮已开始，未自动重发。' :
                        '本轮未自动重发，请检查可用账号或等待额度恢复。'};
                }
                resetTimer(idleMs,'响应流空闲超时');
                if (!delivered) {
                    if (!resuming && this.uploadProgress) this.report(delta?'WS Δ':'WS full');
                    const bodyStream=new ReadableStream({start(c){controller=c;},cancel:abort},new ByteLengthQueuingStrategy({highWaterMark:MAX_QUEUE}));
                    delivered=true;
                    resolve(new Response(bodyStream,{headers:{'content-type':'text/event-stream','x-siwc-transport':delta?'ws-delta':'ws-full'}}));
                }
                if (controller.desiredSize<=0) {stop('接收缓冲区已满');return;}
                textOnly &&= textEvent(e,received===0);
                received++;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
                if (!ends.has(e.type)) return;
                const response=e.response;
                const ok=e.type==='response.completed' && response?.status==='completed' && typeof response.id==='string'
                    && response.id && Array.isArray(response.output) && response.output.length>0;
                if (ok) {
                    if (Buffer.byteLength(JSON.stringify(response.output))<=16*1024*1024)
                        this.last={...mark,id:response.id,output:response.output};
                    const total=response.usage?.input_tokens, cached=response.usage?.input_tokens_details?.cached_tokens;
                    if (Number.isSafeInteger(total) && Number.isSafeInteger(cached) && total>0 && cached>=0 && cached<=total) {
                        this.stats.input+=total;this.stats.read+=cached;
                    }
                }
                if (resuming && ok) {this.stats.resumes++;this.report('WS 已恢复');}
                // A recovery subscriber is read-only, not a continuation socket.
                cleanup(!!ok && !resuming);controller.close();
            };
            const connect=()=>{
                if (finished) return;
                if (signals.some(s=>s.aborted)) {abort();return;}
                if (fresh) {
                    try {ws=new this.Socket(dest.href,{headers});}
                    catch {interrupted();return;}
                    this.socket=ws;this.scope=scope;this.opened=Date.now();
                }
                ws.onclose=ws.onerror=()=>interrupted();
                ws.onmessage=message;
                if (fresh) {ws.onopen=start;resetTimer(7000,'建立连接超时');}
                else start();
            };
            this.cancel=abort;
            for (const s of signals) s.addEventListener('abort',abort,{once:true});
            connect();
        });
    }
}
