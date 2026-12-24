import test from 'node:test';
import assert from 'node:assert/strict';
import {Transport,plan} from '../siwc-astra/transport.mjs';
import {MODEL} from '../siwc-astra/protocol.mjs';

const url='http://127.0.0.1:1/v1/responses';
const msg={role:'user',content:'hello'};
const base={model:MODEL,input:[msg],prompt_cache_key:'session',stream:true,store:false,reasoning:{effort:'max'},tools:[]};
const output={type:'message',role:'assistant',id:'msg_1',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'ok',annotations:[]}]};
const done={type:'response.completed',response:{id:'resp_1',status:'completed',output:[output],usage:{input_tokens:2000,input_tokens_details:{cached_tokens:1920}}}};
const follow={...base,input:[msg,output,{role:'user',content:'next'}]};

function fixture(settings) {
    const calls=[], fallback=[], labels=[], connections=[], retryKeys=[];
    class Mock {
        constructor(endpoint,options) {
            this.readyState=0;this.options=options;connections.push(this);
            queueMicrotask(()=>{if(this.readyState===0){this.readyState=1;this.onopen?.();}});
        }
        send(text){calls.push(JSON.parse(text));}
        emit(data){this.onmessage?.({data:JSON.stringify(data)});}
        close(){this.readyState=3;this.onclose?.();}
    }
    const tr=new Transport((x,key)=>{labels.push(x);if (key) retryKeys.push(key);},Mock,settings);
    const request=(body,extra={},signal,retryKey)=>tr.send(url,{method:'POST',body:JSON.stringify(body),headers:{authorization:'Bearer test','session-id':'session',...extra}},
        async(u,init)=>{fallback.push(JSON.parse(init.body));return new Response('http');},url,signal,undefined,retryKey);
    return {tr,request,calls,connections,fallback,labels,retryKeys};
}

test('only exact input lineage, matching settings, complete reply and new items get a delta',()=>{
    const first=plan(base),last={...first.mark,id:'resp_1',output:[output]};
    const next=plan(follow,last);
    assert.deepEqual(next.frame.input,follow.input.slice(-1));assert.equal(next.frame.previous_response_id,'resp_1');
    assert(!('stream' in next.frame));assert.equal(next.frame.store,false);
    for (const patch of [{input:follow.input.slice(0,-1)}, {reasoning:{effort:'low'}}, {tools:[{type:'web_search'}]},
        {input:[{...msg,content:'edited'},output,msg]}, {input:[msg,{...output,phase:'commentary'},msg]},
        {input:[msg,{...output,id:'foreign'},msg]}, {input:[msg,{...output,content:[]},msg]}, {input:[msg,msg]}]) {
        assert.equal(plan({...follow,...patch},last).frame.previous_response_id,undefined);
    }
});

test('SIWC raw history and Pi-normalized output both qualify without accepting edited text',()=>{
    const raw={...output,content:[{...output.content[0],logprobs:[]}]};
    const last={...plan(base).mark,id:'resp_1',output:[raw]};
    for (const item of [raw,output]) {
        const result=plan({...follow,input:[msg,item,msg]},last);
        assert.equal(result.frame.previous_response_id,'resp_1');
        assert.deepEqual(result.frame.input,[msg]);
    }
    const changed={...raw,content:[{...raw.content[0],text:'edited'}]};
    assert.equal(plan({...follow,input:[msg,changed,msg]},last).frame.previous_response_id,undefined);
});

test('key, route, or authorization changes discard the connection, and cache stats reflect wire usage',async()=>{
    const f=fixture();
    for(const [n,extra] of [{},{},{'session-id':'another'},{authorization:'Bearer changed'},{'x-siwc-upstream':'siwc'}].entries()) {
        const p=f.request(n?follow:base,extra);await Promise.resolve();
        f.connections.at(-1).emit(done);const res=await p;assert.equal(res.status,200);assert.match(await res.text(),/response.completed/);
    }
    assert.equal(f.connections.length,4);assert.equal(f.tr.stats.delta,1);assert.equal(f.tr.stats.full,4);
    assert.equal(f.tr.stats.input,10000);assert.equal(f.tr.stats.read,9600);assert.deepEqual(f.fallback,[]);f.tr.dispose();
});

test('explicit lost reference replays only original full request over HTTP once before any output',async()=>{
    const f=fixture();let p=f.request(base);await Promise.resolve();const ws=f.connections[0];ws.emit(done);await (await p).text();
    p=f.request(follow);ws.emit({type:'error',code:'previous_response_not_found'});
    assert.equal(await (await p).text(),'http');assert.deepEqual(f.fallback,[follow]);assert.equal(f.tr.stats.fallback,1);
    assert.equal(ws.readyState,3);assert(f.tr.disabled);
});

test('only Pi retries first-frame throttles, with a fresh full request then deltas again',async()=>{
    const f=fixture();let p=f.request(base);await Promise.resolve();const ws=f.connections[0];
    ws.emit(done);await (await p).text();
    p=f.request(follow);ws.emit({type:'error',code:'siwc_ws_busy',status_code:429,retryable:true});
    const rejected=await p;
    assert.equal(rejected.status,429);assert.equal(ws.readyState,3);
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].previous_response_id,'resp_1');
    assert.deepEqual(f.fallback,[]);assert(!f.tr.disabled);
    p=f.request(follow);await Promise.resolve();const next=f.connections[1];
    assert.deepEqual(f.calls[2].input,follow.input);assert(!f.calls[2].previous_response_id);
    next.emit({...done,response:{...done.response,id:'resp_2'}});await (await p).text();
    p=f.request({...follow,input:[...follow.input,output,msg]});
    assert.equal(f.calls[3].previous_response_id,'resp_2');next.emit(done);await (await p).text();
    f.tr.dispose();
});

test('an invalidated warm socket reconnects once before submission, not a permanent SSE downgrade',async()=>{
    const f=fixture();let p=f.request(base);await Promise.resolve();const ws=f.connections[0];
    ws.emit(done);await (await p).text();p=f.request(follow);
    ws.emit({type:'siwc.ws.unavailable'});await Promise.resolve();
    assert.equal(f.connections.length,2);assert.deepEqual(f.calls[2].input,follow.input);
    assert.equal(f.calls[2].previous_response_id,undefined);assert.deepEqual(f.fallback,[]);
    f.connections[1].emit({type:'siwc.ws.unavailable'});assert.equal(await (await p).text(),'http');
    assert.equal(f.connections.length,2);assert.deepEqual(f.fallback,[follow]);f.tr.dispose();
});

test('no retryable status on partial streams, exhausted routes or unconfirmed errors',async()=>{
    for (const stage of ['created','output','exhausted','unknown','legacy']) {
        const f=fixture(),p=f.request(base);await Promise.resolve();const ws=f.connections[0];
        if (stage==='created') ws.emit({type:'response.created',response:{id:'r'}});
        if (stage==='output') ws.emit({type:'response.output_text.delta',delta:'partial'});
        ws.emit({type:'error',code:'siwc_ws_busy',status_code:429,message:'429 rate limit',
            retryable:stage==='legacy'?undefined:stage==='unknown'?'yes':stage!=='exhausted'});
        const res=await p;assert.equal(res.status,200);assert.doesNotMatch(await res.text(),/429|rate limit/);
        assert.equal(f.calls.length,1);assert.deepEqual(f.fallback,[]);f.tr.dispose();
    }
});

test('account-scoped resources do not get automatic WS failover',async()=>{
    for (const extra of [{tools:[{type:'file_search',vector_store_ids:['vs_test']}]},
                         {input:[{role:'user',content:[{type:'input_video_reference',file_id:'file-test'}]}]}]) {
        const f=fixture(),p=f.request({...base,...extra});await Promise.resolve();
        f.connections[0].emit({type:'error',code:'siwc_ws_busy',status_code:429,retryable:true});
        const res=await p;assert.equal(res.status,400);assert.match(await res.text(),/siwc_ws_bound/);
        assert.deepEqual(f.fallback,[]);assert.equal(f.calls.length,1);f.tr.dispose();
    }
});

test('no retry on disconnect after submission, partial generation, or unclassified rejection',async()=>{
    for(const stage of ['sent','partial','rejected']) {
        const f=fixture();const p=f.request(base);await Promise.resolve();const ws=f.connections[0];
        if (stage==='partial') ws.emit({type:'response.created',response:{id:'r'}});
        if (stage==='rejected') ws.emit({type:'error',code:'siwc_ws_busy',message:'wait'});
        else ws.close();
        const res=await p;
        if(stage==='partial') await assert.rejects(res.text());
        if(stage==='sent') assert.equal(res.status,400);
        if(stage==='rejected') assert.match(await res.text(),/siwc_ws_busy/);
        assert.equal(f.calls.length,1);assert.deepEqual(f.fallback,[]);f.tr.dispose();
    }
});

const ready={type:'siwc.ws.ready',id:'a'.repeat(48)};
const receipts={only:true,resume:true,uploadProgress:true};
const progressReady={...ready,upload_progress:true};
const progress=(bytes,complete=false)=>({type:'siwc.ws.upload',bytes,complete});
const wireBytes=f=>Buffer.byteLength(JSON.stringify(f.calls.at(-1)));

test('confirmed UTF-8 upload progress can outlast the response timeout, then gets a fresh idle budget',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture(receipts);
    const p=f.request({...base,input:[{role:'user',content:'图🖼'+'x'.repeat(8_300_000)}]});
    await Promise.resolve();
    const ws=f.connections[0];
    assert.deepEqual(f.calls,[{type:'siwc.ws.prepare',upload_progress:true}]);
    ws.emit(progressReady);
    const total=wireBytes(f);
    assert.match(f.labels.at(-1),/全量上传 0\.0\/8\.3 MB/);
    for(let i=1;i<=8;i++) {
        t.mock.timers.tick(40_000);
        ws.emit(progress(i*725000));
    }
    assert.match(f.labels.at(-1),/5\.8\/8\.3 MB/);
    ws.emit(progress(total,true));assert.match(f.labels.at(-1),/等待响应/);
    t.mock.timers.tick(299_999);
    ws.emit({type:'response.created',response:{id:'r'}});t.mock.timers.tick(299_999);
    ws.emit(done);
    const data=await (await p).text();
    assert.doesNotMatch(data,/siwc\.ws\.upload/);
    assert.equal(data.match(/data: /g).length,2);
    assert.equal(f.tr.stats.reconnect,0);assert.deepEqual(f.fallback,[]);f.tr.dispose();
});

test('gateway upload rejection explicitly permits bounded WS-only retries with a visible reason',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture(receipts), p=f.request(base);await Promise.resolve();
    const reject={type:'siwc.ws.unavailable',reason:'upload_timeout',cause:'idle'};
    for(const [i,delay] of [2000,4000,8000,0].entries()) {
        const ws=f.connections.at(-1);ws.emit(progressReady);
        if(i) assert.match(f.labels.at(-1),new RegExp('重连 '+i+'/3'));
        ws.emit(progress(10));ws.emit(reject);
        assert.match(f.labels.at(-1),/上传停滞超时/);
        if(delay) {t.mock.timers.tick(delay);await Promise.resolve();}
    }
    const res=await p;
    assert.equal(res.status,400);assert.match(await res.text(),/上传停滞超时，重连次数已用尽/);
    assert.equal(f.tr.stats.uploadTimeouts,4);assert.equal(f.tr.stats.full,4);
    assert.equal(f.connections.length,4);assert.deepEqual(f.fallback,[]);f.tr.dispose();
});

test('a local upload or first-event deadline can only resume from offset zero, never recreate',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    for(const phase of ['stall','absolute','response']) {
        const f=fixture({...receipts,only:false}),p=f.request(base);await Promise.resolve();
        const ws=f.connections[0];ws.emit(progressReady);ws.emit(progress(1));
        if(phase==='response') {
            ws.emit(progress(wireBytes(f),true));t.mock.timers.tick(300000);
            assert.match(f.labels.at(-1),/等待上游首帧超时/);
        } else if(phase==='absolute') {
            for(let i=2;i<=23;i++) {t.mock.timers.tick(40000);ws.emit(progress(i));}
            t.mock.timers.tick(35000);assert.match(f.labels.at(-1),/上传达到总时限/);
        } else {
            t.mock.timers.tick(45000);assert.match(f.labels.at(-1),/上传进度超时/);
        }
        t.mock.timers.tick(2000);await Promise.resolve();
        assert.deepEqual(f.calls.at(-1),{type:'siwc.ws.resume',id:ready.id,offset:0});
        f.connections[1].emit({type:'siwc.ws.unknown',reason:phase==='response'?'upstream_timeout':undefined});
        const res=await p;assert.equal(res.status,400);
        assert.match(await res.text(),phase==='response'?/首帧超时/:/结果未知/);
        assert.equal(f.calls.filter(c=>c.type==='response.create').length,1);
        assert.deepEqual(f.fallback,[]);f.tr.dispose();
    }
});

test('unnegotiated, inconsistent or duplicate upload receipts fail closed, and Esc cancels upload',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    for(const mode of ['legacy','duplicate','premature','overflow','partialStream','abort']) {
        const f=fixture(receipts), ac=new AbortController(), p=f.request(base,{},ac.signal);
        await Promise.resolve();
        const ws=f.connections[0];ws.emit(mode==='legacy'?ready:progressReady);
        if(mode==='abort') {
            ws.emit(progress(2));ac.abort();await assert.rejects(p,{name:'AbortError'});
        } else if(mode==='partialStream') {
            ws.emit(progress(wireBytes(f),true));ws.emit({type:'response.created',response:{id:'r'}});
            ws.emit(progress(2));await assert.rejects((await p).text(),/上传回执异常/);
        } else {
            if(mode==='duplicate') ws.emit(progress(2));
            ws.emit(progress(mode==='overflow'?wireBytes(f)+1:2,mode==='premature'));
            assert.match(await (await p).text(),/上传回执异常/);
        }
        t.mock.timers.tick(1_000_000);
        assert.equal(f.connections.length,1);assert.deepEqual(f.fallback,[]);assert(!f.tr.busy);f.tr.dispose();
    }
});

test('HTTP fallback still times out waiting for headers but not while reading SSE',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture({uploadProgress:true,resume:true});
    const request=fetcher=>f.tr.send(url,{method:'POST',body:'{}'},fetcher,url,undefined,120);
    const p=request((url,{signal})=>new Promise((resolve,reject)=>
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
    t.mock.timers.tick(120);await assert.rejects(p,{name:'AbortError'});
    let signal;
    await request((url,init)=>{signal=init.signal;return new Response('ok');});
    t.mock.timers.tick(1000);assert(!signal.aborted);f.tr.dispose();
});

test('WS Only refuses unsupported bodies, scopes and concurrent calls without touching fetch',async()=>{
    const f=fixture({only:true});
    const pending=f.request(base);await Promise.resolve();
    assert.equal((await f.request(base)).status,400);
    f.connections[0].emit(done);await (await pending).text();
    for(const response of [await f.request({...base,store:true}),await f.request(base,{'session-id':''}),
                            await f.request(base,{'x-siwc-upstream':'other'})]) {
        assert.equal(response.status,400);assert.match(await response.text(),/siwc_ws_only/);
    }
    f.tr.dispose();assert.equal((await f.request(base)).status,400);
    assert.equal(f.calls.length,1);assert.deepEqual(f.fallback,[]);
});

test('WS Only reconnects at 2/4/8 s before submission, exhausts cleanly and stays armed',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture({only:true});const p=f.request(base);
    for(const delay of [2000,4000,8000]) {
        const count=f.connections.length;
        f.connections.at(-1).close();t.mock.timers.tick(delay-1);
        assert.equal(f.connections.length,count);t.mock.timers.tick(1);
    }
    f.connections.at(-1).close();assert.match(await (await p).text(),/siwc_ws_only/);
    assert.equal(f.connections.length,4);assert.equal(f.calls.length,0);
    assert.equal(f.tr.stats.reconnect,3);assert(!f.tr.disabled);
    const next=f.request(base);await Promise.resolve();f.connections.at(-1).emit(done);
    await (await next).text();assert.equal(f.calls.length,1);assert.deepEqual(f.fallback,[]);f.tr.dispose();
});

test('WS Only retries a definitively rejected delta as full input, without an HTTP hop',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    for(const error of [{type:'error',code:'previous_response_not_found'},{type:'siwc.ws.unavailable'}]) {
        const f=fixture({only:true});let p=f.request(base);await Promise.resolve();const ws=f.connections[0];
        ws.emit(done);await (await p).text();p=f.request(follow);ws.emit(error);
        t.mock.timers.tick(2000);await Promise.resolve();
        assert.equal(f.calls[1].previous_response_id,'resp_1');assert(!f.calls[2].previous_response_id);
        assert.deepEqual(f.calls[2].input,follow.input);f.connections[1].emit(done);await (await p).text();
        assert.deepEqual(f.fallback,[]);f.tr.dispose();
    }
});

for (const only of [false,true]) test('WS '+(only?'Only':'on')+' preserves stream offsets across read-only reconnects',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture({only,resume:true});const p=f.request(base);await Promise.resolve();
    const ws=f.connections[0];assert.deepEqual(f.calls,[{type:'siwc.ws.prepare'}]);ws.emit(ready);
    ws.emit({type:'response.created',response:{id:'r'}});const response=await p;ws.close();
    for(const [i,delay] of [2000,4000].entries()) {
        t.mock.timers.tick(delay);await Promise.resolve();
        assert.deepEqual(f.calls.at(-1),{type:'siwc.ws.resume',id:ready.id,offset:i+1});
        const current=f.connections.at(-1);
        if (i===0) {current.emit({type:'response.output_text.delta',delta:'abc'});current.close();}
        else current.emit(done);
    }
    const data=await response.text();
    assert.equal(data.match(/data: /g).length,3);assert.match(data,/abc/);
    assert.equal(f.tr.stats.resumes,1);assert.equal(f.tr.socket,undefined);
    assert.equal(f.calls.filter(c=>c.type==='response.create').length,1);assert.deepEqual(f.fallback,[]);
});

test('only a scoped upstream-loss marker after text/reasoning can authorize an exact retry',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const created={type:'response.created',response:{id:'r',status:'in_progress'}};
    const interrupted={type:'siwc.ws.interrupted'};
    const fn={type:'function',name:'read'};
    for (const [name,opts] of Object.entries({
        text:{ok:true,event:{type:'response.output_text.delta',delta:'hello'}},
        thinking:{ok:true,event:{type:'response.output_item.added',item:{type:'reasoning'}}},
        clientSearch:{ok:true,body:{tools:[fn,{type:'tool_search',execution:'client'}]}},
        unknown:{marker:{type:'siwc.ws.unknown'}}, legacy:{cap:false}, direct:{direct:true},
        partialCall:{event:{type:'response.function_call_arguments.delta',delta:'{'}},
        searchCall:{event:{type:'response.output_item.done',item:{type:'tool_search_call'}}},
        customCall:{event:{type:'response.output_item.added',item:{type:'custom_tool_call'}}},
        unrecognized:{event:{type:'response.new_event'}},
        refusal:{event:{type:'response.refusal.delta'}},
        file:{body:{input:[{role:'user',content:[{file_id:'file-1'}]}]}},
        hosted:{body:{tools:[fn,{type:'web_search'}]}},
        lateHosted:{body:{input:[msg,{type:'additional_tools',tools:[{type:'image_generation'}]}]}},
        serverSearch:{body:{tools:[{type:'tool_search',execution:'server'}]}},
        persistent:{body:{reasoning:{experimental:{persistent:{deadline:'24h'}}}}},
    })) {
        const f=fixture({resume:true,upstreamInterrupt:opts.cap!==false});
        const p=f.request({...base,tools:[fn],...opts.body});await Promise.resolve();
        const ws=f.connections[0];ws.emit(ready);ws.emit(created);const res=await p;
        if (!opts.direct) {ws.close();t.mock.timers.tick(2000);await Promise.resolve();}
        // Check even events that arrived only on the recovery socket.
        if (opts.event) f.connections.at(-1).emit(opts.event);
        f.connections.at(-1).emit(opts.marker??interrupted);
        if (opts.direct || opts.cap===false || opts.marker) await assert.rejects(res.text(),/not replayed/);
        else {
            const events=(await res.text()).trim().split('\n\n').map(s=>JSON.parse(s.slice(6)));
            if (opts.event) assert.deepEqual(events.at(-2),opts.event);
            assert.equal(events.at(-1).code,'siwc_ws_interrupted');
        }
        assert.equal(f.retryKeys.length,opts.ok?1:0,name);
        assert.equal(f.calls.filter(c=>c.type==='response.create').length,1);assert.deepEqual(f.fallback,[]);
        f.tr.dispose();
    }
});

test('a failed delta retries the identical full input only, without a stale id, new message or changed scope',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture({resume:true,upstreamInterrupt:true});
    const first=f.request(base);await Promise.resolve();const ws=f.connections[0];
    ws.emit(ready);ws.emit(done);await (await first).text();
    const p=f.request(follow);ws.emit(ready);
    assert.equal(f.calls.at(-1).previous_response_id,'resp_1');
    ws.emit({type:'response.created',response:{id:'partial',status:'in_progress'}});
    ws.close();t.mock.timers.tick(2000);await Promise.resolve();
    f.connections[1].emit({type:'siwc.ws.interrupted'});await (await p).text();
    const [key]=f.retryKeys;assert.match(key,/^[a-f0-9]{64}$/);
    for (const [body,headers] of [
        [{...follow,input:[...follow.input,msg]},{}],[{...follow,max_output_tokens:123},{}],
        [follow,{'session-id':'other'}],[follow,{authorization:'Bearer changed'}],[follow,{'x-siwc-upstream':'codex'}],
    ]) {
        const rejected=await f.request(body,headers,undefined,key);
        assert.equal(rejected.status,400);assert.match(await rejected.text(),/siwc_ws_retry_changed/);
    }
    assert.equal(f.connections.length,2);assert.equal(f.tr.stats.retries,0);
    const retry=f.request(follow,{},undefined,key);await Promise.resolve();
    const fresh=f.connections[2];fresh.emit(ready);
    assert.deepEqual(f.calls.at(-1),plan(follow).frame);
    fresh.emit(done);await (await retry).text();
    assert.equal(f.tr.stats.retries,1);assert.deepEqual(f.fallback,[]);f.tr.dispose();
});

test('WS on can fall back before create, but never after a lost submission or cancelled resume',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const pre=fixture({resume:true});
    const pending=pre.request(base);await Promise.resolve();pre.connections[0].close();
    assert.equal(await (await pending).text(),'http');assert.deepEqual(pre.calls,[{type:'siwc.ws.prepare'}]);
    for(const cancel of [true,false]) {
        const f=fixture({resume:true,upstreamInterrupt:true}),ac=new AbortController();
        const p=f.request(base,{},ac.signal);await Promise.resolve();
        const ws=f.connections[0];ws.emit(ready);ws.close();
        if (cancel) {ac.abort();await assert.rejects(p,{name:'AbortError'});}
        else {
            for (const delay of [2000,4000,8000]) {
                t.mock.timers.tick(delay);await Promise.resolve();
                assert.equal(f.calls.at(-1).type,'siwc.ws.resume');f.connections.at(-1).close();
            }
            assert.equal((await p).status,400);
        }
        t.mock.timers.tick(60000);
        assert.equal(f.connections.length,cancel?1:4);
        assert.equal(f.calls.filter(c=>c.type==='response.create').length,1);
        assert.deepEqual(f.fallback,[]);assert.deepEqual(f.retryKeys,[]);f.tr.dispose();
    }
});

test('WS Only permits a new create only after recovery proves an incomplete upload',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture({only:true,resume:true});const p=f.request(base);await Promise.resolve();
    f.connections[0].emit(ready);f.connections[0].close();t.mock.timers.tick(2000);await Promise.resolve();
    f.connections[1].emit({type:'siwc.ws.unavailable'});t.mock.timers.tick(4000);await Promise.resolve();
    f.connections[2].emit({...ready,id:'b'.repeat(48)});f.connections[2].emit(done);await (await p).text();
    assert.deepEqual(f.calls.map(v=>v.type),['siwc.ws.prepare','response.create','siwc.ws.resume','siwc.ws.prepare','response.create']);
    assert.deepEqual(f.calls[1],f.calls[4]);assert.deepEqual(f.fallback,[]);f.tr.dispose();
});

test('WS Only stops on unknown status, old gateway disconnect, permission denial, or account-bound input',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    for(const reason of ['unknown','legacy','auth','rejected','bound']) {
        const f=fixture({only:true,resume:reason==='unknown'});
        const p=f.request(reason==='bound'?{...base,tools:[{type:'file_search'}]}:base);await Promise.resolve();
        const ws=f.connections[0];
        if (reason==='unknown') {
            ws.emit(ready);ws.close();t.mock.timers.tick(2000);await Promise.resolve();
            f.connections[1].emit({type:'siwc.ws.unknown'});
        } else if (reason==='legacy') ws.close();
        else if (reason==='bound') ws.emit({type:'siwc.ws.unavailable'});
        else ws.emit({type:'error',code:'siwc_ws_'+reason});
        assert.match(await (await p).text(),/siwc_ws_(interrupted|auth|rejected|bound)/);
        t.mock.timers.tick(60000);assert.equal(f.calls.filter(c=>c.type==='response.create').length,1);
        assert.deepEqual(f.fallback,[]);assert(!f.tr.disabled);f.tr.dispose();
    }
});

test('WS Only never restarts a partial stream when its recovery record is missing',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture({only:true,resume:true});const p=f.request(base);await Promise.resolve();
    f.connections[0].emit(ready);f.connections[0].emit({type:'response.created',response:{id:'r'}});
    const res=await p;f.connections[0].close();t.mock.timers.tick(2000);await Promise.resolve();
    f.connections[1].emit({type:'siwc.ws.unknown'});await assert.rejects(res.text(),/not replayed/);
    assert.equal(f.calls.filter(c=>c.type==='response.create').length,1);assert.deepEqual(f.fallback,[]);
});

test('WS Only opens a fresh full WS before the gateway connection age limit',async()=>{
    const f=fixture({only:true});let p=f.request(base);await Promise.resolve();
    f.connections[0].emit(done);await (await p).text();f.tr.opened-=39*60_000;
    p=f.request(follow);await Promise.resolve();assert.equal(f.connections.length,2);
    assert.equal(f.calls[1].previous_response_id,undefined);assert.deepEqual(f.calls[1].input,follow.input);
    f.connections[1].emit(done);await (await p).text();assert.deepEqual(f.fallback,[]);f.tr.dispose();
});

test('WS Only cancellation interrupts backoff without starting another request',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});const f=fixture({only:true});const ac=new AbortController();
    const p=f.request(base,{},ac.signal);await Promise.resolve();f.connections[0].emit({type:'siwc.ws.unavailable'});
    ac.abort();await assert.rejects(p,{name:'AbortError'});t.mock.timers.tick(60000);
    assert.equal(f.connections.length,1);assert(!f.tr.busy);assert.deepEqual(f.fallback,[]);
});

test('cancel closes only the current socket; unreachable upgrade falls back before sending',async()=>{
    const f=fixture();const ac=new AbortController();const p=f.request(base,{},ac.signal);await Promise.resolve();ac.abort();
    await assert.rejects(p,{name:'AbortError'});assert.equal(f.connections[0].readyState,3);assert.deepEqual(f.fallback,[]);
    const next=f.request(base);f.connections.at(-1).close();assert.equal(await (await next).text(),'http');
    assert.equal(f.calls.length,1);assert.deepEqual(f.fallback,[base]);
});
