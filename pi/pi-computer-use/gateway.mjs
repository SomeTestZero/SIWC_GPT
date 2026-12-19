// Optional native connector for the SIWC Gateway. Its route names, headers and
// capability handshake do not apply to Pi's normal computer_use tool.
export const routes=['codex','siwc'];
export const supportsNative = model => model?.provider==='gxy-gpt' &&
    model.id==='gpt-6.3-astra' && model.api==='openai-responses';

export async function connect(ctx,route,signal) {
    const model=ctx.model;
    if (!supportsNative(model) || !routes.includes(route))
        throw Error('Native mode requires gxy-gpt/gpt-6.3-astra and codex or siwc.');
    const base=new URL(model.baseUrl);
    const auth=await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok || !auth.apiKey || (auth.baseUrl && new URL(auth.baseUrl).href!==base.href) ||
        !['https:','http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
        throw Error('Invalid gateway configuration or credentials.');
    const headers={Authorization:`Bearer ${auth.apiKey}`};
    const endpoint=base.href.replace(/\/$/,'');
    const result=await fetch(`${endpoint}/capabilities?model=${model.id}`,{headers,redirect:'error',
        signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
    if (!result.ok) {await result.body?.cancel();throw Error('Gateway handshake failed.');}
    const caps=await result.json();
    if (caps?.object!=='siwc.capabilities' || caps.version!==1 || caps.model!==model.id ||
        caps.features?.single_attempt!==true || caps.features.route_selection!==true)
        throw Error('Gateway cannot confirm single-attempt, route-specific Responses.');
    return async (body,stop)=>{
        const res=await fetch(endpoint+'/responses',{method:'POST',body,redirect:'error',
            headers:{...headers,'Content-Type':'application/json','X-SIWC-Upstream':route,'X-SIWC-Single-Attempt':'1'},
            signal:AbortSignal.any([stop,AbortSignal.timeout(120000)])});
        if (!res.ok) {
            await res.body?.cancel();
            throw Error(`Native Computer Use: HTTP ${res.status}. No retry. The selected upstream may not support computer.`);
        }
        try {return await res.json();} catch {throw Error('Invalid non-streaming computer response.');}
    };
}
