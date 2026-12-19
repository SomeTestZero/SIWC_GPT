// PI_TEST_CLI=<pi>/dist/bundle/cli.js node pi/test/computer-rpc.mjs
// Only two loopback servers, throwaway Pi profile, dummy credentials and headless browser.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const cli=process.env.PI_TEST_CLI;
assert(cli,'Set PI_TEST_CLI to Pi CLI JS.');
const tmp=await mkdtemp(join(tmpdir(),'pi-computer-'));
const model='gpt-6.3-astra', provider='gxy-gpt';
const requests=[],native=[],errors=[],dialogs=[],notes=[],queued=[];
const page=createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end('<label>Name<input id="name"></label><button onclick="document.querySelector(\'p\').innerText=\'completed\'">Save</button><p>ready</p>');
});
const answer=text=>({type:'message',role:'assistant',phase:'final_answer',status:'completed',id:'msg_'+requests.length,
    content:[{type:'output_text',text,annotations:[]}]});
const gateway=createServer(async(req,res)=>{
    if (req.headers.authorization!=='Bearer fixture') {res.writeHead(401).end();return;}
    if (req.url.startsWith('/v1/capabilities?')) {
        res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({object:'siwc.capabilities',version:1,
            model,features:{route_selection:true,single_attempt:true},routes:{}}));return;
    }
    let data='';for await (const b of req) data+=b;
    if (req.url!=='/v1/responses') {res.writeHead(404).end();return;}
    const body=JSON.parse(data);
    const usage={input_tokens:51,output_tokens:5,total_tokens:56};
    if (body.tools?.some(t=>t.type==='computer')) {
        native.push({body,headers:req.headers});
        const output=native.length===1 ? [{type:'reasoning',id:'rs_n',summary:[],encrypted_content:'fixture'},
            {type:'computer_call',id:'cu_n',status:'completed',call_id:'call_n',pending_safety_checks:[{id:'check1',code:'fixture',message:'review'}],
                actions:[{type:'click',button:'left',x:60,y:17},{type:'type',text:'synthetic'}]}] : [answer('Native done')];
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:'resp_n'+native.length,status:'completed',model,output,usage}));return;
    }
    requests.push(body);
    const id='resp_'+requests.length;
    const next=queued.shift();
    if (!next) errors.push('Unexpected request');
    const output=[next?.name ? {type:'function_call',name:next.name,id:'fc_'+id,call_id:'call_'+id,
        status:'completed',arguments:JSON.stringify(next.args)} : answer('done')];
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const send=event=>res.write('data: '+JSON.stringify(event)+'\n\n');
    send({type:'response.created',response:{id,model,status:'in_progress',output:[]}});
    for (const type of ['response.output_item.added','response.output_item.done'])send({type,item:output[0],output_index:0});
    send({type:'response.completed',response:{id,model,status:'completed',output,usage}});
    res.end('data: [DONE]\n\n');
});
let child;
try {
    for (const server of [page,gateway]) {server.listen(0,'127.0.0.1');await once(server,'listening');}
    const baseUrl=`http://127.0.0.1:${gateway.address().port}/v1`;
    const entry={id:model,input:['text','image'],reasoning:true,contextWindow:872000,maxTokens:128000,
        thinkingLevelMap:{max:'max'},compat:{supportsStrictMode:false,supportsDeveloperRole:false}};
    await writeFile(join(tmp,'models.json'),JSON.stringify({providers:{[provider]:{api:'openai-responses',apiKey:'fixture',baseUrl,models:[entry]}}}));
    await writeFile(join(tmp,'settings.json'),JSON.stringify({retry:{enabled:false},images:{autoResize:false},defaultThinkingLevel:'max'}));
    const env={HOME:tmp,USERPROFILE:tmp,TEMP:tmp,TMP:tmp,PI_CODING_AGENT_DIR:tmp,PI_OFFLINE:'1'};
    for(const key of ['SystemRoot','SYSTEMROOT','PATH','PATHEXT','ComSpec','WINDIR','ProgramFiles','ProgramFiles(x86)','PI_COMPUTER_USE_BROWSER_PATH','SIWC_COMPUTER_BROWSER_PATH'])
        if(process.env[key]) env[key]=process.env[key];
    const extension=(envKey,name)=>join(process.env[envKey]||fileURLToPath(new URL('../'+name,import.meta.url)),'index.ts');
    child=spawn(process.execPath,[resolve(cli),'--offline','--agent-dir',tmp,'--mode','rpc','--no-session',
        '--no-prompt-templates','--no-context-files','--no-skills','--no-themes','--provider',provider,'--model',model,
        '-e',extension('PI_TEST_ASTRA_DIR','siwc-astra'),'-e',extension('PI_TEST_COMPUTER_DIR','pi-computer-use'),
        '--tools','+read,+codemode,-write,-edit,-bash'],{env,cwd:tmp,stdio:'pipe'});
    child.stderr.on('data',b=>process.stderr.write(b));
    const send=data=>child.stdin.write(JSON.stringify(data)+'\n');
    let id=0;
    const pending=new Map();
    createInterface({input:child.stdout}).on('line',line=>{
        const e=JSON.parse(line);
        if (e.type==='extension_error') errors.push(e.error);
        if (e.type==='message_end' && e.message?.stopReason==='error') errors.push(e.message.errorMessage);
        if (e.type==='tool_execution_end' && e.isError) errors.push(e.result.content?.[0]?.text);
        if (e.type==='extension_ui_request' && e.method==='notify') notes.push(e.message);
        if (e.type==='extension_ui_request' && e.method==='confirm') {
            dialogs.push(e.message);send({type:'extension_ui_response',id:e.id,confirmed:true});
        }
        if (e.type==='response') pending.get(e.id)?.(e);
        if (e.type==='agent_settled') pending.get('done')?.(e);
    });
    const wait=key=>new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('timeout '+JSON.stringify({errors,notes}))),30000);
        pending.set(key,data=>{clearTimeout(timer);pending.delete(key);resolve(data);});
    });
    async function prompt(message,settle=false) {
        const key=String(++id), reply=wait(key), done=settle?wait('done'):null;
        send({id:key,type:'prompt',message});
        const [r]=await Promise.all([reply,done]);
        assert(r.success,r.error);assert.deepEqual(errors,[]);
    }
    const enabled=()=>requests.at(-1).tools?.some(t=>t.name==='computer_use');
    const photo=()=>{
        const parts=requests.at(-1).input.at(-1).output;
        const image=parts.find(p=>p.type==='input_image');assert.equal(image.detail,'original');
        const png=Buffer.from(image.image_url.split(',')[1],'base64');
        return [png.readUInt32BE(16),png.readUInt32BE(20)];
    };
    queued.push('done');await prompt('baseline',true);assert(!enabled());
    await prompt(`/computer browser http://127.0.0.1:${page.address().port}/`);
    assert(notes.some(s=>s.includes('已就绪')),JSON.stringify(notes));
    queued.push({name:'computer_use',args:{}},'done');await prompt('observe',true);
    assert(enabled());assert.deepEqual(photo(),[1600,900]);
    const frame=JSON.parse(requests.at(-1).input.at(-1).output.find(p=>p.type==='input_text').text.split('\n')[0]).frame;
    const args={frame,actions:[{type:'locator_click',selector:'button'}],crop:{x:10,y:5,width:240,height:80}};
    queued.push({name:'codemode',args:{code:`const s=await tools.computer_use(${JSON.stringify(args)}); text(s.info);image(s.image);`}},'done');
    await prompt('act',true);assert.deepEqual(photo(),[240,80]);
    await prompt('/computer native codex check the local fixture');
    assert.equal(native.length,2,JSON.stringify(notes));
    for (const {body,headers} of native) {
        assert.equal(headers['x-siwc-upstream'],'codex');assert.equal(headers['x-siwc-single-attempt'],'1');
        assert.equal(body.reasoning.effort,'max');assert.equal(body.store,false);assert.equal(body.stream,false);
        assert.deepEqual(body.tools,[{type:'computer'}]);assert.equal(body.input[0].content[1].detail,'original');
    }
    const input=native[1].body.input;
    assert.equal(input.length,4);assert.equal(input[1].encrypted_content,'fixture');
    assert.equal(input[3].type,'computer_call_output');assert.equal(input[3].call_id,'call_n');
    assert.equal(input[3].output.type,'computer_screenshot');assert.equal(input[3].output.detail,'original');
    assert.equal(input[3].acknowledged_safety_checks[0].id,'check1');
    assert(dialogs.some(s=>s.includes('check1')));assert(dialogs.some(s=>s.includes('locator_click')));
    await prompt('/computer off');queued.push('done');await prompt('normal',true);
    assert(!enabled());assert.equal(queued.length,0);assert.equal(native.length,2);
    console.log('PASS: real Pi + sandboxed browser, direct PNG, codemode crop, approval, native computer replay, cleanup (loopback only)');
} finally {
    if(child && child.exitCode===null) {const exit=once(child,'exit');child.kill();await exit;}
    for (const s of [page,gateway]) {s.closeAllConnections();s.close();}
    await rm(tmp,{recursive:true,force:true,maxRetries:5});
}
