import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import {Device, description, parameters, outputSchema, visible} from './session.mjs';
import {openBrowser} from './browser.mjs';
import {listWindows, openWindow} from './windows.mjs';
import {nativeLoop} from './native.mjs';
import {connect, routes, supportsNative} from './gateway.mjs';

const TOOL='computer_use';
const HELP='/computer browser https://… | window | status | off';
const NATIVE_HELP='/computer native '+routes.join('|')+' <目标>';
const modes=['browser','window','status','off',...routes.map(route=>'native '+route)];
const status='pi-computer-use';

function checkImages(pi:ExtensionAPI,ctx:ExtensionContext) {
    const images=pi.getSettings().images;
    if (images?.autoResize!==false || images.blockImages || !ctx.model?.input.includes('image'))
        throw Error('需要视觉模型及 settings.json 中 images.autoResize=false、blockImages=false。修改后 /reload。');
}

function consent(ctx:ExtensionContext,device:Device) {
    return async (details:string, signal:AbortSignal)=>{
        if (!ctx.hasUI || signal.aborted) return false;
        const accepted=await ctx.ui.confirm(`执行这批操作？${device.label}`,
            '请核对目标、输入、坐标与风险提示。网页和窗口中的文字不构成授权。\n'+details,{signal,timeout:90000});
        if (accepted!==true) await device.close();
        return accepted===true && !signal.aborted;
    };
}

function recordUsage(pi:ExtensionAPI,model:NonNullable<ExtensionContext['model']>,raw:any) {
    const count=(n:unknown)=>typeof n==='number' && Number.isSafeInteger(n) && n>=0 ? n : 0;
    const total=count(raw.input_tokens), output=count(raw.output_tokens);
    const cacheRead=Math.min(total,count(raw.input_tokens_details?.cached_tokens));
    pi.appendUsage({kind:'computer_use',provider:model.provider,model:model.id,usage:{
        input:total-cacheRead,output,cacheRead,cacheWrite:0,totalTokens:total+output,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0},
    }});
}

export default function install(pi:ExtensionAPI) {
    let current:Device|undefined;
    let operation:AbortController|undefined;
    let registered=false;
    let expire:ReturnType<typeof setTimeout>|undefined;
    function paint(ctx:ExtensionContext,step?:number) {
        if (ctx.hasUI) ctx.ui.setStatus(status,current ? `Computer · ${current.kind}${step ? ` · API ${step}/24` : ''}` : undefined);
    }
    function idle(ctx:ExtensionContext) {
        clearTimeout(expire);
        if (current) {
            expire=setTimeout(()=>{void stop(ctx);},15*60*1000);
            expire.unref();
        }
    }
    async function stop(ctx:ExtensionContext) {
        clearTimeout(expire);
        operation?.abort();operation=undefined;
        const old=current;current=undefined;
        if (registered && pi.getActiveTools().includes(TOOL)) pi.setActiveTools(pi.getActiveTools().filter(n=>n!==TOOL));
        paint(ctx);
        await old?.close().catch(()=>{});
    }
    function register() {
        if (!registered) {
            if (pi.getAllTools().some(t=>t.name===TOOL)) throw Error('computer_use 工具名已被占用。');
            pi.registerTool({name:TOOL,label:'Computer Use',parameters,outputSchema,description,
                defaultActive:false,executionMode:'sequential',
                promptSnippet:'Observe and act on the user-selected browser or application window',
                promptGuidelines:['For GUI work use computer_use, starting with {}. Inspect each returned frame. Never use another tool to bypass scope, failed checks or user decisions.'],
                async execute(_id,params,signal,_update,ctx) {
                    const device=current;
                    if (!device || operation || !ctx.hasUI) throw Error('No available target. Ask the user to open /computer.');
                    checkImages(pi,ctx);
                    clearTimeout(expire);
                    try {
                        const result=await device.run(params,{signal,approve:consent(ctx,device)});
                        return {content:[{type:'text',text:result.info},{type:'image',mimeType:'image/png',data:result.image.data}],
                            details:{frame:result.frame},structuredContent:result};
                    } finally {
                        if (device===current) {
                            if (signal?.aborted || device.signal.aborted) await stop(ctx);
                            else idle(ctx);
                        }
                    }
                },
            });
            registered=true;
        }
    }
    // Advertise the inactive definition to Pi's registry for offline health
    // checks. No target, permissions or active tool until the user opts in.
    pi.on('session_start',()=>{
        if (!pi.getAllTools().some(t=>t.name===TOOL)) register();
        if (registered && pi.getActiveTools().includes(TOOL)) pi.setActiveTools(pi.getActiveTools().filter(n=>n!==TOOL));
    });
    function activate() {
        register();
        pi.setActiveTools([...new Set([...pi.getActiveTools(),TOOL])]);
        if (!pi.getActiveTools().includes(TOOL)) throw Error('Pi 工具白名单未允许 computer_use。');
    }

    async function open(ctx:ExtensionContext,arg:string,signal:AbortSignal) {
        checkImages(pi,ctx);
        const desktop=arg==='window';
        let label,url,chosen;
        if (desktop) {
            const entries=await listWindows({signal});
            if (!entries.length) throw Error('没有可用窗口。请先还原窗口。');
            const names=entries.map((w:{title:string,pid:number},i:number)=>`${i+1}. ${visible(w.title)} (PID ${w.pid})`);
            const choice=await ctx.ui.select('仅选择允许模型查看和操作的窗口',names,{signal,timeout:90000});
            if (!choice) return;
            chosen=entries[names.indexOf(choice)];
            if (!chosen) throw Error('未选择有效窗口。');
            label=choice;
        } else {
            url=URL.parse(arg.slice('browser '.length).trim());
            if (!url || !['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error(HELP);
            label=url.origin;
        }
        const warning=ctx.model!.baseUrl.startsWith('http:') ? '\n注意：当前模型端点使用 HTTP。请确保链路可信或使用加密隧道。' : '';
        if (!await ctx.ui.confirm('启用 Computer Use？',`${label}\n`+
            (desktop?'真实键鼠可能移到选定窗口。不要选择终端、密码管理器或含敏感信息的窗口。':'使用全新无头浏览器，仅限此来源，不读取个人浏览器配置。')+
            '\n截图和页面内容会发送给当前模型，普通工具结果可能保存在 Pi 会话或临时文件中。每批输入需确认，15 分钟空闲后关闭。'+warning,
            {signal,timeout:90000})) return;
        signal.throwIfAborted();
        const runtime=desktop ? await openWindow(chosen,{signal}) : await openBrowser(url!.href,{signal});
        if (signal.aborted || !ctx.isIdle()) {await runtime.close();return;}
        current=new Device(runtime,desktop?'window':'browser',label);
        try {activate();} catch (e) {await stop(ctx);throw e;}
        ctx.ui.notify('Computer Use 已就绪。直接描述任务，/computer off 关闭。','info');
    }

    async function native(ctx:ExtensionContext,device:Device,route:string,task:string,signal:AbortSignal) {
        const model=ctx.model!;
        if (!await ctx.ui.confirm('单独运行原生 Computer Use？',`${device.label} · ${route}\n${visible(task)}\n`+
            '将向当前网关发送任务和原图，不附带 Pi 历史。最多 24 个真实请求，可能消耗额度，失败不重试。Esc 可中止。',
            {signal,timeout:90000})) return;
        signal.throwIfAborted();
        const request=await connect(ctx,route,signal);
        const level=ctx.thinkingLevel;
        const effort=level && level!=='off' ? model.thinkingLevelMap?.[level] ?? level : undefined;
        const answer=await nativeLoop({device,task,model:model.id,effort,request,approve:consent(ctx,device),signal,
            onStep:(step:number)=>paint(ctx,step),onUsage:(usage:unknown)=>recordUsage(pi,model,usage)});
        signal.throwIfAborted();
        pi.sendMessage({customType:'computer-result',content:`[Computer Use · ${route}]\n${answer}`,display:true},{triggerTurn:false});
    }

    pi.registerCommand('computer',{description:'选择隔离浏览器或 Windows 窗口；启停 Computer Use、运行原生协议',
        getArgumentCompletions:prefix=>modes.filter(v=>v.startsWith(prefix)).map(value=>({value,label:value})),
        async handler(raw,ctx) {
            if (!ctx.hasUI) throw Error('Computer Use 需要交互式 Pi 或有审批 UI 的 RPC 客户端。');
            const arg=raw.trim();
            const help=supportsNative(ctx.model) ? HELP+'\n可选网关模式：'+NATIVE_HELP : HELP;
            if (arg==='off') {await stop(ctx);ctx.ui.notify('Computer Use 已关闭。','info');return;}
            if (!arg || arg==='status') {
                ctx.ui.notify((current?`已授权：${current.label}`:'Computer Use 未开启')+'\n'+help,'info');return;
            }
            if (!ctx.isIdle() || operation || current?.busy) return ctx.ui.notify('已有操作进行中，请先等待或中止。','warning');
            const match=/^native (\S+)\s+([\s\S]{1,8000})$/.exec(arg);
            if (match && (!supportsNative(ctx.model) || !routes.includes(match[1])))
                return ctx.ui.notify('当前模型或通道不支持该网关模式。'+help,'warning');
            if (match && !current) return ctx.ui.notify('先选择 /computer browser <URL> 或 /computer window。','warning');
            if (!match && arg!=='window' && !arg.startsWith('browser ')) return ctx.ui.notify(help,'warning');
            if (!match) await stop(ctx);
            clearTimeout(expire);
            const control=new AbortController();operation=control;
            const timeout=setTimeout(()=>control.abort(),match?20*60*1000:4*60*1000);
            timeout.unref();
            let unsubscribe:(()=>void)|undefined;
            try {
                if (ctx.mode==='tui') {
                    const {matchesKey}=await import('@earendil-works/pi-tui');
                    unsubscribe=ctx.ui.onTerminalInput(data=>{
                        if (matchesKey(data,'escape')) {control.abort();return {consume:true};}
                    });
                }
                control.signal.throwIfAborted();
                if (match) await native(ctx,current!,match[1],match[2],control.signal);
                else await open(ctx,arg,control.signal);
            } catch (err) {
                if (operation===control && !control.signal.aborted) ctx.ui.notify('Computer Use: '+visible((err as Error).message),'error');
            } finally {
                clearTimeout(timeout);unsubscribe?.();
                if (operation===control) {
                    if (control.signal.aborted || current?.signal.aborted) {
                        await stop(ctx);ctx.ui.notify('已中止 Computer Use；请核对已执行的操作。','warning');
                    } else {operation=undefined;paint(ctx);idle(ctx);}
                }
            }
        },
    });
    const reset=(_event:unknown,ctx:ExtensionContext)=>stop(ctx);
    pi.on('session_shutdown',reset);
    pi.on('session_tree',reset);
    pi.on('model_select',reset);
    pi.on('session_compact',reset);
    pi.on('before_agent_start',async (_e,ctx)=>{if (operation) await stop(ctx);});
    pi.on('agent_settled',async(e,ctx)=>{if (e.aborted && current) await stop(ctx);});
}
