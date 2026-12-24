import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,symlink,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CodexAgents} from '../siwc-astra/agents.mjs';
import {Mailbox,envelope,policy,effortFor,workerEfforts,parseCall,namespace} from '../siwc-astra/team.mjs';
import {workerTools,runProjectTool,workerSession,completedTurn} from '../siwc-astra/worker.mjs';
import {MODEL,PROVIDER,API} from '../siwc-astra/protocol.mjs';
import install from '../siwc-astra/index.ts';

const cipher='gAAAA'+'x'.repeat(95);
const model={provider:PROVIDER,id:MODEL,api:API,baseUrl:'http://127.0.0.1:1/v1'};
const fresh=()=>new AbortController().signal;
const answer=text=>({type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text}]});
const fn=(name,n,args,namespace='collaboration')=>({type:'function_call',namespace,name,id:'fc_'+n,call_id:'call_'+n,
    status:'completed',arguments:JSON.stringify(args)});
const spawn=task_name=>({message:cipher,task_name});
const finish=()=>new Promise(resolve=>setImmediate(resolve));
function fixture() {
    const events={},commands={},tools=[],notices=[];
    let active=['read','subagent','subagent_models'];
    const ctx={model,isIdle:()=>true,hasUI:true,ui:{setStatus(){},notify:s=>notices.push(s)},
        modelRegistry:{getApiKeyAndHeaders:async()=>({ok:true,apiKey:'fixture'})},abort(){ctx.aborted=true;}};
    const pi={getActiveTools:()=>active,setActiveTools:a=>{active=a;},getAllTools:()=>tools,
        registerTool:t=>tools.push(t),on:(k,v)=>{events[k]=v;},registerCommand:(k,v)=>{commands[k]=v.handler;}};
    return {pi,ctx,events,commands,notices,tools};
}

test('only an explicit Codex v2 catalog permits opt-in; no prompt, hidden delegation or SIWC fallback',async t=>{
    const {pi,ctx,commands,events}=fixture();install(pi);
    let route={listed:true,source:'siwc_fallback',metadata:{multi_agent_version:'v2'}};
    t.mock.method(globalThis,'fetch',async()=>Response.json({object:'siwc.capabilities',version:1,model:MODEL,
        features:{route_selection:true},routes:{codex:route,siwc:route}}));
    const mode=arg=>commands['astra-agents'](arg,ctx);
    const active=()=>pi.getActiveTools().includes('astra_collaboration');
    await mode('on');assert(!active());
    route={listed:true,source:'upstream',metadata:{}};
    await mode('on');assert(!active());
    route.metadata.multi_agent_version='v2';
    await commands['astra-route']('siwc',ctx);await mode('on');assert(!active());
    await commands['astra-route']('auto',ctx);await mode('on');assert(active());
    assert.deepEqual(events.tool_call({toolName:'subagent'}).block,true);
    assert.equal(await events.before_agent_start({messageType:'user',prompt:'analyze'},ctx),undefined);
    const headers={};events.before_provider_headers({headers},ctx);assert.equal(headers['X-SIWC-Upstream'],'codex');
    const p=events.before_provider_request({payload:{model:MODEL,input:[{role:'user',content:'test'}],tools:[],store:false}},ctx);
    assert.deepEqual(p.input,[{role:'user',content:'test'}]);assert(!p.multi_agent);
    assert.equal(p.tools[0].type,'namespace');
    const spec=Object.fromEntries(p.tools[0].tools.map(t=>[t.name,t.parameters]));
    assert.equal(spec.wait_agent.properties.timeout_ms.type,'number');
    assert(!('reasoning_effort' in spec.spawn_agent.properties),'no catalog levels: inherit only');
    assert(!('required' in spec.wait_agent) && !('required' in spec.list_agents));
    for (const n of ['spawn_agent','send_message','followup_task']) assert.equal(spec[n].properties.message.encrypted,true);
    events.agent_settled({aborted:false},ctx);
    ctx.model={...model,id:'another-model'};events.model_select({},ctx);
    assert(!active());assert.equal(events.tool_call({toolName:'subagent'}),undefined);
    assert.deepEqual(pi.getActiveTools(),['read','subagent','subagent_models']);
    await mode('on');assert(!active());
});

test('on exposes native delegation without forcing a spawn or changing ordinary Pi preferences',async t=>{
    const {pi,ctx,commands,events,notices}=fixture();install(pi);
    ctx.thinkingLevel='low';
    const metadata={multi_agent_version:'v2',supported_reasoning_levels:['ultra',{effort:'max'},'low','persistent','xhigh']};
    t.mock.method(globalThis,'fetch',async()=>Response.json({object:'siwc.capabilities',version:1,model:MODEL,
        features:{route_selection:true},routes:{codex:{listed:true,source:'upstream',metadata},siwc:{listed:false,metadata:{}}}}));
    const mode=arg=>commands['astra-agents'](arg,ctx);
    const ordinary={model:MODEL,input:[{role:'user',content:'hello'}],reasoning:{summary:'auto',effort:'low'},
        tools:[{type:'function',name:'subagent'}],include:['other'],store:false};
    const original=structuredClone(ordinary);
    const begin=async()=>{
        const event={messageType:'user',prompt:'hello',systemPromptOptions:{sections:{}}};
        assert.equal(await events.before_agent_start(event,ctx),undefined);
        assert.deepEqual(event.systemPromptOptions.sections,{});
        return events.before_provider_request({payload:ordinary},ctx);
    };
    const done=()=>events.agent_settled({aborted:false},ctx);
    assert.equal(await begin(),undefined);done();
    await mode('effort medium');await mode('budget 5');
    await mode('on');assert.match(notices.at(-1),/自主开发.*按任务选档/);
    const p=await begin();
    assert.deepEqual(p.reasoning,ordinary.reasoning);
    assert.deepEqual(p.input,ordinary.input);
    assert.deepEqual(p.include,ordinary.include);
    const spec=p.tools[0].tools.find(t=>t.name==='spawn_agent').parameters;
    assert.deepEqual(spec.required,['task_name','message']);
    assert.equal(spec.properties.reasoning_effort.type,'string');
    assert(!('enum' in spec.properties.reasoning_effort));
    assert.match(spec.properties.reasoning_effort.description,/low, xhigh, max/);
    assert.match(spec.properties.reasoning_effort.description,/inherit the parent effort \(low\)/);
    assert.equal(p.tool_choice,undefined);
    assert.deepEqual(p.tools.map(t=>t.name),['collaboration']);
    assert.deepEqual(ordinary,original);
    assert.equal(ctx.thinkingLevel,'low');
    done();await mode('status');assert.match(notices.at(-1),/子请求 0/);
    assert.doesNotMatch(notices.at(-1),/并发|预算/);
    await mode('help');assert.match(notices.at(-1),/子请求预算 5/);
    await mode('off');assert.equal(await begin(),undefined);done();
    assert(pi.getActiveTools().includes('subagent'));
    await mode('dev');assert.deepEqual((await begin()).reasoning,ordinary.reasoning);
    await mode('help');assert.match(notices.at(-1),/子推理 medium/);
    done();await mode('off');
});

test('manual compaction keeps Codex routing and starts collaboration only for a queued follow-up',async t=>{
    const {pi,ctx,commands,events,notices}=fixture();install(pi);
    const route={listed:true,source:'upstream',metadata:{multi_agent_version:'v2'}};
    t.mock.method(globalThis,'fetch',async()=>Response.json({object:'siwc.capabilities',version:1,model:MODEL,
        features:{route_selection:true},routes:{codex:route,siwc:route}}));
    ctx.model={...model,contextWindow:872000};
    ctx.hasPendingMessages=()=>false;
    ctx.sessionManager={buildSessionProjection:()=>({messages:[{role:'user'}]})};
    pi.getSettings=()=>({});
    let message;
    pi.sendMessage=m=>{message=m;};
    const begin=t.mock.method(CodexAgents.prototype,'begin');
    const input=[{role:'user',content:'history'},
        {type:'additional_tools',role:'developer',tools:[{type:'function',name:'subagent'}]}];
    const request=()=>{
        const headers={};events.before_provider_headers({headers},ctx);
        assert.equal(headers['X-SIWC-Upstream'],'codex');
        return events.before_provider_request({payload:{model:MODEL,input,reasoning:{effort:'max'}}},ctx);
    };
    await commands['astra-agents']('on',ctx);
    ctx.waitForIdle=async()=>{
        await events.before_agent_start({messageType:'custom',message},ctx);
        const maintenance=request();
        assert.deepEqual(maintenance.tools,[]);
        assert.equal(maintenance.reasoning.effort,'low');
        assert.equal(begin.mock.callCount(),0);
        // Pi can deliver this without a second before_agent_start.
        events.message_start({message:{role:'user'}},ctx);
        events.turn_start({},ctx);
        const next=request();
        assert.equal(begin.mock.callCount(),1);
        assert.equal(next.reasoning.effort,'max');
        assert.deepEqual(next.tools.map(t=>t.name),['collaboration']);
        assert.deepEqual(next.input,[input[0]]);
        events.agent_settled({aborted:false},ctx);
    };
    await commands['astra-compact']('now',ctx);
    assert(message,notices.at(-1));
    assert(!ctx.aborted);
});

test('only spawn_agent can select ordinary levels advertised by the active Codex route',()=>{
    const choices=workerEfforts(['high','persistent','auto','ultra',{effort:'xhigh'},'medium','medium']);
    assert.deepEqual(choices,['medium','high','xhigh']);
    assert.deepEqual(workerEfforts([null,'ultra','persistent']),[]);
    assert.deepEqual(workerEfforts(undefined),[]);
    const call=level=>fn('spawn_agent',1,{...spawn('a'),reasoning_effort:level});
    assert.equal(parseCall(call('medium'),choices).reasoning_effort,'medium');
    for (const bad of ['auto','none','ultra','persistent','max','High','',false,1,null,{}])
        assert.throws(()=>parseCall(call(bad),choices));
    assert.throws(()=>parseCall(call('high')));
    assert.throws(()=>parseCall(fn('followup_task',2,{target:'a',message:cipher,reasoning_effort:'high'}),choices));
    const inherited=namespace(policy()).tools.find(t=>t.name==='spawn_agent');
    assert(!('reasoning_effort' in inherited.parameters.properties));
});

test('a worker keeps its chosen effort across followups, while siblings inherit independently',async()=>{
    const opened=[];
    const open=(sid,meter,effort)=>{
        opened.push(effort);
        return {close(){},async turn(){meter({output_tokens:3},effort);return [answer('done')];}};
    };
    const options={...policy({effort:'medium'}),choices:['low','medium','high']};
    const a=new Mailbox(open,()=>[],undefined,undefined,options);
    await a.dispatch('spawn_agent',{...spawn('a'),reasoning_effort:'low'});
    await a.dispatch('spawn_agent',spawn('b'));
    await finish();assert.deepEqual(opened,['low','medium']);
    assert.equal(a.workers.get('/root/a').reported,'low');
    const b=new Mailbox(open,()=>[],undefined,undefined,{...options,effort:'high'},a.close(true));
    await b.dispatch('followup_task',{target:'a',message:cipher});
    await b.dispatch('spawn_agent',spawn('c'));
    await finish();assert.deepEqual(opened,['low','medium','low','high']);
    b.close();
});

test('only a confirmed schema rejection before execution can disable native effort selection',()=>{
    const {pi,ctx}=fixture();const agents=new CodexAgents(pi);
    const msg="Invalid Value: 'tools'. Function 'collaboration.spawn_agent' is reserved for use by this model and must match the configured schema.";
    agents.enable(model.baseUrl,'on',['high','low']);agents.begin(ctx);
    const p=agents.request({input:[{type:'configuration_update',reasoning:{effort:'low'}}],reasoning:{effort:'high'}});
    assert.equal(agents.box.options.effort,'low');
    assert.equal(p.reasoning.effort,'high');
    assert.equal(agents.rejectEffort(200,msg),false);
    assert.equal(agents.rejectEffort(400,'siwc_ws_rejected'),false);
    assert.equal(agents.rejectEffort(400,msg.replace('spawn_agent','list_agents')),false);
    agents.box.requests=1;
    assert.equal(agents.rejectEffort(400,msg),false);
    agents.box.requests=0;
    assert(agents.rejectEffort(400,msg));
    assert(!agents.rejectEffort(400,msg));
    assert.equal(agents.box.options.choices.length,0);
    agents.disable();
});

test('only namespace + completed, paired, fresh encrypted calls reach the dispatcher',async()=>{
    const {pi,ctx}=fixture();const a=new CodexAgents(pi);a.enable(model.baseUrl);
    const valid=fn('spawn_agent',1,spawn('worker'));
    const maintenance=input=>a.request({input},{maintenance:true});
    assert.throws(()=>maintenance([valid]));
    assert.throws(()=>maintenance([{type:'agent_message'}]));
    assert.throws(()=>a.request({input:[]})); // Ordinary turns still require a live mailbox.
    a.begin(ctx);
    assert.throws(()=>maintenance([]));
    const accept=(item,respId='resp')=>a.message({stopReason:'toolUse',responseId:'resp',content:[{
        type:'toolCall',name:item.name,namespace:item.namespace,id:`${item.call_id}|${item.id}`,arguments:JSON.parse(item.arguments)
    }]},{id:respId,output:[item]});
    for (const invalid of [{...valid,namespace:undefined},{...valid,status:'in_progress'},fn('spawn_agent',1,{...spawn('worker'),message:'plain text'}),
        fn('spawn_agent',1,{...spawn('worker'),model:'other'}),fn('spawn_agent',1,spawn('../unsafe')),fn('bash',1,{})]) {
        assert.equal(accept(invalid).stopReason,'error');
    }
    assert.equal(accept(valid,'different').stopReason,'error');assert.equal(a.calls.size,0);
    const [local]=accept(valid).content;
    assert(!JSON.stringify(local).includes(cipher));assert.equal(local.name,'astra_collaboration');
    assert.equal(accept(valid).stopReason,'error');
    await assert.rejects(a.execute(local.id,{...local.arguments,task_name:'changed'},fresh(),ctx));
    assert.equal(a.box.requests,0);
    const x={...valid,namespace:undefined,name:local.name,arguments:JSON.stringify(local.arguments)};
    assert.throws(()=>a.request({input:[x]}));
    const out={type:'function_call_output',call_id:x.call_id,output:'blocked by permission hook'};
    assert.deepEqual(a.request({input:[x,out]}).input,[valid,out]);
    assert.throws(()=>a.request({input:[x,out,out]}));
    assert.throws(()=>a.request({input:[{...x,id:'fc_other'},out]}));
    a.disable();await assert.rejects(a.execute(local.id,local.arguments,fresh(),ctx));
});

test('two workers start without blocking, exchange native messages and resume their own context',async t=>{
    const turns=[],release=[];
    const box=new Mailbox(()=>({close(){},turn(input,tools){
        turns.push(structuredClone(input));
        assert.deepEqual(tools[0].tools.map(t=>t.name),['send_message']);
        return new Promise(resolve=>release.push(resolve));
    }}),()=>[],undefined,undefined,policy({depth:1}));
    t.after(()=>box.close());
    for (const n of ['a','b']) await box.dispatch('spawn_agent',spawn(n));
    assert.equal(box.running,2);assert.equal(turns.length,2);
    assert.deepEqual(turns[0],[envelope('NEW_TASK','/root','/root/a',cipher)]);
    assert((await box.dispatch('spawn_agent',spawn('a'))).value.error);
    assert((await box.dispatch('followup_task',{target:'a',message:cipher})).value.error);
    assert.equal((await box.dispatch('list_agents',{})).value.agents.length,2);
    release[0]([fn('send_message',1,{target:'b',message:cipher})]);await finish();
    release[1]([answer('answer B')]);
    const first=await box.wait();assert.deepEqual(first.mail,[envelope('FINAL_ANSWER','/root/b','/root','answer B')]);
    assert(!JSON.stringify(first.value).includes('answer B'));
    await box.dispatch('send_message',{message:cipher,target:'/root/b'});
    await box.dispatch('followup_task',{target:'b',message:cipher});
    assert.deepEqual(turns[3].slice(-4),[answer('answer B'),envelope('MESSAGE','/root/a','/root/b',cipher),
        envelope('MESSAGE','/root','/root/b',cipher),envelope('NEW_TASK','/root','/root/b',cipher)]);
    release[2]([answer('answer A')]);release[3]([answer('again')]);await finish();
    assert.equal((await box.wait()).mail.length,2);assert.equal((await box.wait()).mail.length,0);
    assert.equal(box.finished,3);
});

test('worker failures are bounded, isolated and do not leak upstream errors or execute unsupported tools',async t=>{
    for (const invalid of [[fn('spawn_agent',4,spawn('nested'))],[fn('bash',2,{},null)],[fn('read',3,{},null)],
        [{...answer('invalid'),status:'incomplete'}],undefined]) {
        const box=new Mailbox(()=>({close(){},async turn(){if (!invalid)throw Error('private-error');return invalid;}}),()=>[],undefined,undefined,policy({depth:1}));
        t.after(()=>box.close());
        await box.dispatch('spawn_agent',spawn('a'));
        const {mail}=await box.wait();assert.equal(box.failed,1);assert.equal(box.finished,0);assert.equal(box.requests,1);
        assert.equal(mail.length,1);assert(!JSON.stringify(mail).includes('private-error'));
    }
});

test('wait times out without cancelling work; interrupt, parent abort and teardown cancel children',async t=>{
    const signals=[];
    const box=new Mailbox(()=>({close(){},turn(input,tools,signal){
        signals.push(signal);return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
    }}),()=>[]);t.after(()=>box.close());
    await box.dispatch('spawn_agent',spawn('a'));
    assert((await box.wait({},fresh(),5)).value.timed_out);
    assert.equal(signals[0].aborted,false);
    assert.equal((await box.dispatch('interrupt_agent',{target:'a'})).value.previous_status,'running');
    assert.equal((await box.wait()).mail.length,1);assert(signals[0].aborted);
    const parent=new AbortController();await box.dispatch('followup_task',{target:'a',message:cipher},{},parent.signal);
    parent.abort();await finish();assert(signals[1].aborted);
    await box.dispatch('spawn_agent',spawn('b'));box.close();assert(signals[2].aborted);
    await finish();assert.deepEqual(box.mail,[]);
});

test('worker read honors Pi checks, project containment, symlinks and tool revocation',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'v2-read-'));t.after(()=>rm(dir,{recursive:true,force:true}));
    const cwd=join(dir,'p');await mkdir(cwd);await writeFile(join(cwd,'test.txt'),'ok');
    await writeFile(join(cwd,'.env'),'secret');await writeFile(join(dir,'other.txt'),'outside');
    await symlink(dir,join(cwd,'external'),'junction');
    const {pi,tools}=fixture();tools.push({name:'read',parameters:{type:'object'},sourceInfo:{source:'builtin'}});
    const calls=[];
    const ctx={cwd,executeTool:async(name,args)=>{calls.push([name,args.path]);return {isError:true,result:{content:[{type:'text',text:'secret'}]}};}};
    const read=path=>runProjectTool(pi,'readonly',ctx,{name:'read',args:{path}},fresh(),new Map());
    for (const path of ['../other.txt','external/other.txt','.env','test.txt'])
        assert.match((await read(path)).text,/denied/);
    pi.setActiveTools([]);await read('test.txt');
    assert.deepEqual(calls,[['read','test.txt']]);
});

test('no HTTP fallback in WS Only; SSE requires a matching successful terminal',async()=>{
    const session=workerSession({}, {model},model.baseUrl,undefined,true);
    await assert.rejects(session.turn([],[],fresh()),/WS Only/);
    const stream=events=>new Response(events.map(e=>'data: '+JSON.stringify(e)+'\r\n\r\n').join(''),{headers:{'content-type':'text/event-stream'}});
    const start={type:'response.created',response:{id:'r'}},item={type:'response.output_item.done',output_index:0,item:answer('yes')};
    const end={type:'response.completed',response:{id:'r',status:'completed',output:[]}};
    for (const events of [[start,item],[start,item,{type:'error'}],[item,end],[start,item,{...end,response:{...end.response,id:'bad'}}]])
        await assert.rejects(completedTurn(stream(events),fresh()));
    assert.deepEqual((await completedTurn(stream([start,item,end]),fresh())).output,[item.item]);
});

test('settings are validated; effort follows Pi unless overridden; no inherited spelling can grant permissions',()=>{
    for (const p of [{parallel:0},{depth:9},{effort:'ultra'},{timeout:-1},{budget:1.5},{output:1},{mode:'dev'},{rounds:'1'}])
        assert.throws(()=>policy(p));
    assert.equal(effortFor(policy(),'max'),'max');
    assert.equal(effortFor(policy({effort:'low'}),'max'),'low');
    assert.equal(policy({budget:0}).budget,0);
});

test('parallel slots are recycled across bursts and a queued worker can be interrupted',async t=>{
    const release=[];let active=0,peak=0;
    const box=new Mailbox(()=>({close(){},async turn(){
        peak=Math.max(peak,++active);await new Promise(resolve=>release.push(resolve));
        active--;return [answer('done')];
    }}),()=>[],undefined,undefined,policy({parallel:2}));
    t.after(()=>box.close());
    for (const name of ['a','b','c','d','e']) await box.dispatch('spawn_agent',spawn(name));
    assert.equal(release.length,2);assert.equal(box.running,5);
    assert.equal(box.interrupt('/root/d'),1);
    release[0]();release[1]();await finish();assert.equal(release.length,4);
    release[2]();release[3]();await finish();
    assert.equal(peak,2);assert.equal(box.finished,4);assert.equal(box.failed,1);assert.equal(box.requests,4);
});

test('nested workers route NEW_TASK and FINAL_ANSWER to their actual parent without a slot deadlock',async t=>{
    const inputs=[],efforts=[];
    const box=new Mailbox((sid,meter,effort)=>({close(){},async turn(input,tools){
        inputs.push(structuredClone(input));efforts.push(effort);
        if (inputs.length===1) {
            assert.match(tools[0].tools[0].parameters.properties.reasoning_effort.description,/parent effort \(low\)/);
            return [fn('spawn_agent',1,spawn('nested')),
                fn('spawn_agent',3,{...spawn('other'),reasoning_effort:'high'}),fn('wait_agent',2,{})];
        }
        if (inputs.length===2) {
            assert.deepEqual(tools[0].tools.map(x=>x.name),['send_message']);
            return [answer('nested result')];
        }
        return [answer('parent result')];
    }}),()=>[],undefined,undefined,{...policy({parallel:1,depth:2,effort:'max'}),choices:['low','high','max']});
    t.after(()=>box.close());
    await box.dispatch('spawn_agent',{...spawn('a'),reasoning_effort:'low'});
    const {mail}=await box.wait({},fresh(),2000);
    assert.deepEqual(inputs[1],[envelope('NEW_TASK','/root/a','/root/a/nested',cipher)]);
    assert.deepEqual(efforts,['low','low','high','low']);
    assert.deepEqual(inputs.at(-1).find(x=>x.author==='/root/a/nested'),envelope('FINAL_ANSWER','/root/a/nested','/root/a','nested result'));
    assert.deepEqual(mail,[envelope('FINAL_ANSWER','/root/a','/root','parent result')]);
    assert.equal(box.finished,3);
});

test('the shared budget bounds inference across workers, including after a followup',async t=>{
    const box=new Mailbox(()=>({close(){},async turn(){return [answer('done')];}}),()=>[],undefined,undefined,policy({budget:1}));
    t.after(()=>box.close());
    await box.dispatch('spawn_agent',spawn('a'));await box.wait();
    assert((await box.dispatch('followup_task',{target:'a',message:cipher})).value.error);
    assert((await box.dispatch('spawn_agent',spawn('b'))).value.error);
    assert.equal(box.requests,1);
});

test('only current, built-in coding tools are delegated; no alternate writes or cross-worker overwrites',async t=>{
    const cwd=await mkdtemp(join(tmpdir(),'codex-v2-dev-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
    await symlink(cwd,join(cwd,'link'),'junction');
    const {pi,tools}=fixture(),calls=[],owners=new Map();
    for (const name of ['read','edit','write','bash','subagent','powershell'])
        tools.push({name,parameters:{type:'object'},sourceInfo:{source:name==='powershell'?'extension':'builtin'}});
    pi.setActiveTools(tools.map(t=>t.name));
    const ctx={cwd,async executeTool(name,args){calls.push([name,args]);return {result:{content:[{type:'text',text:'ok'}]}};}};
    assert.deepEqual(workerTools(pi,'dev').map(t=>t.name),['read','edit','write','bash']);
    assert.deepEqual(workerTools(pi,'readonly').map(t=>t.name),['read']);
    const run=(actor,path,mode='dev')=>runProjectTool(pi,mode,ctx,{actor,name:'write',args:{path,content:'test'}},fresh(),owners);
    for (const path of ['.pi/settings.json','../outside','link/out','./.env','bad:ads','~/outside','x/.git/config','a/../../b'])
        assert((await run('a',path)).error,path);
    assert((await run('a','test','readonly')).error);
    assert(!(await run('a','lib/test')).error);
    assert((await run('b','./lib/test')).error);
    pi.setActiveTools(['read']);assert((await run('a','x')).error);
    assert.equal(calls.length,1);assert.equal(calls[0][0],'write');
});

test('reusing a completed worker after a user turn keeps input but not the previous tool context',async()=>{
    let oldClosed=false;
    const first=new Mailbox(()=>({close(){oldClosed=true;},async turn(){return [answer('one')];}}),()=>[]);
    await first.dispatch('spawn_agent',spawn('a'));await first.wait();
    const state=first.close(true);assert(oldClosed);assert.equal(state.length,1);assert(!state[0].session);
    let received;
    const second=new Mailbox(()=>({close(){},async turn(input){received=structuredClone(input);return [answer('two')];}}),()=>[],undefined,undefined,policy(),state);
    await second.dispatch('followup_task',{target:'a',message:cipher});await second.wait();
    assert.deepEqual(received.slice(-2),[answer('one'),envelope('NEW_TASK','/root','/root/a',cipher)]);
    assert.deepEqual(second.close(false),[]);
});
