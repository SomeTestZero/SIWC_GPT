import test from 'node:test';
import assert from 'node:assert/strict';
import {Device, mapBatch, visible} from '../pi-computer-use/session.mjs';
import {nativeLoop} from '../pi-computer-use/native.mjs';
import {connect} from '../pi-computer-use/gateway.mjs';

const approved={approve:async()=>true};
function fixture() {
    const calls=[];
    const device=new Device({
        async run(actions,{crop}) {
            calls.push(actions);
            const width=crop?.width ?? 640, height=crop?.height ?? 480;
            const png=Buffer.alloc(32);png.write('89504e470d0a1a0a',0,'hex');
            png.writeUInt32BE(width,16);png.writeUInt32BE(height,20);
            return {fullWidth:640,fullHeight:480,width,height,png};
        },async close() {},
    },'browser','fixture');
    return {device,calls};
}
const click={type:'click',x:1,y:3,button:'left'};
const success={type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]};
const call={type:'computer_call',id:'cu_1',call_id:'call_1',status:'completed',actions:[click]};
function nativeFixture(replies,approve=approved.approve) {
    const {device,calls}=fixture(), sent=[];
    const loop=()=>nativeLoop({device,task:'test',model:'fixture',signal:new AbortController().signal,approve,
        request:async body=>{
            sent.push(JSON.parse(body));
            const output=replies.shift();
            assert(output,'unexpected model request');
            return {id:'r_'+sent.length,status:'completed',...(Array.isArray(output)?{output}:output)};
        }});
    return {loop,sent,calls};
}

test('crop coordinates are local to the last PNG; output crop uses the full target',async()=>{
    const {device,calls}=fixture();
    const crop={x:21,y:27,width:100,height:50};
    const {frame}=await device.run({crop},approved);
    await assert.rejects(device.run({frame,actions:[{...click,x:100}]},approved),/outside/);
    await assert.rejects(device.run({frame,crop:{...crop,width:620},actions:[click]},approved),/outside/);
    const drag={type:'drag',path:[{x:0,y:0},{x:99,y:49}],keys:['SHIFT']};
    const next=await device.run({frame,actions:[click,drag]},approved);
    assert.equal(calls.length,2);assert.deepEqual(calls[1],[{...click,x:22,y:30},{...drag,path:[{x:21,y:27},{x:120,y:76}]}]);
    assert.equal(JSON.parse(next.info).width,640);
    await assert.rejects(device.run({frame,actions:[click]},approved),/Stale/);
    await assert.rejects(device.run({actions:[click]},approved),/Observe first/);
    await device.close();await assert.rejects(device.run({},approved),{name:'AbortError'});
});

test('invalid, denied, aborted and concurrent batches have no input side effects',async()=>{
    const {device,calls}=fixture();const {frame}=await device.run({},approved);
    for(const bad of [{type:'run'}, {...click,x:-1},{type:'drag',path:[click]}, {type:'wait',ms:30000},
        {type:'keypress',keys:[]},{...click,keys:['X']},{type:'scroll',x:2,y:1,scroll_x:0,scroll_y:Infinity},
        {type:'type',text:'a',window:3}]) await assert.rejects(device.run({frame,actions:[click,bad]},approved));
    await assert.rejects(device.run({frame,actions:[click]},{approve:async()=>false}),/denied/);
    await assert.rejects(device.run({frame,actions:[click]},approved),/Stale/);
    const fresh=await device.run({},approved);
    const {promise,resolve}=Promise.withResolvers();
    const pending=device.run({frame:fresh.frame,actions:[click]},{approve:()=>promise});
    await assert.rejects(device.run({},approved),/busy/);
    await device.close();resolve(true);await assert.rejects(pending,{name:'AbortError'});
    assert.deepEqual(calls,[[],[]]);assert.doesNotMatch(visible('\x1b[H\n\u202eabc'),/[\x1b\n\u202e]/);
});

test('GA wheel spelling maps to a middle button, DOM extension forbidden in native calls',()=>{
    const view={x:0,y:0,width:10,height:10};
    assert.equal(mapBatch([{...click,button:'wheel'}],view,false)[0].button,'middle');
    assert.throws(()=>mapBatch([{type:'goto',url:'/'}],view,false));
});

test('native uses complete ordered stateless history; safety warnings require human consent',async()=>{
    const reason={type:'reasoning',encrypted_content:'opaque'}, checks=[{id:'check',message:'review'}];
    const first=[reason,{...call,pending_safety_checks:checks}];
    const second=[{...call,call_id:'call_2',actions:[{type:'screenshot'}]}];
    const {loop,sent,calls}=nativeFixture([first,second,[success]],async message=>message.includes('review'));
    assert.equal(await loop(),'done');assert.equal(calls.length,3);
    assert.deepEqual(sent[1].input.slice(0,3),[...sent[0].input,...first]);
    const returned=sent[1].input.at(-1);
    assert.equal(returned.call_id,call.call_id);assert.deepEqual(returned.acknowledged_safety_checks,checks);
    assert.equal(returned.output.detail,'original');assert.equal(returned.output.type,'computer_screenshot');
    assert.equal(sent[2].prompt_cache_key,sent[0].prompt_cache_key);assert(!sent[2].previous_response_id);
    const denied=nativeFixture([first],async()=>false);
    await assert.rejects(denied.loop(),/denied/);assert.equal(denied.sent.length,1);assert.deepEqual(denied.calls,[[]]);
});

test('no action on incomplete, ambiguous, legacy, malformed or unsupported native output; no duplicate replay',async()=>{
    for (const bad of [{status:'incomplete',output:[call]},[call,call],[call,{type:'function_call'}],
        [{...call,actions:[]}],[{...call,action:click}],[{...call,status:'failed'}],[{...call,pending_safety_checks:[{}]}],
        [{...call,actions:[click,{type:'goto',url:'/'}]}],[call,{...success,content:[{type:'refusal'}]}]]) {
        const {loop,sent,calls}=nativeFixture([bad]);await assert.rejects(loop());assert.deepEqual(calls,[[]]);assert.equal(sent.length,1);
    }
    const {loop,calls,sent}=nativeFixture([[call],[call]]);
    await assert.rejects(loop(),/fresh/);assert.equal(sent.length,2);assert.deepEqual(calls,[[],[click]]);
});

test('bounded loop does not execute final unresolved call',async()=>{
    const {loop,calls,sent}=nativeFixture(Array.from({length:24},(_,i)=>[{...call,call_id:'cid_'+i}]));
    await assert.rejects(loop(),/24 native/);assert.equal(sent.length,24);assert.equal(calls.length,24);
});

test('native rejects wrong provider, route and redirected credential configuration before connecting',async()=>{
    const ctx={model:{id:'gpt-6.3-astra',api:'openai-responses',provider:'gxy-gpt',baseUrl:'https://invalid.example/v1'},
        modelRegistry:{getApiKeyAndHeaders:async()=>({ok:true,apiKey:'fixture',baseUrl:'https://other.invalid/v1'})}};
    await assert.rejects(connect(ctx,'codex'),/credentials/);
    await assert.rejects(connect(ctx,'auto'),/requires/);
    await assert.rejects(connect({...ctx,model:{...ctx.model,provider:'other'}},'siwc'),/requires/);
});
