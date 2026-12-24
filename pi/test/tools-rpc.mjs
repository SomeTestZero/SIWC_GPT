// PI_TEST_CLI=<pi>/dist/bundle/cli.js node pi/test/tools-rpc.mjs
// Real Pi, disposable profile, local mock Responses SSE and WebSocket (no accounts).
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {API,MODEL,PROVIDER} from '../siwc-astra/protocol.mjs';
import {grammar} from '../siwc-astra/patch.mjs';

assert(process.env.PI_TEST_CLI,'Set PI_TEST_CLI');
const cli=resolve(process.env.PI_TEST_CLI);
const {WebSocketServer}=createRequire(cli)('ws');
const ext=process.env.PI_TEST_EXTENSION || fileURLToPath(new URL('../siwc-astra/index.ts',import.meta.url));
const fixture=`export default pi=>{
    const parameters={type:'object',properties:{},additionalProperties:false};
    const result=text=>({content:[{type:'text',text}],details:{}});
    // Same optional, unique array as the real Pi subagent tool. Both upstreams
    // reject additional_tools containing it when strict is absent or true.
    const uniqueParams={type:'object',properties:{task:{type:'string'},tools:{type:'array',uniqueItems:true,
        items:{type:'string'},maxItems:256}},required:['task']};
    pi.registerTool({name:'subagent',label:'Subagent',description:'Synthetic only',parameters:uniqueParams,async execute(){throw Error('not for use')}});
    pi.registerTool({name:'hidden_fixture',exposure:'hidden',label:'Hidden',description:'Quasar',parameters,async execute(){throw Error('hidden')}});
    pi.registerTool({name:'badge_lookup',exposure:'deferred',label:'Badge',description:'Quasar badge lookup',parameters,
        async execute(){
            pi.registerTool({name:'extra_fixture',label:'Extra',description:'Late tool',parameters,async execute(){return result('late')}});
            return result('badge-556');
        }});
    pi.on('tool_call',e=>{if(e.toolName==='edit'&&e.input.path==='denied.txt')return {block:true,reason:'Denied by fixture'}});
};`;
const search={id:'ts_1',call_id:'call_1',type:'tool_search_call',status:'completed',execution:'client',arguments:{query:'Quasar',limit:1}};
const fn=(name,n)=>({id:'fc_'+n,call_id:'call_'+n,type:'function_call',status:'completed',name,arguments:'{}'});
const patch=(name,n)=>({id:'ctc_'+n,call_id:'call_'+n,type:'custom_tool_call',name:'astra_patch',status:'completed',
    input:`*** Begin Patch\n*** Update File: ${name}\n@@\n-before\n+after\n*** End Patch`});
const answer=n=>({id:'msg_'+n,type:'message',status:'completed',role:'assistant',phase:'final_answer',
    content:[{type:'output_text',text:'OK',annotations:[]}]});
const defs=req=>[...(req.tools??[]),...req.input.flatMap(x=>x.type==='additional_tools'?x.tools:[])];

for (const ws of [false,true]) {
    const tmp=await mkdtemp(join(tmpdir(),'astra-tools-'));
    const requests=[],errors=[],notes=[],executed=[],queue=[];
    const children=[],workerReplies=[],routes=[];
    let workerKey,rejectSchema=false,expectedRejection=false,handshakes=0,validCatalog=true;
    const rejected=[];
    function respond(body,send,headers) {
        routes.push(headers['x-siwc-upstream']);
        const isChild=body.input.some(i=>i.type==='agent_message' && i.recipient==='/root/check') ||
            (workerKey && body.prompt_cache_key===workerKey);
        if (isChild) workerKey=body.prompt_cache_key;
        (isChild?children:requests).push(body);
        const id=isChild?'worker_'+children.length:'resp_'+requests.length;
        const pending=isChild?workerReplies:queue;
        if (!pending.length) errors.push('unexpected inference');
        const next=pending.shift()??[answer(id)];
        const output=typeof next==='function'?next(body):next;
        send({type:'response.created',response:{id,model:MODEL,status:'in_progress',output:[]}});
        output.forEach((item,output_index)=>{
            send({type:'response.output_item.added',output_index,item});
            send({type:'response.output_item.done',output_index,item});
        });
        send({type:'response.completed',response:{id,model:MODEL,status:'completed',output,reasoning:body.reasoning,usage:{input_tokens:28,output_tokens:4}}});
    }
    const server=createServer(async(req,res)=>{
        if(req.headers.authorization!=='Bearer fixture')return res.writeHead(401).end();
        if(req.url.startsWith('/v1/capabilities?')) {
            handshakes++;
            return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
            object:'siwc.capabilities',model:MODEL,version:1,features:{route_selection:true,websocket_delta:ws},
            routes:{codex:{listed:true,source:validCatalog?'upstream':'siwc_fallback',metadata:{multi_agent_version:'v2',
                supported_reasoning_levels:['low','medium','ultra',{effort:'max'},'persistent']}},siwc:{listed:true,metadata:{}}}}));
        }
        if(ws || req.url!=='/v1/responses'){errors.push('unexpected HTTP');res.writeHead(400).end();return;}
        let raw='';for await(const b of req)raw+=b;
        if (rejectSchema) {
            rejectSchema=false;rejected.push(JSON.parse(raw));
            res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{type:'upstream_error',code:400,
                message:"Invalid Value: 'tools'. Function 'collaboration.spawn_agent' is reserved for use by this model and must match the configured schema."}}));
            return;
        }
        res.writeHead(200,{'content-type':'text/event-stream'});
        respond(JSON.parse(raw),event=>res.write('data: '+JSON.stringify(event)+'\n\n'),req.headers);
        res.end('data: [DONE]\n\n');
    });
    const sockets=new WebSocketServer({server,path:'/v1/responses'});
    sockets.on('connection',(socket,req)=>{
        if(!ws || req.headers.authorization!=='Bearer fixture'){errors.push('bad WS');socket.close();return;}
        socket.on('message',raw=>respond(JSON.parse(raw),e=>socket.send(JSON.stringify(e)),req.headers));
    });
    let child;
    try {
        server.listen(0,'127.0.0.1');await once(server,'listening');
        const model={id:MODEL,reasoning:true,input:['text','image'],contextWindow:872000,maxTokens:128000,
            compat:{supportsStrictMode:false,supportsDeveloperRole:false}};
        const provider={baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:API,apiKey:'fixture',models:[model]};
        await writeFile(join(tmp,'models.json'),JSON.stringify({providers:{[PROVIDER]:provider}}));
        await writeFile(join(tmp,'settings.json'),JSON.stringify({retry:{enabled:!ws,maxRetries:1},defaultTools:['+codemode']}));
        const file=join(tmp,'siwc-astra.json');
        const prefs=async()=>JSON.parse(await readFile(file,'utf8'));
        const enabled={ws:ws?'only':false,fast:false,compact:'codex',toolSearch:'client',additionalTools:true,grammar:true,other:'keep'};
        await writeFile(file,JSON.stringify(enabled));
        await writeFile(join(tmp,'fixture.ts'),fixture);
        for(const f of ['demo.txt','denied.txt']) await writeFile(join(tmp,f),'before\r\n');
        const env={PI_OFFLINE:'1',HOME:tmp,USERPROFILE:tmp,TEMP:tmp,TMP:tmp,PI_CODING_AGENT_DIR:tmp};
        for(const k of ['PATH','SystemRoot','SYSTEMROOT','WINDIR','ComSpec','PATHEXT'])if(process.env[k])env[k]=process.env[k];
        child=spawn(process.execPath,[cli,'--offline','--approve','--agent-dir',tmp,'--mode','rpc','--no-session','--no-context-files',
            '--no-prompt-templates','--no-themes','--no-skills','--provider',PROVIDER,'--model',MODEL,'-e',ext,'-e',join(tmp,'fixture.ts')],
            {cwd:tmp,env,stdio:'pipe'});
        child.stderr.pipe(process.stderr);
        const pending=new Map();let n=0;
        const diagnostics=()=>JSON.stringify({notes,errors,executed,requests:requests.map(r=>[!!r.previous_response_id,r.tools?.map(t=>t.type),
            r.input.map(x=>[x.type??x.role,x.name,x.tools?.map(t=>t.name)])])});
        createInterface({input:child.stdout}).on('line',line=>{
            const e=JSON.parse(line);
            if(e.type==='extension_error')errors.push(e.error);
            if(e.type==='extension_ui_request'&&e.method==='notify')notes.push(e.message);
            if(e.type==='message_end'&&e.message?.stopReason==='error') {
                if (expectedRejection && e.message.errorMessage?.includes('collaboration.spawn_agent')) expectedRejection=false;
                else errors.push(e.message.errorMessage);
            }
            if(e.type==='tool_execution_start')executed.push(e.toolName);
            if(e.type==='tool_execution_end'&&e.isError&&!JSON.stringify(e.result).includes('Denied by fixture'))errors.push(e.result.content[0]?.text);
            if(e.type==='response')pending.get(e.id)?.(e);
            if(e.type==='agent_settled')pending.get('done')?.(e);
        });
        function wait(k){return new Promise((ok,fail)=>{
            const t=setTimeout(()=>fail(Error('timeout '+diagnostics())),14000);
            pending.set(k,e=>{clearTimeout(t);pending.delete(k);ok(e);});
        });}
        async function newSession(){
            const id=String(++n),reply=wait(id);
            child.stdin.write(JSON.stringify({id,type:'new_session'})+'\n');
            const r=await reply;assert(r.success,r.error);
        }
        async function prompt(message,...items){
            queue.push(...items);const id=String(++n),reply=wait(id),done=items.length?wait('done'):undefined;
            child.stdin.write(JSON.stringify({id,type:'prompt',message})+'\n');
            const [r]=await Promise.all([reply,done]);assert(r.success,r.error);assert(!errors.length&&!queue.length,diagnostics());
        }
        await prompt('/astra-tools status');
        assert.match(notes.at(-1),/client.*additionalTools=true.*grammar=true.*补丁 开/,diagnostics());
        assert.deepEqual(await prefs(),enabled);
        assert.equal(requests.length,0);
        await prompt('fixture',[search],[fn('badge_lookup',2)],[patch('demo.txt',3)],[answer(4)]);
        assert.deepEqual(executed,['tool_search','badge_lookup','astra_patch','edit']);
        const [one,two,three,four]=requests;
        assert.equal(one.tools.filter(t=>t.type==='tool_search'&&t.execution==='client').length,1);
        assert(!defs(one).some(t=>['tool_search','badge_lookup','hidden_fixture'].includes(t.name)));
        assert.equal(defs(one).find(t=>t.name==='astra_patch')?.format?.definition,grammar);
        assert.equal(defs(one).find(t=>t.name==='codemode')?.format?.syntax,'lark');
        const sub=one.input.flatMap(x=>x.type==='additional_tools'?x.tools:[]).find(t=>t.name==='subagent');
        assert.equal(sub.parameters.properties.tools.uniqueItems,true);
        assert.equal(sub.strict,false,'additional_tools must opt out of implicit strict compilation');
        if(ws)assert.deepEqual(requests.map(x=>x.previous_response_id),[undefined,'resp_1','resp_2','resp_3'],diagnostics());
        else assert.deepEqual(two.input.find(x=>x.type==='tool_search_call'),search);
        const loaded=two.input.find(x=>x.type==='tool_search_output');
        assert.equal(loaded.call_id,'call_1');assert.deepEqual(loaded.tools.map(t=>t.name),['badge_lookup'],diagnostics());
        assert.equal(loaded.tools[0].strict,false);
        assert(!defs(two).some(t=>t.name==='badge_lookup'));
        assert(three.input.some(x=>x.type==='additional_tools'&&x.tools.some(t=>t.name==='extra_fixture'&&t.strict===false)));
        assert(four.input.some(x=>x.type==='custom_tool_call_output'&&x.call_id==='call_3'));
        assert.equal(await readFile(join(tmp,'demo.txt'),'utf8'),'after\r\n');
        await prompt('permission test',[patch('denied.txt',5)],[answer(6)]);
        assert.equal(await readFile(join(tmp,'denied.txt'),'utf8'),'before\r\n');
        assert(JSON.stringify(requests.at(-1)).includes('Denied by fixture'));
        await prompt('/astra-tools server read');
        assert.match(notes.at(-1),/server.*read/);
        assert.deepEqual(await prefs(),{...enabled,toolSearch:'server read'});
        await prompt('/astra-reset');await prompt('/astra-tools status');assert.match(notes.at(-1),/server read/);
        const hosted=body=>[
            {...search,id:'ts_server',call_id:null,execution:'server',arguments:{query:'read'}},
            {type:'tool_search_output',id:'tso_server',call_id:null,execution:'server',status:'completed',
                tools:[body.tools.find(t=>t.name==='read')]},
            {...fn('read',7),arguments:JSON.stringify({path:'demo.txt'})},
        ];
        await prompt('hosted search',hosted,[answer(8)]);
        const [first,last]=requests.slice(-2);
        assert(first.tools.some(t=>t.type==='tool_search'&&t.execution==='server'));
        assert(first.tools.some(t=>t.name==='read'&&t.defer_loading&&t.strict===false));
        if(ws)assert.equal(last.previous_response_id,'resp_7',diagnostics());
        else assert.deepEqual(last.input.slice(-4,-1),hosted(first));
        assert.equal(last.input.at(-1).type,'function_call_output');
        await prompt('/astra-tools off');await prompt('ordinary',[answer(9)]);
        assert(!defs(requests.at(-1)).some(t=>['astra_patch','badge_lookup','tool_search'].includes(t.name)||t.type==='tool_search'));
        assert(defs(requests.at(-1)).some(t=>t.name==='extra_fixture'));
        const off={...enabled,toolSearch:'off',grammar:false,additionalTools:false};
        assert.deepEqual(await prefs(),off);
        await prompt('/astra-tools grammar on');await prompt('only grammar',[answer(10)]);
        assert.deepEqual(await prefs(),{...off,grammar:true});
        assert(requests.at(-1).tools.some(t=>t.name==='astra_patch'&&t.type==='custom'));
        assert(!requests.at(-1).input.some(x=>x.type==='additional_tools'));
        await prompt('/astra-tools grammar off');await prompt('/astra-tools additional on');
        await prompt('only incremental',[answer(11)]);
        assert.deepEqual(await prefs(),{...off,additionalTools:true});
        assert(requests.at(-1).input.some(x=>x.type==='additional_tools'));
        assert(!defs(requests.at(-1)).some(t=>['tool_search','custom'].includes(t.type)));
        await prompt('/astra-tools additional off');await prompt('/astra-tools search client');
        await prompt('only search',[{...search,id:'ts_12',call_id:'call_12'}],[answer(13)]);
        assert.deepEqual(await prefs(),{...off,toolSearch:'client'});
        assert(!requests.at(-1).input.some(x=>x.type==='additional_tools'));
        assert(requests.at(-1).input.some(x=>x.type==='tool_search_output'&&x.tools[0]?.name==='badge_lookup'),diagnostics());
        assert(!requests.at(-1).tools.some(t=>t.name==='badge_lookup'));
        await prompt('/astra-tools on');assert.deepEqual(await prefs(),enabled);
        await prompt('/astra-tools search off');await prompt('/astra-reset');await prompt('/astra-tools status');
        assert.match(notes.at(-1),/搜索 off.*additionalTools=true.*grammar=true/);
        assert.deepEqual(await prefs(),{...enabled,toolSearch:'off'});
        await prompt('/astra-tools server hidden_fixture');await prompt('/astra-tools invalid');
        assert.deepEqual(await prefs(),{...enabled,toolSearch:'off'});
        console.log(`PASS: Pi ${ws?'WS Only + delta':'SSE'} search, late tools, native grammar, edit permissions, persistent individual toggles`);

        await prompt('/astra-tools on');
        await prompt('/astra-agents readonly');
        assert.match(notes.at(-1),/已启用 Codex V2/,diagnostics());
        assert.deepEqual(await prefs(),{...enabled,agentMode:'readonly'});
        await prompt('/astra-route siwc');assert.match(notes.at(-1),/astra-agents off/);
        const cipher='gAAAA'+'o'.repeat(100);
        const spawnAgent={...fn('spawn_agent',40),namespace:'collaboration',arguments:JSON.stringify({task_name:'check',message:cipher})};
        const waitAgent={...fn('wait_agent',41),namespace:'collaboration'};
        const start=requests.length;
        const preflight=handshakes;
        await newSession();await prompt('/astra-agents status');
        assert.match(notes.at(-1),/下一次普通任务前验证.*默认 readonly/,diagnostics());
        assert.equal(handshakes,preflight);
        routes.length=0;executed.length=0;
        workerReplies.push([{...fn('read',42),arguments:'{"path":"demo.txt"}'}],[answer(43)]);
        await prompt('native fixture',[spawnAgent],[waitAgent],[answer(44)]);
        assert.equal(handshakes,preflight+1,'share one handshake with WS; no startup network');
        const [root,afterSpawn,afterWait]=requests.slice(start);
        assert.equal(requests.length-start,3,diagnostics());
        assert.deepEqual(routes,Array(5).fill('codex'));
        const collab=root.tools.find(t=>t.type==='namespace' && t.name==='collaboration');
        assert.equal(collab.tools.find(t=>t.name==='spawn_agent').parameters.properties.message.encrypted,true);
        assert(!defs(root).some(t=>['subagent','subagent_models','astra_collaboration'].includes(t.name)));
        assert(!root.multi_agent);
        assert.deepEqual(executed,['astra_collaboration','astra_collaboration','read']);
        assert.equal(children.length,2);
        assert.notEqual(workerKey,root.prompt_cache_key);
        assert.deepEqual(children[0].input,[{type:'agent_message',author:'/root',recipient:'/root/check',content:[
            {type:'input_text',text:'Message Type: NEW_TASK\nTask name: /root/check\nSender: /root\nPayload:\n'},
            {type:'encrypted_content',encrypted_content:cipher}]}]);
        assert.deepEqual(children[0].tools.map(t=>t.name),['collaboration','read']);
        assert.match(children[1].input.at(-1).output,/after/);
        if (ws) {
            assert.equal(children[1].previous_response_id,'worker_1');
            assert(afterSpawn.previous_response_id && afterWait.previous_response_id);
        } else {
            assert.deepEqual(afterWait.input.find(t=>t.call_id==='call_40'),spawnAgent);
            assert.deepEqual(afterWait.input.find(t=>t.call_id==='call_41'),waitAgent);
        }
        assert.deepEqual(afterWait.input.at(-1),{type:'agent_message',author:'/root/check',recipient:'/root',
            content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/check\nPayload:\nOK'}]});
        await prompt('/astra-agents status');assert.match(notes.at(-1),/成功 1 .*已回传 1/);
        await prompt('/astra-agents off');assert.deepEqual(await prefs(),{...enabled,agentMode:'off'});
        validCatalog=false;
        await prompt('/astra-agents on');assert.match(notes.at(-1),/未开启/);
        assert.deepEqual(await prefs(),{...enabled,agentMode:'off'});
        validCatalog=true;
        await newSession();await prompt('back to ordinary',[answer(45)]);
        const ordinary=requests.at(-1);
        assert(defs(ordinary).some(t=>t.name==='subagent'));
        assert(!defs(ordinary).some(t=>t.name==='collaboration'));
        assert(!JSON.stringify(ordinary).includes(cipher) && !ordinary.input.some(t=>t.type==='agent_message'));
        assert.equal(routes.at(-1),undefined);
        console.log(`PASS: Pi ${ws?'WS Only':'SSE'} Codex V2 encrypted spawn, worker read, wait, native answer and generic restoration`);

        await prompt('/astra-agents parallel 3');await prompt('/astra-agents depth 1');await prompt('/astra-agents effort high');
        await prompt('/astra-agents timeout 0');
        await prompt('/astra-agents parallel 0');assert.match(notes.at(-1),/无效/);
        assert.equal((await prefs()).agentOptions.parallel,3);
        assert.equal((await prefs()).agentOptions.effort,'high');
        const custom=await prefs();
        const priorEffort=ordinary.reasoning.effort;
        await prompt('/astra-agents on');assert.match(notes.at(-1),/自主开发.*按任务选档/);
        assert.deepEqual(await prefs(),{...custom,agentMode:'on'});
        await prompt('/astra-agents invalid');await prompt('/astra-agents list');
        assert.deepEqual(await prefs(),{...custom,agentMode:'on'});
        await newSession();await prompt('/astra-agents status');assert.match(notes.at(-1),/默认 on/);
        validCatalog=false;
        const beforeAbort=requests.length,doneAbort=wait('done');
        await prompt('unavailable saved mode');await doneAbort;
        assert.equal(requests.length,beforeAbort);assert.match(notes.at(-1),/未开启/);
        assert.equal((await prefs()).agentMode,'on');
        validCatalog=true;
        await prompt('/astra-agents off');assert.deepEqual(await prefs(),custom);
        await prompt('/astra-agents on');await newSession();
        await prompt('/astra-reset');await prompt('/astra-agents status');
        assert.match(notes.at(-1),/下一次普通任务前验证.*默认 on/);
        const before=children.length;
        await prompt('simple question',[answer(46)]);
        assert.equal(children.length,before);
        assert.equal(requests.at(-1).reasoning.effort,priorEffort);
        const spawnSpec=requests.at(-1).tools.find(t=>t.name==='collaboration').tools.find(t=>t.name==='spawn_agent');
        assert.equal(spawnSpec.parameters.properties.reasoning_effort.type,'string');
        assert(!spawnSpec.parameters.required.includes('reasoning_effort'));
        assert.equal(requests.at(-1).tool_choice,undefined);
        assert(requests.at(-1).tools.some(t=>t.name==='collaboration'));
        assert(!defs(requests.at(-1)).some(t=>t.name==='subagent'));
        const local=(name,n,args)=>({...fn(name,n),arguments:JSON.stringify(args)});
        const replacements=[{oldText:'FIRST',newText:'SECOND'}];
        const devStart=children.length;
        executed.length=0;
        workerReplies.push([local('write',50,{path:'generated.txt',content:'FIRST'}),
            local('edit',51,{path:'generated.txt',edits:replacements}),
            local('edit',52,{path:'denied.txt',edits:[{oldText:'before',newText:'blocked'}]}),
            local('bash',53,{command:'echo v2-cli-test'})],[answer(54)]);
        const chosen=priorEffort==='low'?'medium':'low';
        const selected={...spawnAgent,id:'fc_dev',call_id:'call_dev',
            arguments:JSON.stringify({task_name:'check',message:cipher,reasoning_effort:chosen})};
        await prompt('development',[selected],
            [{...waitAgent,id:'fc_devwait',call_id:'call_devwait'}],[answer(55)]);
        assert.deepEqual(executed,['astra_collaboration','astra_collaboration','write','edit','edit','bash']);
        assert.equal(await readFile(join(tmp,'generated.txt'),'utf8'),'SECOND');
        assert.match(await readFile(join(tmp,'denied.txt'),'utf8'),/before/);
        const dev=children[devStart];
        assert(children.slice(devStart).every(r=>r.reasoning.effort===chosen));
        assert(requests.slice(-3).every(r=>r.reasoning.effort===priorEffort));
        if (!ws) assert.deepEqual(requests.at(-1).input.find(x=>x.call_id==='call_dev'),selected);
        assert.deepEqual(dev.tools[0].tools.map(x=>x.name),['send_message']);
        assert(!dev.tools.some(t=>['subagent','astra_collaboration','codemode'].includes(t.name)));
        assert.match(children.at(-1).input.at(-1).output,/v2-cli-test/);
        assert.match(children.at(-1).input.at(-2).output,/Denied by fixture/);
        await prompt('/astra-agents list');assert.match(notes.at(-1),/\/root\/check/);
        assert(notes.at(-1).includes(chosen+'（模型指定） · 回报 '+chosen));
        // A maintenance turn after real collaboration uses redacted Pi receipts.
        // It must neither expose the team to the model nor discard idle workers.
        const team=notes.at(-1),compact={type:'compaction',id:'cmp_team',encrypted_content:'team-window'};
        const counts=[requests.length,children.length,executed.length];
        await prompt('/astra-compact now',[compact,answer(67)]);
        assert.match(notes.at(-1),/已确认本次原生加密压缩/,diagnostics());
        assert.deepEqual([requests.length-1,children.length,executed.length],counts);
        const manual=requests.at(-1);
        assert.equal(routes.at(-1),'codex');
        assert.equal(manual.previous_response_id,undefined);
        assert.equal(manual.context_management[0].compact_threshold,2048);
        assert.equal(manual.reasoning.effort,'low');
        assert.deepEqual(defs(manual),[]);
        assert(!manual.input.some(x=>x.type==='agent_message'||x.namespace==='collaboration'));
        assert(!JSON.stringify(manual).includes(cipher));
        await prompt('/astra-compact now',[answer(70)]);
        assert.match(notes.at(-1),/本次未确认原生压缩/);
        assert(requests.at(-1).input.some(x=>x.id===compact.id));
        await prompt('/astra-agents list');assert.equal(notes.at(-1),team);
        assert.deepEqual(await prefs(),{...custom,agentMode:'on'});
        workerReplies.push([answer(56)]);
        await prompt('follow up',[{...fn('followup_task',57),namespace:'collaboration',arguments:JSON.stringify({target:'check',message:cipher})}],
            [{...waitAgent,id:'fc_again',call_id:'call_again'}],[answer(58)]);
        const resumed=requests.at(-3);
        assert(resumed.input.some(x=>x.id===compact.id),diagnostics());
        assert(!resumed.input.some(x=>x.call_id==='call_dev'));
        assert.equal(resumed.reasoning.effort,priorEffort);
        assert.equal(resumed.context_management[0].compact_threshold,784800);
        assert(resumed.tools.some(t=>t.name==='collaboration'));
        assert.equal(children.at(-1).prompt_cache_key,dev.prompt_cache_key);
        assert.equal(children.at(-1).reasoning.effort,chosen);
        assert.equal(children.at(-1).previous_response_id,undefined);
        assert(children.at(-1).input.some(x=>x.id==='msg_54'));
        await prompt('/astra-agents clear');await prompt('/astra-agents list');assert.match(notes.at(-1),/暂无/);
        workerReplies.push([answer(64)]);
        await prompt('inherited',[{...spawnAgent,id:'fc_follow',call_id:'call_follow'}],
            [{...waitAgent,id:'fc_waitfollow',call_id:'call_waitfollow'}],[{...compact,id:'cmp_private'},answer(65)]);
        // A window made before the delegated task survives it. A replacement
        // made over task-only ciphertext must not survive redaction at settle.
        assert(requests.at(-3).input.some(x=>x.id===compact.id),'lost the pre-task compaction');
        assert.equal(children.at(-1).reasoning.effort,priorEffort);
        await prompt('after redaction',[answer(69)]);
        assert(!requests.at(-1).input.some(x=>x.type==='compaction' || x.type==='agent_message'));
        assert(!JSON.stringify(requests.at(-1)).includes(cipher));
        await prompt('/astra-agents list');assert.match(notes.at(-1),/跟随父级/);
        await prompt('/astra-agents off');await prompt('ordinary again',[answer(59)]);
        assert.equal(requests.at(-1).reasoning.effort,priorEffort);
        assert(defs(requests.at(-1)).some(t=>t.name==='subagent'));
        assert.deepEqual(await prefs(),custom);
        assert.equal(custom.agentOptions.effort,'high');
        await prompt('/astra-agents on');await prompt('/astra-agents effort high');
        assert.deepEqual(await prefs(),{...custom,agentMode:'dev'});
        await prompt('/astra-agents dev');assert.deepEqual(await prefs(),{...custom,agentMode:'dev'});
        await newSession();await prompt('/astra-route siwc');await prompt('explicit SIWC',[answer(60)]);
        assert.equal(routes.at(-1),'siwc');assert(!defs(requests.at(-1)).some(t=>t.name==='collaboration'));
        assert.equal((await prefs()).agentMode,'dev');
        await prompt('/astra-route auto');await prompt('/astra-reset');
        validCatalog=false;
        const beforeManual=requests.length;
        await prompt('/astra-compact now');
        assert.equal(requests.length,beforeManual,'failed V2 preflight must not send maintenance via SIWC');
        validCatalog=true;
        const checks=handshakes;
        await prompt('/astra-compact now',[{...compact,id:'cmp_first'},answer(68)]);
        assert.equal(handshakes,checks+1);
        assert.equal(routes.at(-1),'codex');
        assert.deepEqual(defs(requests.at(-1)),[]);
        await prompt('restored dev',[answer(61)]);
        assert.equal(handshakes,checks+1);
        assert(requests.at(-1).input.some(x=>x.id==='cmp_first'),diagnostics());
        assert.equal(routes.at(-1),'codex');assert(defs(requests.at(-1)).some(t=>t.name==='collaboration'));
        await prompt('/astra-agents status');assert.match(notes.at(-1),/自定义开发.*默认 dev/);
        await prompt('/astra-agents off');
        console.log('PASS: validated modes survive session replacement, honor SIWC and share the WS handshake');
        console.log('PASS: Codex-only manual compaction, worker reuse, safe replay across delegation and after reset');
        console.log('PASS: native development write + edit + denial + shell, chosen and inherited effort, cross-turn followup and cleanup');
        if (!ws) {
            await prompt('/astra-agents on');
            rejectSchema=expectedRejection=true;
            const priorExecutions=executed.length;
            await prompt('legacy Codex schema',[answer(66)]);
            const retry=requests.at(-1);
            assert.equal(rejected.length,1);assert(!expectedRejection);
            const canChoose=p=>p.tools.find(t=>t.name==='collaboration').tools.find(t=>t.name==='spawn_agent').parameters.properties.reasoning_effort;
            assert(canChoose(rejected[0]));assert(!canChoose(retry));
            assert.deepEqual(rejected[0].input,retry.input);
            assert.deepEqual(retry.reasoning,rejected[0].reasoning);
            assert.equal(routes.at(-1),'codex');assert.equal(executed.length,priorExecutions);
            await prompt('/astra-agents status');assert.match(notes.at(-1),/跟随父级/);
            console.log('PASS: explicit pre-generation Codex schema rejection retries once with inheritance only');
        }
    } finally {
        if(child){child.kill();if(child.exitCode===null&&child.signalCode===null)await once(child,'exit');}
        for(const socket of sockets.clients)socket.terminate();
        sockets.close();server.closeAllConnections();server.close();
        await rm(tmp,{recursive:true,force:true,maxRetries:3});
    }
}
