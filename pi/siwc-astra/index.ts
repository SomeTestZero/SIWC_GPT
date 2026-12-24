import {randomUUID} from 'node:crypto';
import {lstat, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {ExtensionAPI, ExtensionCommandContext, ExtensionContext} from '@earendil-works/pi-coding-agent';
import {API, MODEL, PROVIDER, CLIENT_CLOCK, Capture, Replay, catalogSummary, clientRequest, defaults, inputPrefix, isClientClock, isCompact, target, transform} from './protocol.mjs';
import {attachment, mediaUsage, parseMedia, saveImage} from './media.mjs';
import {Transport, UPSTREAM_INTERRUPTED, wsOnlyError} from './transport.mjs';
import {AstraTools, toolChange, toolModel, validSearch} from './tools.mjs';
import {CodexAgents} from './agents.mjs';
import {CHECKPOINT, NativeTask, RESUME, checkpoint, localTime, scope} from './native.mjs';

const MARK = '[[ASTRA:CONTINUE]]';
const MAX_REVIEW_MS = 20 * 60 * 1000;
const MAX_OUTPUT = 80000;
const STATUS = 'siwc-astra';
const COMPACT_TURN = 'siwc-astra.compact-now';
const COMPACT_OUTPUT_LIMIT = 16384;
const normal = 'off';
type Mode = 'agent' | 'native' | 'client' | 'off';
type Run = {mode: Mode, remaining:number, started:number, tokens:number, deadline?:number, effortWarned?:boolean,
    last:string, seen:Set<string>, failed:boolean, userSeen:boolean, retryableLimit?:boolean, limitRetries?:number,
    wsFailure?:{key:string,entry?:string}, wsRetryKey?:string, wsRetried?:boolean,
    native?:NativeTask, origin?:string, user?:string, finished?:boolean, unsupportedClock?:boolean,
    agentHttpStatus?:number, effortRetryEntry?:string, hasAgentReplay?:boolean,
    compactNow?:{settings:Settings, sent:boolean, confirmed:boolean, failure?:string, beginQueuedTask?:()=>void}};
type Settings = Omit<ReturnType<typeof defaults>, 'tools'> & {tools:Record<string,unknown>[]};
type Media = Awaited<ReturnType<typeof attachment>>;

type AgentMode='off'|'on'|'readonly'|'dev';
type Preferences={ws:boolean|'only',fast:boolean,compact:string,toolSearch:string,additionalTools:boolean,grammar:boolean,
    agentMode:AgentMode,agentOptions?:Record<string,number|string>};
const basePreferences=():Preferences=>({ws:false,fast:false,compact:'off',toolSearch:'off',additionalTools:false,grammar:false,agentMode:'off'});
function isAgentMode(value:unknown):value is AgentMode {
    return value==='off' || value==='on' || value==='readonly' || value==='dev';
}

async function readPreferences(path:string):Promise<Record<string,unknown>> {
    let raw:string;
    try {
        raw=await readFile(path,'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code==='ENOENT') return {};
        throw err;
    }
    const data=JSON.parse(raw.replace(/^\uFEFF/,''));
    if (!data || typeof data!=='object' || Array.isArray(data)) throw Error('Invalid Astra preferences');
    return data;
}

async function savePreferences(path:string, patch:Partial<Preferences>) {
    // Merge only the fields owned by this command. Do not serialize transient
    // runtime state, or drop fields changed by pi-sync since session start.
    const file=await lstat(path).catch((err:NodeJS.ErrnoException)=>{
        if (err.code!=='ENOENT') throw err;
    });
    if (file && !file.isFile()) throw Error('Expected a regular file');
    const data=await readPreferences(path);
    if (Object.entries(patch).every(([key,value])=>data[key]===value)) return;
    const tmp=path+'.'+randomUUID()+'.tmp';
    try {
        await writeFile(tmp,JSON.stringify({...data,...patch},null,2)+'\n',{flag:'wx',mode:0o600});
        await rename(tmp,path);
    } finally {
        await unlink(tmp).catch(()=>{});
    }
}

async function discover(ctx: ExtensionContext) {
    const model = ctx.model!;
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok || !auth.apiKey) throw Error('no gateway key');
    const base = new URL(model.baseUrl);
    if ((auth.baseUrl && new URL(auth.baseUrl).href !== base.href) || base.username || base.password ||
        base.search || base.hash || !['http:', 'https:'].includes(base.protocol)) throw Error('invalid gateway');
    base.pathname = base.pathname.replace(/\/$/, '') + '/capabilities';
    base.searchParams.set('model', MODEL);
    const res = await fetch(base, {headers: {Authorization:'Bearer '+auth.apiKey},
        redirect:'error', signal:AbortSignal.timeout(5000)});
    if (!res.ok) { await res.body?.cancel(); throw Error('no gateway handshake'); }
    const data = await res.json();
    const summary = catalogSummary(data);
    return {summary, data};
}

// Opt in explicitly. This is local orchestration, not an undocumented effort value.
function goalInstructions(mode: Mode) {
    const lines = [];
    if (mode==='agent' || mode==='native') lines.push('Finish the user’s requested objective, verify outcomes with relevant checks, and stop when done, blocked, or approval is needed. No scope expansion or new permissions. Do not invent follow-up work.');
    if (mode === 'agent') lines.push(`If there is actionable unfinished work but you need another turn, state the concrete next step and end with ${MARK} on a line of its own. Never request a continuation when waiting for user input, after completion, or without progress.`);
    return lines.join('\n');
}

export default function astra(pi: ExtensionAPI) {
    let preferences=basePreferences();
    let writes=Promise.resolve();
    let preferencesPath:string|undefined;
    let s: Settings = defaults();
    let armed:Mode = normal, limit = 3, run:Run|undefined;
    let extra=0, hybrid=false;
    let clockRegistered=false, clientMinutes=30, cutoff:ReturnType<typeof setTimeout>|undefined;
    let compactCount=0, lastSaved=0, lastCompactInput:number|undefined, awaitingManualReplay=false;
    let capture:Capture|undefined, media:Media|undefined;
    let pending:{prompt:string,mode:Mode,item?:Media,origin?:string}|undefined;
    let expiry:ReturnType<typeof setTimeout>|undefined;
    let image:string|undefined, epoch=0, routeBase='', returnedTier='';
    const replay = new Replay();
    const kit=new AstraTools(pi,()=>run && capture?.complete);
    const agents=new CodexAgents(pi);
    // The saved preference is not proof that this project/session can use V2.
    let pendingAgentMode:AgentMode='off';
    let adapterInstalled=false;
    let transport:Transport|undefined, wire='', wsGeneration=0, wsPending=false, wsOnly=false;
    function stopSocket() {
        wsGeneration++; wsPending=false;wsOnly=false;wire='';
        transport?.dispose();transport=undefined;
        if (adapterInstalled) pi.unregisterProvider(PROVIDER);
        adapterInstalled=false;
    }
    function note(ctx:ExtensionContext, text:string, type:'warning'|'info'|'error'='info') {
        if (ctx.hasUI) ctx.ui.notify(text,type);
    }
    async function persist(ctx:ExtensionContext,patch:Partial<Preferences>,label='') {
        const path=preferencesPath,n=epoch;
        const write=writes.then(async()=>{
            if (!path) throw Error('Agent directory unavailable');
            await savePreferences(path,patch);
            if (path===preferencesPath) Object.assign(preferences,patch);
        });
        writes=write.catch(()=>{});
        try {await write;}
        catch {
            if (n===epoch) note(ctx,(label || '本次设置已调整')+'，但未保存；请检查 siwc-astra.json 格式和写入权限。','warning');
            return;
        }
        if (label && n===epoch) note(ctx,label+'，已保存为默认值。',patch.fast?'warning':'info');
    }
    function applyTools(options:Pick<Preferences,'toolSearch'|'additionalTools'|'grammar'>) {
        const [mode,...names]=options.toolSearch.split(' ');
        kit.configure(mode,names,options.additionalTools,options.grammar);
    }
    function parseCompaction(arg:string, max:number):Settings['compaction']|undefined {
        if (arg==='off') return null;
        if (arg==='auto') return {mode:'auto'};
        const threshold=arg==='codex'?Math.floor(max*9/10):/^[0-9]+$/.test(arg)?Number(arg):NaN;
        if (!Number.isSafeInteger(max) || !Number.isSafeInteger(threshold) || threshold<1024 || threshold>=max) return;
        return {mode:arg==='codex'?'codex':'fixed',threshold};
    }
    function resetCompaction() {
        transport?.release();replay.clear();
        compactCount=lastSaved=0;lastCompactInput=undefined;awaitingManualReplay=false;
    }
    function newRun(mode:Mode):Run {
        return {mode,remaining:limit,started:Date.now(),tokens:0,last:'',seen:new Set(),failed:false,userSeen:false};
    }
    function finishCompactNow(ctx:ExtensionContext) {
        if (!run?.compactNow) return;
        if (!run.compactNow.confirmed) {
            const reason=run.compactNow.failure ?? '未收到完整响应或请求已中止';
            note(ctx,`本次未确认原生压缩：${reason}。没有改用 Pi 摘要。`,'warning');
        }
        run.compactNow=undefined;
    }
    async function compactNow(ctx:ExtensionCommandContext) {
        if (run || pending || ctx.hasPendingMessages()) return note(ctx,'请等当前任务和排队消息结束后再压缩。','warning');
        if (s.tools.length) return note(ctx,'请先 /native-tools off，手动压缩不运行托管工具。','warning');
        if (s.route!=='auto' && routeBase!==ctx.model!.baseUrl) return note(ctx,'模型端点已变，请重新选择通道。','warning');
        if (pi.getSettings().retry?.provider?.maxRetries)
            return note(ctx,'请先将 retry.provider.maxRetries 设为 0，防止手动压缩请求被重复发送。','warning');
        if (!ctx.sessionManager.buildSessionProjection().messages.some(m=>m.role!=='system'))
            return note(ctx,'当前会话没有可压缩的历史。','warning');
        const max=ctx.model!.contextWindow;
        const threshold=Math.min(2048,s.compaction?.threshold ?? 2048,max-1);
        if (!Number.isSafeInteger(threshold) || threshold<1024) return note(ctx,'模型窗口不足，未发起压缩。','warning');
        // Use a real Pi turn for the exact input, route, abort signal and assistant anchor.
        // Keep the override on this turn: changing the session setting would erase the replay.
        const task=newRun('off');
        task.compactNow={settings:{...s,compaction:{mode:'fixed',threshold}},sent:false,confirmed:false};
        run=task;
        try {
            note(ctx,'正在请求一次原生压缩（消耗模型额度）。请以扩展的加密压缩确认提示为准。');
            pi.sendMessage({customType:COMPACT_TURN,display:false,
                content:'[Pi maintenance turn only] Reply only OK. Do not use tools, continue work, or write a summary.'},
                {triggerTurn:true});
            await ctx.waitForIdle();
        } finally {
            // sendMessage is fire-and-forget; preparation can fail before agent_settled.
            if (run===task) {finishCompactNow(ctx);run=undefined;capture=undefined;}
        }
    }
    function compactLabel() {
        const c=s.compaction;
        if (!c) return '关闭';
        if (c.mode==='auto') return 'auto（上游决定阈值）';
        return (c.mode==='codex'?'codex（窗口 90%）':'固定阈值 ')+c.threshold+' tokens';
    }
    function summary(view: 'footer' | 'details' = 'details') {
        const mode = run?.mode ?? armed;
        return [wsOnly && 'WS Only', wsPending ? 'WS?' : wire,
            run?.limitRetries && !run.retryableLimit && '限流后重试 '+run.limitRetries,
            agents.enabled ? 'Codex V2 '+agents.profile+(agents.box?.running?' · 子任务 '+agents.box.running:'') : s.route !== 'auto' && s.route,
            pendingAgentMode!=='off' && s.route!=='siwc' && mode==='off' && 'Codex V2? '+pendingAgentMode,
            s.fast && mode!=='client' && (returnedTier ? 'Fast→'+returnedTier : 'Fast?'),
            mode==='agent' && `续跑≤${run?.remaining ?? limit}`, mode==='native' && (run?.native?.label() ?? `原生 API? · 续期≤${extra}${hybrid?' · 混合':''}`),
            mode==='client' && (run?.deadline ? `Pi 时限 ${new Date(run.deadline).toISOString().slice(11,19)} UTC` : `Pi 时限 ${clientMinutes}min`),
            s.verbosity!=='auto' && `回答:${s.verbosity}`, s.vision!=='auto' && `图:${s.vision}`,
            s.developer && 'developer', s.strict && 'strict', kit.enabled &&
                [kit.mode!=='off' && '搜索:'+kit.mode,kit.additionalTools && '动态工具',kit.grammar && 'Lark'].filter(Boolean).join(' · '),
            view==='details' && s.compaction && `原生压缩:${compactLabel()} · 已确认${compactCount}`,
            ...s.tools.map(t=>t.type)].filter(Boolean).join(' · ');
    }
    function paint(ctx:ExtensionContext) { if (ctx.hasUI) ctx.ui.setStatus(STATUS, summary('footer') || undefined); }
    // Register lazily so normal sessions never acquire an extra tool. Do not
    // replace another extension's clock or bypass an explicit Pi tool allowlist.
    function prepareClock() {
        if (!clockRegistered) {
            if (pi.getAllTools().some(t=>t.name===CLIENT_CLOCK)) return false;
            pi.registerTool({name:CLIENT_CLOCK,label:'Astra UTC',defaultActive:false,
                description:'Read UTC time and the current task deadline. Does not wait or extend the deadline.',
                parameters:{type:'object',properties:{},additionalProperties:false},
                async execute() {
                    if (run?.mode!=='client' || !run.deadline) throw Error('No active client time budget');
                    const now=Date.now();
                    return {content:[{type:'text',text:`UTC ${new Date(now).toISOString()}; deadline ${new Date(run.deadline).toISOString()}; ${Math.max(0,Math.ceil((run.deadline-now)/1000))} seconds remaining.`}],details:{}};
                }});
            clockRegistered=true;
            clearClock(); // A CLI allowlist can activate even a default-inactive tool on registration.
        }
        return pi.getAllTools().some(t=>t.name===CLIENT_CLOCK);
    }
    function clearClock() {
        clearTimeout(cutoff);cutoff=undefined;
        if (!clockRegistered) return;
        const active=pi.getActiveTools();
        if (active.includes(CLIENT_CLOCK)) pi.setActiveTools(active.filter(name=>name!==CLIENT_CLOCK));
    }
    function startClock(task:Run,ctx:ExtensionContext) {
        pi.setActiveTools([...new Set([...pi.getActiveTools(),CLIENT_CLOCK])]);
        task.deadline=task.started+clientMinutes*60000;
        cutoff=setTimeout(()=>{
            if (run!==task || task.mode!=='client') return;
            note(ctx,'Pi 本地任务时限已到，正在中止；请核对未完成的外部操作。','warning');
            ctx.abort();
        },clientMinutes*60000);
        cutoff.unref();
    }
    function save(ctx:ExtensionContext, state:string) {
        const task=run?.native;
        if (!run?.userSeen || !task || media || s.tools.length || s.route==='auto') return;
        if (!run.user) {
            run.user=ctx.sessionManager.getBranch().findLast(e=>e.type==='message' && e.message.role==='user')?.id;
            run.origin??=run.user;
        }
        if (!run.user) return;
        pi.appendEntry(CHECKPOINT,{scope:scope(ctx),user:run.user,origin:run.origin,route:s.route,
            hybrid:task.hybrid,at:Date.now(),turns:task.turns,deadline:task.deadline,
            retryAt:task.waitingUntil || task.failure?.at || 0,state});
    }
    function closeBookmark(ctx:ExtensionContext) {
        if (run?.user || checkpoint(ctx)) pi.appendEntry(CHECKPOINT,{closed:true});
    }
    function discardPending() {
        clearTimeout(expiry); expiry=undefined; pending=undefined;
    }
    function submit(prompt:string, mode:Mode, item?:Media, origin?:string) {
        // sendUserMessage returns void. Bind even a delayed dispatch to its exact prompt;
        // interception, a failed dispatch or a different input must not arm unrelated work.
        discardPending(); armed='off'; pending={prompt,mode,item,origin};
        expiry=setTimeout(discardPending,30000); expiry.unref();
        try {pi.sendUserMessage(prompt);} catch (e) {discardPending();throw e;}
    }
    function reset(ctx:ExtensionContext, shutdown=false) {
        stopSocket();clearClock();resetCompaction();agents.disable();kit.disable();
        run?.native?.controller.abort();
        epoch++; s = defaults(); run=undefined; armed=normal; limit=3; routeBase=''; returnedTier='';
        pendingAgentMode='off';
        if (!shutdown && target(ctx.model)) {
            // Do not turn a headless CLI or a generic Pi child into a root
            // orchestrator. No auth, network or new tools at session_start.
            if (ctx.hasUI && ctx.isProjectTrusted?.()) pendingAgentMode=preferences.agentMode;
            s.fast=preferences.fast;
            wsOnly=preferences.ws==='only';
            wsPending=!!preferences.ws;
            const compact=parseCompaction(preferences.compact,ctx.model!.contextWindow);
            if (compact===undefined) note(ctx,'无法按配置窗口设置压缩阈值，原生压缩关闭。','warning');
            else s.compaction=compact;
            try {applyTools(preferences);}
            catch {
                // A restricted CLI/subagent may not have the search tool or the
                // named server functions. Never expand its allowlist or rewrite defaults.
                try {applyTools({...preferences,toolSearch:'off'});} catch {kit.disable();}
                note(ctx,'当前工具权限或注册状态不满足 Astra 偏好，未启用冲突项；请检查 /astra-tools status。','warning');
            }
        }
        capture=undefined; discardPending(); media=undefined; image=undefined; paint(ctx);
    }
    const resetContext = (_e:unknown,ctx:ExtensionContext) => reset(ctx);
    pi.on('session_start',async (_e,ctx)=>{
        // Only the user's agent directory can opt in, never a project's settings.
        await writes;
        preferences=basePreferences();
        preferencesPath=undefined;
        agents.configure({});
        try {
            const {getAgentDir}=await import('@earendil-works/pi-coding-agent');
            preferencesPath=join(getAgentDir(),'siwc-astra.json');
            const config=await readPreferences(preferencesPath);
            preferences={ws:config.ws==='only'?'only':config.ws===true, fast:config.fast===true,
                agentMode:isAgentMode(config.agentMode)?config.agentMode:'off',
                compact:typeof config.compact==='string'?config.compact:'off',
                toolSearch:typeof config.toolSearch==='string' && validSearch(config.toolSearch)?config.toolSearch:'off',
                additionalTools:config.additionalTools===true,grammar:config.grammar===true};
            try {agents.configure(config.agentOptions);}
            catch {note(ctx,'agentOptions 无效，使用默认协作参数。','warning');}
        } catch {
            note(ctx,'无法读取 siwc-astra.json，使用安全默认值，不自动改写该文件。','warning');
        }
        reset(ctx);
        const saved=target(ctx.model) && checkpoint(ctx);
        if (saved) note(ctx,`有原生任务断点，未自动运行。核对 /persistent status 后，用 /astra-route ${saved.route} 和 /persistent resume 继续。`);
    });
    pi.on('session_shutdown',(_e,ctx)=>reset(ctx,true));
    pi.on('session_tree',resetContext);
    pi.on('model_select',resetContext);
    // Pi checks before and after a turn. The maintenance response reports the OLD
    // input size: allow the next request to use the new window before checking it.
    pi.on('session_before_compact',e=>{
        if (e.reason==='manual') return;
        if (run?.compactNow || (e.reason==='threshold' && awaitingManualReplay && replay.latest)) return {cancel:true};
    });
    pi.on('session_compact', (_e,ctx)=>{
        transport?.release();replay.clear();kit.clear();capture=undefined;lastSaved=0;
        if (run?.native) {
            if (media || s.tools.length) return replayFailure(ctx,'本地压缩后无法确认媒体或托管工具的状态');
            run.native.rebase();run.failed=false;save(ctx,'compacted');
            note(ctx,'Pi 已压缩历史：沿用摘要和剩余任务预算，下一步重新确认原生窗口。');paint(ctx);
        }
        media=undefined;
    });
    pi.on('cache_warming_decision',()=>{if (wsOnly || run?.native || kit.enabled || agents.enabled) return {action:'stop'};});
    pi.on('tool_call',e=>{
        if (agents.block(e.toolName)) return {block:true,reason:'Codex V2 已开启，通用子代理请先 /astra-agents off。'};
    });

    function command(name:string, description:string,
        handler:(arg:string,ctx:ExtensionCommandContext)=>void|Promise<void>, choices:string[]=[]) {
        pi.registerCommand(name, {description,
            getArgumentCompletions:prefix=>choices.filter(x=>x.startsWith(prefix)).map(value=>({value,label:value})),
            async handler(raw,ctx) {
                if (!target(ctx.model)) return note(ctx,`仅对 ${PROVIDER}/${MODEL} 生效。`,'warning');
                const arg=raw.trim();
                const allowedBusy = (name==='persistent' && ['stop','pause','off','status',''].includes(arg)) ||
                    (['astra-compact','astra-tools','astra-agents'].includes(name) && (!arg || arg==='status')) ||
                    (name==='astra-agents' && (arg==='list' || arg==='help' || arg.startsWith('stop ')));
                if (!ctx.isIdle() && !allowedBusy) return note(ctx,'请先等待当前任务结束，或使用 Esc 中止。','warning');
                if (agents.enabled && (name==='goal' || name==='persistent' || name==='astra-route'))
                    return note(ctx,'Codex V2 限定 Codex 通道。切换通道或使用 /goal、/persistent 前请 /astra-agents off。','warning');
                await handler(arg,ctx);
            }});
    }
    function state(ctx:ExtensionContext) { paint(ctx);note(ctx,`Astra: ${summary() || '默认设置'}（? 表示尚未验证）`); }
    command('capabilities','Astra 选项及网关缓存的能力（不发模型请求）',async(arg,ctx)=>{
        if (!['','local'].includes(arg)) return note(ctx,'/capabilities [local]','warning');
        const info=`${PROVIDER}/${MODEL} · ${ctx.thinkingLevel} · ${summary() || '默认设置'}\n/persistent /goal /fast /vision /verbosity /astra-ws /astra-route /astra-agents /astra-tools /native-tools /astra-media /astra-compact /astra-schema /astra-reset`;
        if (arg==='local') return note(ctx,info);
        const n=epoch;
        try {
            const result=await discover(ctx);
            if (n===epoch) note(ctx,info+'\n网关 WebSocket: '+(result.data.features?.websocket_delta?'可选':'未启用')+'\n上游目录声明，非推理验证：\n'+result.summary);
        } catch { if (n===epoch) note(ctx,info+'\n未取得 v1 能力清单，请确认网关已升级和连接正常。','warning'); }
    },['local']);
    function activateAgents(ctx:ExtensionContext,mode:AgentMode,route:{
        listed:boolean,source?:string,metadata?:{multi_agent_version?:string,supported_reasoning_levels?:unknown}
    }) {
        if (mode==='off' || !route?.listed || route.source!=='upstream' || route.metadata?.multi_agent_version!=='v2') {
            note(ctx,'Codex 独立目录未声明 multi_agent_version=v2，未开启。可用 /astra-agents off 取消默认模式。','warning');
            return false;
        }
        if (agents.enabled) agents.disable();
        agents.enable(ctx.model!.baseUrl,mode,route.metadata.supported_reasoning_levels);
        pendingAgentMode='off';
        resetCompaction();kit.clear();paint(ctx);
        return true;
    }
    command('astra-agents','保存 Codex V2 模式：on 自主分工，off 恢复通用工具',async(arg,ctx)=>{
        const settings=()=>agents.settings(ctx.thinkingLevel);
        if (!arg || arg==='status') {
            const live=agents.enabled ? agents.profile+' · '+(agents.status() || '尚未委派') :
                pendingAgentMode!=='off' ? (s.route==='siwc'?'指定 SIWC，暂不启用':'下一次普通任务前验证（手动压缩也会验证）') :
                preferences.agentMode!=='off' && !ctx.isProjectTrusted?.()?'关闭（项目未信任）':'关闭';
            return note(ctx,'Codex V2 · '+live+' · 默认 '+preferences.agentMode);
        }
        if (arg==='list') return note(ctx,agents.list());
        const stop=/^stop (all|[a-z0-9_]+|\/root(?:\/[a-z0-9_]+)*)$/.exec(arg);
        if (stop) return note(ctx,'已请求中断 '+agents.stop(stop[1])+' 个工作者；已执行的操作不会回滚。');
        if (arg==='clear') {agents.clear();return note(ctx,'已释放工作者上下文。');}
        if (arg==='off') {
            pendingAgentMode='off';
            if (agents.enabled) {agents.disable();resetCompaction();kit.clear();}
            paint(ctx);
            return persist(ctx,{agentMode:'off'},'已关闭 Codex V2，恢复通用工具');
        }
        const change=/^(parallel|depth|timeout|budget|rounds|output|effort) ([a-z]+|[0-9]+)$/.exec(arg);
        if (change || arg==='defaults') {
            const previous=agents.options.depth;
            try {
                agents.configure(change ? {...agents.options,[change[1]]:change[1]==='effort'?change[2]:Number(change[2])} : {});
            } catch {return note(ctx,'无效协作设置，使用 /astra-agents help 查看取值。','warning');}
            const custom=change?.[1]==='effort' && (pendingAgentMode==='on' || (agents.enabled && agents.preset==='on'));
            if (custom) {
                agents.useCustomEffort();
                if (pendingAgentMode==='on') pendingAgentMode='dev';
                paint(ctx);
            }
            if (previous!==agents.options.depth) agents.clear();
            await persist(ctx,{agentOptions:agents.options,...(custom?{agentMode:'dev' as const}:{})},settings());
            return;
        }
        if (!isAgentMode(arg)) return note(ctx,
            '/astra-agents on：主模型保留 Pi 档位，创建子代理时按任务选档，省略则跟随直接父级。off：恢复通用工具。\n'+
            'readonly | status | list | stop <路径或 all> | clear\n'+
            '高级：dev 使用自定义档位；parallel 1–32 · depth 1–8 · effort auto|low|medium|high|xhigh|max · timeout 分钟 · rounds 每任务轮数 · budget 总子请求 · output 单轮输出\n'+
            '后四项 0 表示不另设限，defaults 恢复本机默认参数。切换模式或深度会释放工作者上下文。\n'+settings());
        if (s.route==='siwc' || armed!=='off' || pending) return note(ctx,'请先取消 SIWC 限定或预置任务。','warning');
        const n=epoch,base=ctx.model!.baseUrl;
        if (!agents.enabled || arg!==agents.preset) {
            // A failed request to restrict a development session must never
            // leave a more permissive live or pending mode in effect.
            if (arg==='readonly') {
                pendingAgentMode='off';
                if (agents.enabled) {agents.disable();resetCompaction();kit.clear();}
                paint(ctx);
            }
            try {
                const {data}=await discover(ctx);
                if (n!==epoch || !ctx.isIdle() || ctx.model?.baseUrl!==base) return;
                if (!activateAgents(ctx,arg,data.routes.codex)) return;
            } catch {
                if (n===epoch) note(ctx,'无法验证网关或注册协作工具，未保存新模式。','warning');
                return;
            }
        }
        await persist(ctx,{agentMode:arg},'已启用 Codex V2 · '+agents.profile+'（子任务单独消耗额度'+
            (agents.mode==='dev'?'，共享工作区和已授权的编辑、终端工具':'')+'）');
    },['on','off','status','readonly','list','stop all','clear','help']);
    command('astra-route','显式限定上游类型；需要支持该协议的网关',async(arg,ctx)=>{
        if (!['auto','codex','siwc'].includes(arg)) return note(ctx,'/astra-route auto|codex|siwc','warning');
        const n=epoch;
        if (arg!=='auto') {
            try { await discover(ctx); }
            catch { if (n===epoch) note(ctx,'网关未确认通道路由，设置未改变。','warning');return; }
        }
        if (n!==epoch || !ctx.isIdle()) return;
        resetCompaction();kit.clear(); armed='off'; s.route=arg; routeBase=ctx.model!.baseUrl; returnedTier=''; state(ctx);
    },['auto','codex','siwc']);
    function wsRetryEnabled() {
        const retry=pi.getSettings().retry;
        return retry?.enabled!==false && retry?.maxRetries!==0;
    }
    command('astra-ws','设置并保存 WebSocket 增量传输偏好',async(arg,ctx)=>{
        if (!arg || arg==='status') {
            const label=wsOnly ? 'WS Only · ' : '';
            if (wsPending) return note(ctx,label+'WS? · 已启用，首次请求前检查网关能力。');
            const a=transport?.stats;
            return note(ctx,a ? [label+wire,'全量 '+a.full,'增量 '+a.delta,'回退 '+a.fallback,
                '重连 '+a.reconnect+' · 恢复 '+a.resumes+(transport?.resume?'':'（网关不支持断线续收）'),
                '原请求重试 '+a.retries+(!transport?.upstreamInterrupt?'（网关不能确认上游中断）':
                    wsRetryEnabled()?'':'（Pi 已关闭重试）'),
                transport?.uploadProgress?'网关上传回执 · 上传超时 '+a.uploadTimeouts:'网关不支持上传回执',
                transport?.lastReason && '最近异常：'+transport.lastReason,
                'WS 请求体 '+a.bytes+' B / 对应全量 '+a.fullBytes+' B',
                a.input ? '缓存读取 '+a.read+'/'+a.input+' ('+(100*a.read/a.input).toFixed(1)+'%)' : '暂无缓存统计'].filter(Boolean).join(' · ') : 'WebSocket 关闭 · 原始 HTTP SSE');
        }
        if (!['off','on','only'].includes(arg)) return note(ctx,'/astra-ws on|only|off|status','warning');
        const n=epoch;
        if (arg==='off') {stopSocket();state(ctx);}
        else if (transport && !transport.disabled && wsOnly===(arg==='only')) state(ctx);
        else await enableSocket(ctx,false,arg==='only');
        // Persist the requested policy, not the temporary result of the handshake.
        if (n===epoch) await persist(ctx,{ws:arg==='only'?'only':arg==='on'});
    },['status','only','on','off']);
    function installAdapter(ctx:ExtensionContext,adapter:ReturnType<typeof import('@earendil-works/pi-ai/compat').openAIResponsesApi>,
        base:string,generation:number,socket?:Transport,only=false) {
        if (ctx.modelRegistry.getRegisteredProviderConfig(PROVIDER) || ctx.modelRegistry.getRegisteredNativeProvider(PROVIDER))
            throw Error('已有其他扩展接管此提供商');
        const sessionId=ctx.sessionManager.getSessionId();
        const endpoint=base.replace(/\/$/,'')+'/responses';
        pi.registerProvider(PROVIDER, {api:API,streamSimple(model,context,options={}) {
            const local=target(model) && model.baseUrl===base && options.sessionId===sessionId &&
                generation===wsGeneration && !!run;
            const use=local && socket && !socket.disabled;
            // A pending WS retry must not silently fall through to HTTP if
            // the model endpoint or session changed before Pi rebuilt the turn.
            const retryKey=generation===wsGeneration && target(model) ? run?.wsRetryKey : undefined;
            if (retryKey && local && run) run.wsRetryKey=undefined;
            const fetcher=options.fetch ?? globalThis.fetch;
            // The OpenAI SDK normally aborts the whole fetch before its first
            // response. Use Pi's disabled sentinel only for our WS transport:
            // it owns connect/upload/response timers and any HTTP fallback.
            const opts=use || retryKey || (only && target(model)) ? {...options,maxRetries:0,
                timeoutMs:use ? 0x7fff_ffff : options.timeoutMs,
                fetch:((url,init)=>use && socket ? socket.send(url,init,fetcher,endpoint,options.signal,options.timeoutMs,retryKey) :
                    Promise.resolve(wsOnlyError())) as typeof fetch} : options;
            const projected=local && kit.enabled ? toolModel(model,kit.additionalTools,kit.grammar) : model;
            return adapter.streamSimple(projected as Parameters<typeof adapter.streamSimple>[0],context,opts);
        }});
        adapterInstalled=true;
    }
    async function enableSocket(ctx:ExtensionContext, automatic:boolean, only=wsOnly, handshake?:Awaited<ReturnType<typeof discover>>) {
        stopSocket();
        wsOnly=only;
        const unavailable=(reason:string)=>note(ctx,reason+(only?'，WS Only 已阻止 HTTP 推理。':'，保持 SSE。'),'warning');
        const generation=wsGeneration;
        const base=ctx.model!.baseUrl;
        // Pi is already busy during before_agent_start. Only a manual command must stay idle.
        const current=()=>generation===wsGeneration && (automatic || ctx.isIdle()) &&
            target(ctx.model) && ctx.model?.baseUrl===base;
        try {
            if (typeof globalThis.WebSocket!=='function') return unavailable('Node 缺少 WebSocket');
            const {data}=handshake ?? await discover(ctx);
            if (!current()) return;
            if (data.features?.websocket_delta!==true) return unavailable('网关未启用 WebSocket');
            const {openAIResponsesApi}=await import('@earendil-works/pi-ai/compat');
            if (!current()) return;
            const socket=new Transport((value:string,retryKey?:string)=>{
                if (generation!==wsGeneration) return;
                if (run && value==='WS 429') run.retryableLimit=true;
                if (run && retryKey && !run.wsRetried) run.wsFailure={key:retryKey};
                wire=value==='WS 429'?'WS 429 · 上游限流，本轮未开始':value;paint(ctx);
                if (value==='SSE') note(ctx,'WebSocket：'+(transport?.lastReason || '不可续接')+'，已切回全量 SSE。','warning');
            },globalThis.WebSocket,{only,resume:data.features.websocket_resume===true,
                uploadProgress:data.features.websocket_upload_progress===true,
                upstreamInterrupt:data.features.websocket_upstream_interrupt===true});
            installAdapter(ctx,openAIResponsesApi(),base,generation,socket,only);
            transport=socket;wire='WS?';
            if (!automatic) state(ctx);
        } catch {
            if (current()) unavailable('无法启用 WebSocket，请检查网关能力与 Pi 版本');
        } finally {
            if (generation===wsGeneration && !transport) {wsPending=only;paint(ctx);}
        }
    }
    command('astra-reset','复位本扩展，不改 Pi 的模型设置',(_,ctx)=>{reset(ctx);state(ctx);});
    command('astra-tools','设置并保存搜索、动态工具和 Lark 语法偏好',async(arg,ctx)=>{
        if (!arg || arg==='status') return note(ctx,kit.status());
        const patch=toolChange(arg);
        if (!patch) return note(ctx,'/astra-tools on | off | search client|off | server <函数名...> | additional on|off | grammar on|off | status','warning');
        const current=kit.options;
        const next={...current,...patch};
        if (next.toolSearch!==current.toolSearch || next.additionalTools!==current.additionalTools || next.grammar!==current.grammar) {
            try {applyTools(next);}
            catch (err) {return note(ctx,err instanceof Error?err.message:'未能切换原生工具。','warning');}
            if (!kit.enabled && !transport && adapterInstalled) stopSocket();
            resetCompaction();paint(ctx);
        }
        note(ctx,kit.status());
        await persist(ctx,patch);
    },['on','off','client','server','search client','search off','additional on','additional off','grammar on','grammar off','status']);
    command('fast','查看或保存 Fast 请求偏好（高速档可能额外消耗额度）',async(arg,ctx)=>{
        if (!arg || arg==='status') return note(ctx,`Fast 请求：${s.fast?'开':'关'} · 默认：${preferences.fast?'开':'关'}`);
        if (arg!=='on' && arg!=='off') return note(ctx,'/fast on|off|status','warning');
        const enabled=arg==='on';
        s.fast=enabled;returnedTier='';paint(ctx);
        const label=enabled?'已开启 Fast 请求（可能额外消耗额度）':'已关闭 Fast 请求';
        await persist(ctx,{fast:enabled},label);
    },['status','on','off']);
    for (const [name,choices] of [['vision',['auto','original','high','low']],['verbosity',['auto','high','medium','low']]] as const) {
        command(name,`Astra ${name} ${choices.join('|')}`,(arg,ctx)=>{
            if (!(choices as readonly string[]).includes(arg)) return note(ctx,`/${name} ${choices.join('|')}`,'warning');
            s[name]=arg;state(ctx);
            if (arg==='original') note(ctx,'原图精度已开启。既有历史缩图不会恢复；可重新读取或使用 /astra-media image。');
        },[...choices]);
    }
    command('astra-schema','选择性开启 developer 消息和封闭 schema 的 strict 标记',(arg,ctx)=>{
        if (arg==='off') {s.strict=false;s.developer=false;}
        else if (['strict','developer','both'].includes(arg)) {s.strict=arg!=='developer';s.developer=arg!=='strict';}
        else return note(ctx,'/astra-schema strict|developer|both|off','warning');
        state(ctx);
    },['off','strict','developer','both']);
    command('native-tools','启用指定的上游托管工具；可能额外消耗额度',(arg,ctx)=>{
        const tools:Record<string,unknown>[]=[];
        for (const token of arg==='off'?[]:arg.split(/\s+/)) {
            if (token==='web') tools.push({type:'web_search'});
            else if (token==='image') tools.push({type:'image_generation', output_format:'png'});
            else if (token==='code') tools.push({type:'code_interpreter', container:{type:'auto'}});
            else if (/^files:vs_[\w-]{1,128}$/.test(token)) tools.push({type:'file_search',vector_store_ids:[token.slice(6)]});
            else return note(ctx,'/native-tools off 或 /native-tools web image code files:vs_…（可选其一）','warning');
        }
        if (new Set(tools.map(t=>t.type)).size!==tools.length) return note(ctx,'工具类型不能重复。','warning');
        replay.clear();s.tools=tools;image=undefined;state(ctx);
        if (tools.length) note(ctx,'上游直接执行托管工具，可能消耗额外额度；不会自动降级。','warning');
    },['off','web','image','code']);
    command('astra-compact','保存原生压缩：auto、codex（窗口 90%）、固定阈值、off；now 仅一次，status 查看',async(arg,ctx)=>{
        if (arg==='now') return compactNow(ctx);
        if (!arg || arg==='status') {
            if (!s.compaction && !compactCount && !run?.compactNow) return note(ctx,'原生内联压缩关闭。');
            const usage=lastCompactInput===undefined?'未报告':lastCompactInput+' tokens';
            return note(ctx,[
                '原生内联压缩：'+(s.compaction ? compactLabel() : '自动压缩已关闭'), run?.compactNow && '手动压缩中',
                '已确认加密压缩 '+compactCount+' 次',
                compactCount && '最近一次压缩请求输入：'+usage,
                '最近一次请求省去 '+lastSaved+' 个历史项。Pi 本地历史未删除。',
            ].filter(Boolean).join(' · '));
        }
        const next=parseCompaction(arg,ctx.model!.contextWindow);
        if (next===undefined)
            return note(ctx,'/astra-compact now | auto | codex | 至少 1024 且低于上下文窗口的整数 | status | off','warning');
        if (next?.mode!==s.compaction?.mode || next?.threshold!==s.compaction?.threshold || (!next && compactCount)) {
            resetCompaction();s.compaction=next;
        }
        if (next?.threshold && next.threshold<16000) note(ctx,'很低的阈值适合小型验证，可能频繁压缩并增加消耗。','warning');
        state(ctx);
        await persist(ctx,{compact:next?.mode==='fixed'?String(next.threshold):arg});
    },['now','auto','codex','status','off','200000']);
    command('astra-save-image','把最近一次上游 PNG 结果另存到新文件',async(arg,ctx)=>{
        try {await saveImage(image,ctx.cwd,arg);note(ctx,'PNG 已保存。');}
        catch {note(ctx,'需要有效的上游 PNG 和一个不存在的本地 .png 路径。','warning');}
    });
    command('astra-media','单次发送原图、音频或已上传的视频 ID',async(arg,ctx)=>{
        if (!ctx.hasUI) return;
        const n=epoch;
        let request;
        try {request=parseMedia(arg);} catch {return note(ctx,mediaUsage,'warning');}
        const ok=await ctx.ui.confirm('发送给当前上游？',`${request.kind}: ${request.source}\n本次任务含工具续轮均可访问此媒体。`);
        if (!ok || n!==epoch || !ctx.isIdle()) return;
        try {
            const item=await attachment(request,ctx.cwd);
            if (n!==epoch || !ctx.isIdle()) return;
            submit(`${item.tag}\n${request.question}`,armed,item);
        } catch {discardPending();note(ctx,'发送失败：检查本地媒体路径、文件格式和 20 MiB 上限。','error');}
    });
    command('persistent','client [分钟] 本地计时；native/hybrid [续期次数] 需上游托管 clock；agent 有界续跑',(arg,ctx)=>{
        if (!arg || arg==='status') {
            state(ctx);
            if (run?.native) {
                const t=run.native;
                note(ctx,`已完成 ${t.turns} 步 · 本地总截止 ${localTime(t.until)} · 连续等待 ${t.waits}/2`);
            } else {
                const saved=checkpoint(ctx);
                if (saved) note(ctx,`原生断点 · ${saved.route} · ${localTime(saved.at)} · ${saved.turns} 步`+
                    (saved.retryAt>Date.now()?' · 建议等待至 '+localTime(saved.retryAt):'')+' · /persistent resume');
            }
            return;
        }
        if (['off','stop','pause'].includes(arg)) {
            const active=run && run.mode!=='off';
            if (arg==='pause' && !run?.native) return note(ctx,'没有正在运行的原生任务。','warning');
            if (arg==='pause') save(ctx,'paused'); else closeBookmark(ctx);
            if (run?.native) {
                run.native.controller.abort();run.native=undefined;
                replay.clear();capture=undefined;
            }
            if (run?.mode==='client') {replay.clear();capture=undefined;}
            clearClock();discardPending(); armed='off'; if (run) run.mode='off';
            if (active && arg!=='off') ctx.abort();
            state(ctx);return;
        }
        const match=/^(?:agent|on)(?: ([1-5]))?$/.exec(arg);
        const client=/^client(?: ([1-9]\d{0,3}))?$/.exec(arg);
        const native=/^(native|hybrid|resume)(?: ([0-3]))?$/.exec(arg);
        if (match) {armed='agent';limit=Number(match[1]??3);}
        else if (client && Number(client[1]??30)<=1440) {
            if (!prepareClock()) return note(ctx,'curr_time 已被占用或不在 Pi 允许的工具中，未开启。','warning');
            clientMinutes=Number(client[1]??30);armed='client';
            note(ctx,`实验：下一任务使用客户端时钟，最多 ${clientMinutes} 分钟。临时请求 effort=disabled，不请求 Fast；不是服务端 24h 模式。Esc 可中止。`,'warning');
        } else if (native) {
            const resuming=native[1]==='resume';
            const saved=resuming ? checkpoint(ctx) : undefined;
            if (resuming && !saved) return note(ctx,'当前会话分支没有可用的原生断点。','warning');
            if (s.route==='auto' || (saved && saved.route!==s.route))
                return note(ctx,saved ? '请先恢复原通道：/astra-route '+saved.route : '先用 /astra-route siwc 或 /astra-route codex 指定通道。','warning');
            if (saved && (s.tools.length || saved.retryAt>Date.now()))
                return note(ctx,s.tools.length?'请先 /native-tools off；断点不重放托管工具。':'请等待上游额度恢复至 '+localTime(saved.retryAt),'warning');
            if (pi.getSettings().retry?.provider?.maxRetries) return note(ctx,'原生模式需将 retry.provider.maxRetries 设为 0，避免底层提前重发。','warning');
            hybrid=saved ? saved.hybrid===true : native[1]==='hybrid';
            extra=Number(native[2]??0);limit=3;
            note(ctx,`原生 beta 需上游支持托管 clock；仅在收到服务端截止时间后确认。额外续期≤${extra}，总预算≤${24*(extra+1)}h（含等额度），可能大量消耗额度；Esc 暂停。`,'warning');
            if (saved) submit(RESUME,'native',undefined,saved.origin);
            else armed='native';
        } else return note(ctx,'/persistent agent [1-5] | client [1-1440] | native|hybrid|resume [0-3] | status|pause|off|stop','warning');
        state(ctx);
    },['agent','client','client 1440','native','native 1','hybrid','status','pause','resume','off','stop']);
    command('goal','启动一次有界目标任务（默认 Pi 续跑）',(arg,ctx)=>{
        if (!arg) return note(ctx,'/goal <明确目标与验收标准>','warning');
        if (armed==='off') limit=3;
        submit(arg,armed==='off'?'agent':armed);paint(ctx);
    });

    pi.on('input',(e,ctx)=>{
        if (run?.native?.waitingUntil) {
            note(ctx,'正在等额度。请先用 /persistent pause 暂停，或 /persistent stop 取消。','warning');
            if (ctx.mode==='tui' && e.source==='interactive') ctx.ui.setEditorText(e.text);
            return {action:'handled'};
        }
        if (pending && (e.source!=='extension' || e.text!==pending.prompt)) discardPending();
    });
    pi.on('message_start',(e,ctx)=>{
        // Queued input may arrive without another before_agent_start.
        if (run?.compactNow && (e.message.role==='user' || (e.message.role==='custom' && run.compactNow.sent))) {
            run.compactNow.beginQueuedTask?.();
            finishCompactNow(ctx);
        }
        if (!run || e.message.role!=='user') return;
        if (!run.userSeen) {run.userSeen=true;return;}
        // Queued steering/follow-ups are delivered without another before_agent_start.
        if (media || run.mode!=='off') {
            if (run.native) {closeBookmark(ctx);run.native.controller.abort();run.native=undefined;}
            clearClock();run.mode='off'; media=undefined; capture=undefined; replay.clear();paint(ctx);
        }
    });
    pi.on('before_agent_start',async (e,ctx)=>{
        const manual=e.messageType==='custom' && e.message.customType===COMPACT_TURN && run?.compactNow;
        if (!target(ctx.model) || (e.messageType!=='user' && !manual)) return;
        if (agents.enabled && !agents.allowed(ctx)) {
            note(ctx,'Codex V2 工具或模型端点已改变，请重新启用。','error');ctx.abort();return;
        }
        if (s.route!=='auto' && routeBase!==ctx.model!.baseUrl) {
            const strict=wsOnly;
            reset(ctx);
            if (strict) wsOnly=wsPending=true;
        }
        // A manual compaction can be the first request after reload. Validate
        // the same Codex route before capturing a window for the next user turn.
        let handshake:Awaited<ReturnType<typeof discover>>|undefined;
        if (pendingAgentMode!=='off' && s.route!=='siwc' && (pending?.mode??armed)==='off') {
            const n=epoch,base=ctx.model!.baseUrl,mode=pendingAgentMode;
            try {
                handshake=await discover(ctx);
                if (n!==epoch || ctx.signal?.aborted) return;
                if (ctx.model?.baseUrl!==base || !target(ctx.model) || mode!==pendingAgentMode || !ctx.isProjectTrusted()) {
                    ctx.abort();return;
                }
                if (!activateAgents(ctx,mode,handshake.data.routes.codex)) {
                    ctx.abort();return;
                }
            } catch {
                if (n===epoch) {
                    note(ctx,'未能恢复 Codex V2，已停止本次请求。检查网关及工具权限，或 /astra-agents off。','error');
                    ctx.abort();
                }
                return;
            }
        }
        // An unavailable strict transport stays armed. Never silently use the stock provider.
        if (wsPending) {
            const n=epoch;
            await enableSocket(ctx,true,wsOnly,handshake);
            if (n!==epoch) return;
            if (wsOnly && !transport) {ctx.abort();return;}
        }
        if (kit.enabled && !adapterInstalled) {
            const n=epoch, generation=wsGeneration;
            try {
                const {openAIResponsesApi}=await import('@earendil-works/pi-ai/compat');
                if (n!==epoch || generation!==wsGeneration) {ctx.abort();return;}
                installAdapter(ctx,openAIResponsesApi(),ctx.model!.baseUrl,generation);
            } catch {note(ctx,'无法安装原生工具适配器，请检查提供商冲突或 /astra-tools off。','error');ctx.abort();return;}
        }
        const beginAgents=()=>{
            // Only inherit project guidance Pi has already selected. Never read
            // extra files, copy the conversation or inject delegation hints.
            const rules=agents.mode==='dev' ? e.systemPromptOptions?.contextFiles?.map(f=>f.content).join('\n\n') : '';
            agents.begin(ctx,transport,wsOnly,()=>paint(ctx),rules);
        };
        // Leave saved workers untouched even if maintenance fails or is cancelled.
        if (manual && agents.enabled) manual.beginQueuedTask=beginAgents;
        if (e.messageType!=='user') return; // Maintenance does not consume a pre-armed task.
        const submission=pending?.prompt===e.prompt ? pending : undefined;
        media=submission?.item; discardPending();
        const mode=submission?.mode ?? armed;
        run=newRun(mode);
        if (agents.enabled) beginAgents();
        armed='off';
        if (mode==='client') startClock(run,ctx);
        if (mode==='native') {
            run.native=new NativeTask(extra,hybrid,run.started);run.origin=submission?.origin;
            if (media || s.tools.length) note(ctx,'本任务含媒体或托管工具，不创建可重启断点。','warning');
            else if (!ctx.sessionManager.getSessionFile()) note(ctx,'临时会话：断点仅在本进程中可用。','warning');
        }
        const hint=goalInstructions(run.native?.hybrid?'agent':run.mode);
        paint(ctx);
        // Pi folds system patches into the first message for this adapter. Append a
        // task-local note instead so enabling /goal doesn't rewrite the entire prefix.
        if (hint) return {message:{customType:'astra-task',display:false,
            content:'[Pi task settings: for the immediately preceding user request only; expire on the next user request.]\n'+hint}};
    });
    function replayFailure(ctx:ExtensionContext, reason:string) {
        const native=run?.mode==='native' || run?.mode==='client';
        clearClock();
        if (run) {run.failed=true;run.mode='off';run.native?.controller.abort();}
        replay.clear();capture=undefined;paint(ctx);
        note(ctx,'原生事件无法安全回放：'+reason+(native?'，已中止以防重复计时。':''),'warning');
        if (native) ctx.abort();
    }
    pi.on('turn_start',()=>{
        capture=undefined;
        if (run) {
            run.wsFailure=undefined;
            run.agentHttpStatus=undefined;run.effortRetryEntry=undefined;
            run.limitRetries=run.retryableLimit ? (run.limitRetries??0)+1 : 0;
            run.retryableLimit=false;run.finished=false;run.native?.resetAttempt();
        }
    });
    pi.on('before_provider_headers',(e,ctx)=>{
        if (run && target(ctx.model) && agents.enabled) e.headers['X-SIWC-Upstream']='codex';
        else if (run && target(ctx.model) && s.route!=='auto' && routeBase===ctx.model!.baseUrl)
            e.headers['X-SIWC-Upstream']=s.route;
    });
    pi.on('before_provider_request',(e,ctx)=>{
        if (wsOnly && target(ctx.model) && !transport) {ctx.abort();return;}
        let p=e.payload as any;
        if (!run) return;
        if (!target(ctx.model) || p?.model!==MODEL || !Array.isArray(p.input)) {
            if (run.compactNow || agents.enabled) ctx.abort();
            return;
        }
        const native=run.mode==='native', client=run.mode==='client', manual=run.compactNow;
        const settings=manual?.settings ?? s;
        // A one-shot window can still be replayed when automatic compaction is off.
        const compact=!!(settings.compaction || replay.latest);
        if (manual?.sent) {ctx.abort();return;} // Never turn a Pi retry into another manual attempt.
        // Pi may reuse the last tool snapshot for a queued follow-up even after
        // setActiveTools. Do not advertise a clock whose task has ended.
        if (!client && clockRegistered && Array.isArray(p.tools) && p.tools.some(isClientClock))
            p={...p,tools:p.tools.filter((tool:unknown)=>!isClientClock(tool))};
        if (kit.enabled) {
            try {p=kit.request(p,clockRegistered?client:undefined);}
            catch (err) {
                note(ctx,'原生工具状态不一致，已停止。请检查 /astra-tools status 或关闭。'+(err instanceof Error?err.message:''),'error');
                ctx.abort();return;
            }
        }
        if (agents.enabled) {
            try {
                if (!agents.allowed(ctx)) throw Error();
                p=agents.request(p,{maintenance:!!manual});
            } catch {
                note(ctx,'Codex V2：工具权限、会话或原生回放不匹配，已中止。','error');ctx.abort();return;
            }
        }
        capture=(agents.enabled || kit.enabled || native || s.tools.length || settings.compaction || media?.tool) ? new Capture() : undefined;
        if (capture && settings.compaction) capture.prefix=inputPrefix(p.input);
        if (compact) lastSaved=0;
        const applyVision=s.vision!=='auto' && p.input.some((item:any)=>{
            const parts=item?.role==='user' ? item.content : item?.type==='function_call_output' ? item.output : null;
            return Array.isArray(parts) && parts.some(part=>part?.type==='input_image' && part.detail!==s.vision);
        });
        if (!client && !capture && !compact && !media && !s.fast && !s.developer && !s.strict && !applyVision && s.verbosity==='auto')
            return p===e.payload ? undefined : p;
        let missing=false;
        let next=transform(p,client?{...s,fast:false}:settings,replay,native,media,()=>{missing=true;});
        if (native && (!next || next.input.some((v:any)=>v.type==='configuration_update' && v.reasoning?.effort))) {
            replayFailure(ctx,'与已有会话协议不兼容');return;
        }
        if (missing) {
            if (native || client || !compact || s.tools.length || media) {replayFailure(ctx,'历史锚点缺失或已修改');return;}
            transport?.release();replay.clear();
            note(ctx,'原始历史已更改，丢弃旧压缩项，改用 Pi 当前历史。','warning');
            next=transform(p,settings,replay,false,undefined,()=>{});
        }
        if (manual) {
            if (!next || next.conversation || next.background || next.reasoning?.experimental?.persistent) {
                ctx.abort();return;
            }
            manual.sent=true;
            next.tools=[];
            next.input=next.input.filter((x:any)=>x.type!=='additional_tools').map((x:any)=>
                x.type==='tool_search_output' ? {...x,tools:[]} : x);
            delete next.tool_choice;
            delete next.parallel_tool_calls;
            // The output budget includes reasoning, not just the visible OK. Keep
            // Pi's tighter context clamp and change effort only on this request.
            delete next.reasoning_effort;
            next.reasoning={...next.reasoning,effort:'low'};
            next.max_output_tokens=Math.min(COMPACT_OUTPUT_LIMIT,ctx.model!.maxTokens ?? Infinity,next.max_output_tokens ?? Infinity);
        }
        if (client) {
            if (!run.deadline || Date.now()>=run.deadline) {ctx.abort();return;}
            next=clientRequest(next,run.started,run.deadline);
            if (!next) {note(ctx,'客户端时钟缺失或请求配置冲突，已中止。','warning');ctx.abort();return;}
        }
        awaitingManualReplay=false;
        if (compact && next && !native && !media && !s.tools.length) {
            const original=next.input;
            next.input=replay.compact(original,kit.enabled && !kit.additionalTools ? next.tools : undefined);
            lastSaved=original.length-next.input.length;
        }
        if (native && run.native) {
            if (!run.user) save(ctx,'started');
            const reason=run.native.prepare(next);
            if (reason) {replayFailure(ctx,reason);return;}
            if (run.native.update) note(ctx,'本次将随工具结果请求续期 24h，等待上游确认。');
        }
        return next;
    });
    pi.on('after_provider_response',(e,ctx)=>{
        if (run?.native && target(ctx.model)) run.native.http(e.status,e.headers);
        if (run && agents.enabled && target(ctx.model)) run.agentHttpStatus=e.status;
    });
    pi.on('provider_stream_event',(e,ctx)=>{
        if (!run || e.provider!==PROVIDER || e.model!==MODEL || e.api!==API) return;
        run.agentHttpStatus=undefined;
        capture?.receive(e.data);
        run.native?.observe(e.data);
        const event=e.data as {type?:string,response?:{service_tier?:unknown,reasoning?:{effort?:unknown}}};
        if (event?.type!=='response.completed') return;
        if (run.mode==='client') {
            if (event.response?.reasoning?.effort!=='disabled' && !run.effortWarned) {
                note(ctx,'上游未确认 effort=disabled；仅 Pi 本地时限有效。','warning');
                run.effortWarned=true;
            }
            return;
        }
        if (!s.fast) return;
        const tier=event.response?.service_tier;
        const actual=typeof tier==='string' && ['default','priority','fast','flex','standard','auto'].includes(tier) ? tier : '';
        if (actual!==returnedTier) {
            returnedTier=actual;paint(ctx);
            if (actual==='default') note(ctx,'Fast 已请求，但上游返回 default，未确认加速。','warning');
        }
    });
    pi.on('message_end',(e,ctx)=>{
        const m=e.message, task=run?.native;
        if (m.role!=='assistant') return;
        if (run?.compactNow && (m.stopReason==='toolUse' || m.content.some(b=>b.type==='toolCall')))
            return {message:{...m,content:[],stopReason:'error',errorMessage:'Astra：手动压缩期间禁止执行工具。'}};
        if (kit.enabled && run && !run.compactNow && target(ctx.model)) {
            const response=capture?.complete;
            const message=kit.message(m,response);
            if (message) {
                if (task && (!response || task.validate(response.output)))
                    return {message:{...m,content:[],stopReason:'error',errorMessage:'Astra：未确认原生计时，未执行搜索。'}};
                return {message};
            }
        }
        if (agents.enabled && run && target(ctx.model)) {
            const message=agents.message(m,capture?.complete);
            if (message) return {message};
        }
        if (!task || !target(ctx.model)) return;
        if (m.stopReason==='toolUse') {
            // Pi persists message_end *before* it dispatches local calls. Turn an
            // unconfirmed activation/update into an error before any side effects.
            const response=capture?.complete;
            const issue=(!response?.id || response.id!==m.responseId) ? '缺少完整响应' : task.validate(response.output);
            if (issue) return {message:{...m,stopReason:'error',errorMessage:'Astra：'+issue+'，未执行工具。'}};
        }
        if (m.stopReason!=='error') return;
        if (!task.turns && /unsupported tool type.*clock|clock.*(?:unsupported|not supported)/i.test(m.errorMessage??'')) {
            if (run) run.unsupportedClock=true;
            note(ctx,'当前上游拒绝托管 clock，服务端持续推理未启用。可另发 /persistent client 30 使用 Pi 计时；未自动降级。','warning');
        } else if (!task.confirmed && /siwc_ws_rejected/.test(m.errorMessage??''))
            note(ctx,'WS 拒绝原生请求，未观察到截止时间。可另发 /persistent client 30 使用 Pi 计时。','warning');
        const failure=task.classify(m);
        if (!failure) return;
        task.failure=failure;
        // Pi retries errors such as "429" in seconds. For a known reset or an unsafe
        // partial stream, keep this an error but let only our bounded policy handle it.
        return {message:{...m,errorMessage:'Astra：'+failure.reason}};
    });
    pi.on('turn_end',async (e,ctx)=>{
        const m=e.message;
        if (!run || !target(ctx.model) || m.role!=='assistant') return;
        if (e.outcome!=='completed' || !['stop','toolUse'].includes(m.stopReason)) {
            capture=undefined;
            if (run.compactNow) {
                if (m.stopReason==='length') {
                    const {output,reasoning}=m.usage ?? {};
                    const usage=Number.isSafeInteger(output) && Number.isSafeInteger(reasoning)
                        ? `，输出 ${output} tokens，其中推理 ${reasoning}` : '';
                    run.compactNow.failure=`上游因输出上限截断了响应（max_output_tokens${usage}）`;
                }
                if (m.stopReason==='error') ctx.abort(); // Do not enter Pi's normal retry loop.
                return;
            }
            const task=run.native;
            if (task) {
                const denied=task.failure;
                if (!denied || m.stopReason!=='error') return; // Pi owns ordinary retries/overflow recovery.
                const signal=ctx.signal;
                if (denied.at) note(ctx,'上游建议恢复时间：'+localTime(denied.at),'warning');
                if ((!denied.wake && !denied.renew) || !signal || signal.aborted || ctx.hasPendingMessages() ||
                    e.context.pendingMessages.length || e.toolResults.length || e.continue) return;
                if (denied.wake) {
                    task.waitingUntil=denied.wake;save(ctx,'waiting');paint(ctx);
                    note(ctx,'已暂停请求，等待额度至 '+localTime(denied.wake)+'。Esc 可取消等待。','warning');
                    const ok=await task.wait(denied.wake,signal);
                    if (!ok || run?.native!==task) return;
                    paint(ctx);
                }
                if (!signal.aborted && !task.controller.signal.aborted && !ctx.hasPendingMessages()) task.retryEntry=e.messageEntryId;
                return;
            }
            if (m.stopReason==='error' && run.retryableLimit) return;
            if (e.outcome==='error' && m.stopReason==='error' && !m.responseId && !m.content.length &&
                !e.toolResults.length && agents.rejectEffort(run.agentHttpStatus,m.errorMessage)) {
                note(ctx,'Codex 拒绝扩展后的 spawn_agent 声明，子代理改为跟随直接父级。','warning');
                paint(ctx);
                if (!media && !s.tools.length && !e.continue && wsRetryEnabled()) run.effortRetryEntry=e.messageEntryId;
                else run.failed=true;
                return;
            }
            // Only a scoped transport failure qualifies, never an error string alone.
            if (run.wsFailure && !run.failed && run.userSeen &&
                (run.mode==='off' || run.mode==='agent') && !media && !s.tools.length &&
                e.outcome==='error' && m.stopReason==='error' && m.errorMessage?.includes(UPSTREAM_INTERRUPTED) &&
                e.messageEntryId && !e.toolResults.length &&
                m.content.every(b=>b.type==='text' || b.type==='thinking') &&
                !e.continue && !ctx.signal?.aborted && !ctx.hasPendingMessages() && !e.context.pendingMessages.length) {
                run.wsFailure.entry=e.messageEntryId;return;
            }
            run.failed=true;
            return;
        }
        if (kit.enabled) kit.results(e.toolResults);
        run.finished=m.stopReason==='stop';
        run.tokens+=m.usage?.output ?? 0;
        run.last=m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n').trim();
        const response=capture?.complete, prefix=capture?.prefix;
        capture=undefined;
        if (!response || !response.id || response.id!==m.responseId) {
            if (run.native && (m.stopReason==='toolUse' || run.native.update)) replayFailure(ctx,'缺少完整响应');
            return;
        }
        if (run.native) {
            const error=run.native.accept(response.output);
            if (error && (m.stopReason==='toolUse' || run.native.update)) return replayFailure(ctx,error);
            if (!error && run.native.update) note(ctx,'上游已确认续期至 '+localTime(run.native.deadline));
            if (!run.finished) save(ctx,'running');
            paint(ctx);
        }
        if (s.tools.some(t=>t.type==='image_generation')) {
            const img=response.output.find((v:any)=>v.type==='image_generation_call' && typeof v.result==='string');
            if (img && img.result.length<=24*1024*1024) {image=img.result;note(ctx,'上游 PNG 已就绪：/astra-save-image <新文件.png>');}
        }
        const manual=run.compactNow;
        const previous=replay.latest;
        const encrypted=response.output.some(isCompact);
        if (manual && (!manual.sent || !prefix || !run.finished || ctx.signal?.aborted)) return;
        if (manual && !encrypted) {
            manual.failure='上游已完成响应，但未返回有效的加密压缩项';
            return;
        }
        const previousBatch=replay.batches.at(-1);
        const error=replay.record(response,manual?.settings ?? s,run.mode==='native',!!media?.tool,run.native?.update,prefix,kit.server);
        if (agents.calls.size && replay.batches.at(-1)!==previousBatch) run.hasAgentReplay=true;
        if (manual && (error || !replay.latest || replay.latest===previous)) {
            manual.failure='加密压缩项未通过回放校验';
            return;
        }
        if (error) replayFailure(ctx,error);
        else if ((manual || s.compaction) && encrypted) {
            compactCount++;lastCompactInput=response.inputTokens;paint(ctx);
            if (manual) {
                manual.confirmed=true;awaitingManualReplay=true;
                note(ctx,'已确认本次原生加密压缩；常规模式：'+compactLabel()+'。原始历史保留在 Pi。');
            } else if (compactCount===1) note(ctx,'已收到上游加密压缩项；原始历史保留在 Pi。');
        }
    });
    pi.on('agent_before_settle',(e,ctx)=>{
        if (run?.wsFailure?.entry) {
            const {entry,key}=run.wsFailure;
            run.wsFailure=undefined;
            if (!transport || transport.disabled || !wsRetryEnabled() || run.wsRetried ||
                e.outcome!=='error' || e.continue || !target(ctx.model) || ctx.signal?.aborted ||
                ctx.hasPendingMessages() || e.context.pendingMessages.length ||
                e.context.contextEntries.findLast(x=>x.messages.length)?.sourceEntry.id!==entry) {
                run.failed=true;return;
            }
            // Drop only the failed attempt from the model projection. Pi reissues
            // the same turn (including any completed tool results), not a prompt.
            // The transport must verify the full request before sending it.
            run.wsRetried=true;run.wsRetryKey=key;
            note(ctx,'WS 上游流已中断，无法续收。将核对并重试原请求一次。','warning');
            return {entries:[...e.entries,{type:'context_edit',targetId:entry,replacement:null}],continue:true};
        }
        const task=run?.native;
        const retry=task?.retryEntry || run?.effortRetryEntry;
        if (retry && e.outcome==='error' && !task?.controller.signal.aborted && !ctx.signal?.aborted && !e.continue &&
            target(ctx.model) && !ctx.hasPendingMessages() && !e.context.pendingMessages.length &&
            e.context.contextEntries.findLast(x=>x.messages.length)?.sourceEntry.id===retry) {
            // Reissue the same input. Drop only the rejected, empty assistant attempt
            // from the projection, not its raw audit entry or any prior tool result.
            if (task) task.retryEntry='';
            if (run) run.effortRetryEntry=undefined;
            return {entries:[...e.entries,{type:'context_edit',targetId:retry,replacement:null}],continue:true};
        }
        // An assistant-final context cannot continue *until* our custom_message is committed.
        // Pi validates canContinue on the rebuilt projection after this hook returns.
        if (!run || (run.mode!=='agent' && !(task?.hybrid && task.confirmed && run.finished)) ||
            run.failed || !target(ctx.model) || e.outcome!=='completed' || e.continue ||
            ctx.signal?.aborted || ctx.hasPendingMessages() || e.context.pendingMessages.length ||
            e.context.llmMessages.at(-1)?.role!=='assistant') return;
        const lines=run.last.split(/\r?\n/);
        if (lines.pop()?.trim()!==MARK) return;
        const step=lines.join(' ').trim().replace(/\s+/g,' ').slice(-800);
        const exhausted=task ? Date.now()>=task.until : run.tokens>=MAX_OUTPUT || Date.now()-run.started>=MAX_REVIEW_MS;
        if (!step || run.seen.has(step) || !run.remaining || exhausted) {
            if (task) run.finished=false;
            note(ctx,'未继续：没有新进展或达到自动续跑预算。','warning');return;
        }
        run.seen.add(step);run.remaining--;run.last='';
        if (task) {run.finished=false;save(ctx,'review');}
        paint(ctx);
        return {entries:[...e.entries,{type:'custom_message',customType:'astra-review',display:false,
            content:`Continue the active user objective with the next concrete check. Stay within the original scope. Stop if complete, blocked or waiting for permission. Additional review turns remaining: ${run.remaining}.`}],continue:true};
    });
    pi.on('agent_settled',(e,ctx)=>{
        if (!run) return;
        if (run.native) {
            run.native.controller.abort();
            if (run.unsupportedClock && !run.native.turns) closeBookmark(ctx);
            else if (run.finished && !run.failed && !e.aborted) {
                if (!run.native.confirmed) note(ctx,'未收到有效的 reasoning_deadline，不能确认原生持续模式生效。','warning');
                closeBookmark(ctx);
            } else if (run.user) {
                save(ctx,'paused');note(ctx,'任务中断，已保留当前分支的进度。核对后用 /persistent resume 继续。','warning');
            }
        }
        if (agents.box) {
            const used=agents.calls.size,failed=agents.box.failed;
            const incomplete=agents.box.running || agents.box.mail.length ||
                [...agents.calls.values()].some(r=>r.mail?.length && !r.accepted);
            agents.end(!e.aborted && !run.failed);
            if (used) {
                if (!e.aborted) note(ctx,'Codex V2：'+agents.status()+(incomplete?' · 存在未收取的结果，已结束子任务。':''),
                    incomplete || failed ? 'warning':'info');
                // The socket and any new replay batches can contain task-only
                // ciphertext. A verified window from before collaboration is still safe.
                if (replay.latest && !run.hasAgentReplay) transport?.release();
                else resetCompaction();
            }
        }
        if (run.compactNow) finishCompactNow(ctx);
        else if (run.mode==='native' || run.mode==='client' || media || e.aborted || run.failed || run.retryableLimit) replay.clear();
        clearClock();run=undefined;capture=undefined;media=undefined;paint(ctx);
    });
}
