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
    function respond(body,send) {
        requests.push(body);
        const id='resp_'+requests.length;
        if (!queue.length) errors.push('unexpected inference');
        const next=queue.shift()??[answer(id)];
        const output=typeof next==='function'?next(body):next;
        send({type:'response.created',response:{id,model:MODEL,status:'in_progress',output:[]}});
        output.forEach((item,output_index)=>{
            send({type:'response.output_item.added',output_index,item});
            send({type:'response.output_item.done',output_index,item});
        });
        send({type:'response.completed',response:{id,model:MODEL,status:'completed',output,usage:{input_tokens:28,output_tokens:4}}});
    }
    const server=createServer(async(req,res)=>{
        if(req.headers.authorization!=='Bearer fixture')return res.writeHead(401).end();
        if(req.url.startsWith('/v1/capabilities?'))return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
            object:'siwc.capabilities',model:MODEL,version:1,features:{route_selection:true,websocket_delta:ws},
            routes:{codex:{listed:true,metadata:{}},siwc:{listed:true,metadata:{}}}}));
        if(ws || req.url!=='/v1/responses'){errors.push('unexpected HTTP');res.writeHead(400).end();return;}
        let raw='';for await(const b of req)raw+=b;
        res.writeHead(200,{'content-type':'text/event-stream'});
        respond(JSON.parse(raw),event=>res.write('data: '+JSON.stringify(event)+'\n\n'));
        res.end('data: [DONE]\n\n');
    });
    const sockets=new WebSocketServer({server,path:'/v1/responses'});
    sockets.on('connection',(socket,req)=>{
        if(!ws || req.headers.authorization!=='Bearer fixture'){errors.push('bad WS');socket.close();return;}
        socket.on('message',raw=>respond(JSON.parse(raw),e=>socket.send(JSON.stringify(e))));
    });
    let child;
    try {
        server.listen(0,'127.0.0.1');await once(server,'listening');
        const model={id:MODEL,reasoning:true,input:['text','image'],contextWindow:872000,maxTokens:128000,
            compat:{supportsStrictMode:false,supportsDeveloperRole:false}};
        const provider={baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:API,apiKey:'fixture',models:[model]};
        await writeFile(join(tmp,'models.json'),JSON.stringify({providers:{[PROVIDER]:provider}}));
        await writeFile(join(tmp,'settings.json'),JSON.stringify({retry:{enabled:false},defaultTools:['+codemode']}));
        const file=join(tmp,'siwc-astra.json');
        const prefs=async()=>JSON.parse(await readFile(file,'utf8'));
        const enabled={ws:ws?'only':false,fast:false,compact:'codex',toolSearch:'client',additionalTools:true,grammar:true,other:'keep'};
        await writeFile(file,JSON.stringify(enabled));
        await writeFile(join(tmp,'fixture.ts'),fixture);
        for(const f of ['demo.txt','denied.txt']) await writeFile(join(tmp,f),'before\r\n');
        const env={PI_OFFLINE:'1',HOME:tmp,USERPROFILE:tmp,TEMP:tmp,TMP:tmp,PI_CODING_AGENT_DIR:tmp};
        for(const k of ['PATH','SystemRoot','SYSTEMROOT','WINDIR','ComSpec','PATHEXT'])if(process.env[k])env[k]=process.env[k];
        child=spawn(process.execPath,[cli,'--offline','--agent-dir',tmp,'--mode','rpc','--no-session','--no-context-files',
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
            if(e.type==='message_end'&&e.message?.stopReason==='error')errors.push(e.message.errorMessage);
            if(e.type==='tool_execution_start')executed.push(e.toolName);
            if(e.type==='tool_execution_end'&&e.isError&&!JSON.stringify(e.result).includes('Denied by fixture'))errors.push(e.result.content[0]?.text);
            if(e.type==='response')pending.get(e.id)?.(e);
            if(e.type==='agent_settled')pending.get('done')?.(e);
        });
        function wait(k){return new Promise((ok,fail)=>{
            const t=setTimeout(()=>fail(Error('timeout '+diagnostics())),14000);
            pending.set(k,e=>{clearTimeout(t);pending.delete(k);ok(e);});
        });}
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
    } finally {
        if(child){child.kill();if(child.exitCode===null&&child.signalCode===null)await once(child,'exit');}
        for(const socket of sockets.clients)socket.terminate();
        sockets.close();server.closeAllConnections();server.close();
        await rm(tmp,{recursive:true,force:true,maxRetries:3});
    }
}
