import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,link,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AstraTools,toolModel} from '../siwc-astra/tools.mjs';
import {parsePatch,patchTool,grammar} from '../siwc-astra/patch.mjs';
import {defaults,Replay,transform} from '../siwc-astra/protocol.mjs';

const patch=(path='a.txt',body='@@\n-before\n+after')=>`*** Begin Patch\n*** Update File: ${path}\n${body}\n*** End Patch`;
const builtin={name:'tool_search',exposure:'model-only',sourceInfo:{source:'builtin'}};
const def=name=>({type:'function',name,description:name,parameters:{type:'object',properties:{},additionalProperties:false,required:[]}});
const added=(...names)=>({type:'additional_tools',role:'developer',tools:names.map(def)});
const search={type:'tool_search_call',id:'ts_1',call_id:'call_1',status:'completed',execution:'client',arguments:{query:'test'}};
const message={role:'assistant',responseId:'resp_1',stopReason:'stop',content:[]};
const completed=(...output)=>({id:message.responseId,output});
function fixture(initial=['read','edit']) {
    let active=[...initial];
    const all=[builtin,{name:'read',exposure:'direct'},{name:'edit',exposure:'direct'},
        {name:'hidden',exposure:'hidden'},{name:'late',exposure:'deferred'},{name:'private',exposure:'direct'}];
    const pi={getAllTools:()=>all,getActiveTools:()=>[...active],setActiveTools:n=>{active=n;},registerTool:t=>all.push(t)};
    const kit=new AstraTools(pi,()=>undefined);
    return {kit,pi,all};
}

test('grammar parses literal multiline edits, never file operations or ambiguous paths',()=>{
    assert.deepEqual(parsePatch(patch('src/名 a.txt','@@\n-1\n-2\n+three\n@@\n--four\n++five')+'\n'),
        {path:'src/名 a.txt',edits:[{oldText:'1\n2',newText:'three'},{oldText:'-four',newText:'+five'}]});
    for (const path of ['../a','/root','a/./b','a//b','c:\\a','@a','~/a','a:b','a/CON.txt','a/.git/config','a/.pi/a','a/.. /b','a\u00a0b'])
        assert.throws(()=>parsePatch(patch(path)),path);
    for (const body of ['','@@\n+x','@@\n-\n+x','@@\n-x\n+x','@@\n-x','@@\n-x\n+y\n*** Delete File: other','@@\n-x\n+'+'x'.repeat(256*1024)])
        assert.throws(()=>parsePatch(patch('a',body)));
    assert.throws(()=>parsePatch(patch().replace('Update','Add')));
});

test('patch checks authorization and link targets, and propagates a nested edit denial',async()=>{
    const cwd=await mkdtemp(join(tmpdir(),'astra-patch-'));let edits=0;
    const ctx={cwd,async executeTool(name,args){edits++;assert.equal(name,'edit');assert.equal(args.path,'a.txt');
        return {isError:true,result:{content:[{type:'text',text:'blocked'}]}};}};
    const call=(path,allow=true,signal)=>patchTool(()=>allow).execute('id',{patch:patch(path)},signal,null,ctx);
    try {
        await writeFile(join(cwd,'a.txt'),'before');
        await mkdir(join(cwd,'directory'));
        await assert.rejects(call('a.txt',false),/requires/);
        await assert.rejects(call('directory'),/regular/);
        await assert.rejects(call('a.txt',true,AbortSignal.abort()),/abort/i);
        assert.equal(edits,0);
        await assert.rejects(call('a.txt'),/blocked/);
        await link(join(cwd,'a.txt'),join(cwd,'b.txt'));
        await assert.rejects(call('b.txt'),/regular/);assert.equal(edits,1);
    } finally {await rm(cwd,{recursive:true,force:true});}
});

test('scope, active set ownership, tool conflicts, and adapter isolation',()=>{
    const model={compat:{supportsStrictMode:false,supportsDeveloperRole:false}};
    const projection=toolModel(model);assert.equal(projection.compat.supportsAdditionalTools,true);
    assert.equal(projection.compat.supportsOpenAIGrammarTools,true);
    assert.deepEqual(model.compat,{supportsStrictMode:false,supportsDeveloperRole:false});
    const {pi,kit,all}=fixture(['read','tool_search']);kit.configure('client');
    assert(!pi.getActiveTools().includes('astra_patch'));
    for(const n of ['hidden','private','late','unknown','tool_search'])assert.throws(()=>kit.configure('server',[n]));
    assert.equal(kit.mode,'client');kit.disable();assert.deepEqual(pi.getActiveTools(),['read','tool_search']);
    all.shift();assert.throws(()=>kit.configure('client'),/内置/);
    all.push(builtin,{name:'astra_patch'});assert.throws(()=>kit.configure('client'),/冲突/);
});

test('only complete, fresh native searches can become Pi calls; malformed and parallel searches fail closed',()=>{
    const {kit}=fixture();kit.configure('client');
    assert.equal(kit.message(message,{id:'other',output:[search]}),undefined);
    for(const bad of [{execution:'server'},{status:'incomplete'},{id:''},{call_id:'bad|id'},{arguments:{query:' '}},
        {arguments:{query:'q',limit:9}},{arguments:{query:'q',name:'hidden'}}])
        assert.equal(kit.message(message,completed({...search,...bad})).stopReason,'error');
    assert.equal(kit.message(message,completed(search,search)).stopReason,'error');
    const ordinary={...message,stopReason:'toolUse',content:[{type:'toolCall',name:'tool_search'}]};
    assert.equal(kit.message(ordinary,completed()).stopReason,'error');
    assert.equal(kit.message(message,completed(search)).stopReason,'toolUse');
    assert.equal(kit.message(message,completed(search)).stopReason,'error');
    assert.throws(()=>kit.request({input:[added('tool_search','astra_patch')]}),/Lark/);
});

test('search replay moves only the authorized, anchored definition, retains late tools and preserves the original request',()=>{
    const {pi,kit}=fixture();kit.configure('client');
    const m=kit.message(message,completed(search)),local=m.content[0];
    pi.setActiveTools([...pi.getActiveTools(),'late','other']);
    kit.results([{toolName:'tool_search',toolCallId:local.id,details:{loaded:['late','hidden','private','other']}}]);
    const c={type:'function_call',name:'tool_search',id:local.id.split('|')[1],call_id:'call_1',arguments:JSON.stringify(local.arguments)};
    const out={type:'function_call_output',call_id:'call_1',output:'result'};
    const p={model:'gpt-6.3-astra',input:[added('tool_search','read'),c,out,added('late','other')]};
    const copy=structuredClone(p);const result=kit.request(p);
    assert.deepEqual(result.input,[added('read'),search,{type:'tool_search_output',status:'completed',execution:'client',call_id:'call_1',
        tools:[{...def('late'),defer_loading:true}]},added('other')]);
    assert.deepEqual(kit.request(p),result);assert.deepEqual(p,copy);
    assert.throws(()=>kit.request({...p,input:[p.input[0],c]}),/不匹配/);
    assert.throws(()=>kit.request({...p,input:[p.input[0],{...c,arguments:'{}'},out]}),/不匹配/);
    const strict=transform(p,{...defaults(),strict:true},new Replay(),false);
    assert.equal(strict.input[0].tools[0].strict,true);
    const replay=new Replay(),summary={type:'compaction',encrypted_content:'fixture'};replay.latest=summary;
    assert.deepEqual(replay.compact([...result.input,summary]),[added('read'),added('late'),added('other'),summary]);
    kit.disable();assert.deepEqual(pi.getActiveTools(),['read','edit','other']);assert.equal(kit.records.size,0);
});

test('dynamic functions never inherit upstream strict compilation; preserve local schemas and explicit strict choices',()=>{
    const subagent={type:'function',name:'subagent',parameters:{type:'object',properties:{
        task:{type:'string'},tools:{type:'array',items:{type:'string'},uniqueItems:true,maxItems:256}},required:['task']}};
    const closed={...subagent,parameters:{...subagent.parameters,additionalProperties:false,required:['task','tools']}};
    const custom={type:'custom',name:'codemode',format:{type:'grammar',syntax:'lark',definition:'fixture'}};
    const tools=[subagent,closed,def('closed'),{...def('yes'),strict:true},{...def('no'),strict:false},custom];
    const hosted={type:'tool_search_output',execution:'server',tools:[def('immutable')]};
    const inp=[{type:'additional_tools',role:'developer',tools},
        {type:'tool_search_output',execution:'client',tools:tools.map(t=>({...t,defer_loading:true}))},hosted];
    const p={model:'gpt-6.3-astra',input:inp,tools:[subagent,{...subagent,defer_loading:true}]};
    const original=structuredClone(p);
    for(const strict of [false,true]) {
        const result=transform(p,{...defaults(),strict},new Replay(),false);
        for(const batch of result.input.slice(0,2)) {
            assert.deepEqual(batch.tools.map(t=>t.strict),[false,false,strict,true,false,undefined]);
            assert.equal(batch.tools[0].parameters.properties.tools.uniqueItems,true);
        }
        assert.deepEqual(result.input[2],hosted);
        assert.equal(result.tools[0].strict,undefined);
        assert.equal(result.tools[1].strict,false);
        assert.deepEqual(p,original);
    }
});

test('hosted mode only defers explicitly selected active tools and never imports unrelated search results',()=>{
    const {pi,kit}=fixture();kit.configure('server',['read']);
    const p={input:[added('read','edit')]};
    const req=kit.request(p);assert.deepEqual(req.input,[added('edit')]);
    assert.deepEqual(req.tools,[{type:'tool_search',execution:'server'},{...def('read'),defer_loading:true}]);
    const replay=new Replay();
    const result={type:'tool_search_output',execution:'server',status:'completed',tools:[def('other')]};
    assert.match(replay.record(completed({...search,execution:'server'},result),defaults(),false,false,undefined,undefined,kit.server),/unexpected/);
    assert.equal(replay.bytes,0);
    pi.setActiveTools(['edit']);assert.throws(()=>kit.request(p),/停用/);
    assert.equal(patchTool(()=>false).constrainedSampling.variants.openai_lark,grammar);
});
