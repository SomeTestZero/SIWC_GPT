import {lstat} from 'node:fs/promises';
import {join} from 'node:path';

// A small replacement language, NOT the hosted apply_patch protocol. Keeping one
// file per call lets Pi's edit perform one locked read/validate/write operation.
export const PATCH = 'astra_patch';
export const grammar = String.raw`start: "*** Begin Patch" NL FILE NL hunk+ "*** End Patch" NL?
hunk: "@@" NL removed+ added+
removed: MINUS NL
added: PLUS NL
FILE: /\*\*\* Update File: [^\r\n]+/
MINUS: /-[^\r\n]*/
PLUS: /\+[^\r\n]*/
NL: "\n"`;

export function parsePatch(input) {
    if (typeof input!=='string' || Buffer.byteLength(input)>256*1024 || /[\x00-\x08\x0b-\x1f\x7f]/.test(input))
        throw Error('Expected a UTF-8 LF patch of at most 256 KiB.');
    const lines=input.replace(/\n$/, '').split('\n');
    const path=lines[1]?.match(/^\*\*\* Update File: (.+)$/)?.[1];
    if (lines[0]!=='*** Begin Patch' || !path || lines.pop()!=='*** End Patch') throw Error('Invalid patch envelope.');
    // No platform-dependent path expansion (@, ~, drive letters, ADS, device names).
    if (path.length>1024 || /^[@~]/.test(path) || /[\\:*?"<>|]|[^\S ]/u.test(path) || path.split('/').some(s=>
        !s || s.trim()!==s || s.endsWith('.') || /^(?:\.git|\.pi|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)))
        throw Error('Use a workspace-relative file path with / separators.');
    const edits=[];
    let i=2;
    function block(prefix) {
        const body=[];
        while (lines[i]?.startsWith(prefix)) body.push(lines[i++].slice(1));
        if (!body.length) throw Error('Each @@ needs removed lines followed by replacement lines.');
        return body.join('\n');
    }
    while (i<lines.length) {
        if (lines[i++]!=='@@' || edits.length>=64) throw Error('Expected @@ (maximum 64 replacements).');
        const oldText=block('-'), newText=block('+');
        if (!oldText.trim() || oldText===newText) throw Error('Provide a unique nonblank original and a changed replacement.');
        edits.push({oldText,newText});
    }
    if (!edits.length) throw Error('Empty patch.');
    return {path,edits};
}

export function patchTool(authorized) {
    return {
        name:PATCH,label:'Astra Patch',exposure:'model-only',defaultActive:false,executionMode:'sequential',
        description:'Batch exact, unique non-overlapping replacements in ONE existing workspace file via edit. '+
            'Use / paths, no line numbers or context lines. Each @@ block has one or more - lines then one or more + lines. '+
            'Keep unchanged lines inside both blocks only if needed to identify a unique match. Example:\n'+
            '*** Begin Patch\n*** Update File: src/a.js\n@@\n-const n = 1;\n+const n = 2;\n*** End Patch',
        parameters:{type:'object',properties:{patch:{type:'string'}},required:['patch'],additionalProperties:false},
        constrainedSampling:{type:'grammar',variants:{openai_lark:grammar}},
        async execute(id, {patch}, signal, _update, ctx) {
            signal?.throwIfAborted();
            if (!authorized(id,patch,ctx)) throw Error('Astra patch requires an active edit tool and a completed native grammar call.');
            const args=parsePatch(patch);
            let file=ctx.cwd;
            const parts=args.path.split('/');
            for (const [i,part] of parts.entries()) {
                file=join(file,part);
                const st=await lstat(file);
                if (st.isSymbolicLink() || (i===parts.length-1 ? !st.isFile() || st.nlink!==1 : !st.isDirectory()))
                    throw Error('Only regular workspace files without links are supported.');
            }
            signal?.throwIfAborted();
            if (!authorized(id,patch,ctx)) throw Error('Tool state changed; patch cancelled.');
            // Nested calls run normal Pi permission hooks, file mutation queue,
            // conflict checks, BOM / line-ending handling and result reporting.
            const {result,isError}=await ctx.executeTool('edit',args,{signal});
            if (isError) throw Error(result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n') || 'Edit rejected.');
            return {content:result.content,details:result.details};
        },
    };
}
