import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { openBrowser } from '../pi-computer-use/browser.mjs';

const requireBrowser = createRequire(new URL('../pi-computer-use/browser.mjs', import.meta.url));
let skip = false;
try { requireBrowser.resolve('playwright-core'); }
catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    skip = 'playwright-core not installed next to browser.mjs';
}

async function server(t, handler) {
    const http = createServer(handler);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections(); }));
    return `http://127.0.0.1:${http.address().port}`;
}

async function fixture(t) {
    const outsideHits = [], hits = [];
    const outside = await server(t, (req, res) => { outsideHits.push(req.url); res.end(); });
    const origin = await server(t, (req, res) => {
        hits.push(req.url);
        switch (req.url) {
            case '/redirect': res.writeHead(302, { location: '/next' }); return res.end();
            case '/hop': res.writeHead(307, { location: `${outside}/secret-token` }); return res.end();
            case '/download': res.setHeader('Content-Disposition', 'attachment; filename=fixture.txt'); return res.end('fixture');
            case '/worker.js': res.setHeader('Content-Type', 'text/javascript'); return res.end('');
            case '/huge': res.setHeader('Content-Type', 'text/html'); return res.end(`<p>${'x'.repeat(40_000)}</p>`);
            case '/favicon.ico': return res.writeHead(204).end();
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><style>
            #pad {position:fixed; left:200px; top:200px; width:300px; height:200px; background:#187634; user-select:none}
            </style>
            <input id="name" aria-label="Name"><button id="save">Save</button>
            <button id="popup">Popup</button><a href="/download" download>Download</a>
            <div id="pad">Pad</div><p id="log"></p>
            <img src="${outside}/image"><img src="/hop">
            <script>
            const pad = document.querySelector('#pad'), input = document.querySelector('#name');
            function mark(value) { document.querySelector('#log').append(value + ' '); }
            mark(localStorage.seen || document.cookie ? 'returning' : 'fresh');
            localStorage.seen = 'yes'; document.cookie = 'isolated=yes';
            mark(innerWidth + 'x' + innerHeight + '@' + devicePixelRatio);
            input.onkeydown = e => { if (e.key === 'Enter') mark('enter:' + input.value); };
            document.querySelector('#save').onclick = () => mark('save:' + input.value);
            document.querySelector('#popup').onclick = () => mark(window.open('/popup') ? 'opened' : 'blocked');
            pad.oncontextmenu = e => e.preventDefault();
            pad.onmousedown = e => { mark('button' + e.button + (e.shiftKey ? 'shift' : 'plain')); e.preventDefault(); };
            pad.ondblclick = () => mark('double');
            pad.onmousemove = e => {
                if (e.buttons === 1) mark('drag' + e.clientX);
                else if (e.altKey) mark('altmove');
            };
            pad.onwheel = e => { mark('wheel:' + e.deltaX + ',' + e.deltaY); pad.dataset.wheel = 'yes'; };
            navigator.permissions.query({name:'geolocation'}).then(p => mark('geo:' + p.state));
            navigator.serviceWorker.register('/worker.js').catch(() => {});
            fetch('${outside}/fetch', {mode:'no-cors'}).catch(() => {});
            </script>`);
    });
    const open = async () => {
        const browser = await openBrowser(`${origin}/`);
        t.after(() => browser.close());
        return browser;
    };
    return { origin, outside, open, hits, outsideHits };
}

function checkPNG(result, width, height) {
    assert.ok(Buffer.isBuffer(result.png));
    assert.equal(result.png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.deepEqual([result.png.readUInt32BE(16), result.png.readUInt32BE(20)], [width, height]);
    assert.deepEqual([result.width, result.height, result.fullWidth, result.fullHeight], [width, height, 1600, 900]);
}

test('rejects unsafe targets and pre-aborted opens before loading a browser', async () => {
    for (const url of ['file:///tmp/test', 'blob:http://localhost/id', 'javascript:void(0)', 'http://u:secret@127.0.0.1/', 'not a URL'])
        await assert.rejects(openBrowser(url), /credential-free HTTP/);
    await assert.rejects(openBrowser('http://127.0.0.1/', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('headless observation, semantic edits, keyboard and full-viewport mouse actions with crop', { skip }, async t => {
    const { open, origin } = await fixture(t);
    const browser = await open();
    const first = await browser.run([]);
    checkPNG(first, 1600, 900);
    assert.equal(first.url, `${origin}/`);
    assert.match(first.tree, /1600x900@1/);
    const edit = await browser.run([
        { type: 'wait_for', selector: '#name' }, { type: 'fill', selector: '#name', text: 'old' },
        { type: 'press', selector: '#name', key: 'Control+a' }, { type: 'type', text: '猫' },
        { type: 'keypress', keys: ['SPACE'] }, { type: 'type', text: 'AB' },
        { type: 'keypress', keys: ['LEFT'] }, { type: 'type', text: '-' },
        { type: 'keypress', keys: ['ENTER'] }, { type: 'keypress', keys: ['CTRL', 'A'] },
        { type: 'type', text: 'new' }, { type: 'locator_click', selector: 'text=Save' },
    ]);
    assert.match(edit.tree, /enter:猫 A-B/);
    assert.match(edit.tree, /save:new/);
    const p = { x: 220, y: 240 };
    const crop = { x: 1513, y: 843, width: 87, height: 57 };
    const result = await browser.run([
        { type: 'move', ...p, keys: ['ALT'] }, { type: 'click', ...p, button: 'left', keys: ['SHIFT'] },
        ...['right', 'middle', 'back', 'forward'].map(button => ({ type: 'click', ...p, button })),
        { type: 'double_click', ...p }, { type: 'drag', path: [p, { x: 320, y: 240 }, { x: 420, y: 240 }] },
        { type: 'scroll', ...p, scroll_x: 10, scroll_y: 42 }, { type: 'wait_for', selector: '#pad[data-wheel]' },
        { type: 'wait', ms: 5 }, { type: 'screenshot' },
    ], { crop });
    checkPNG(result, 87, 57);
    assert.match(result.tree, /altmove button0shift button2plain button1plain button3plain button4plain/);
    assert.match(result.tree, /double.*drag320 drag420.*wheel:10,42/);
    checkPNG(await browser.run([], { crop: { x: 1599, y: 899, width: 1, height: 1 } }), 1, 1);
});

test('preflights every point, crop, shortcut and navigation before mutation; sanitizes failures', { skip }, async t => {
    const { open, outside, origin } = await fixture(t);
    const browser = await open();
    const mutate = { type: 'fill', selector: '#name', text: 'must-not-appear' };
    for (const bad of [
        { type: 'click', x: 1600, y: 200 }, { type: 'move', x: 0.1, y: 1 },
        { type: 'scroll', x: -1, y: 0, scroll_x: 0, scroll_y: 0 },
        { type: 'drag', path: [{ x: 1, y: 1 }, { x: 10, y: 900 }] },
        { type: 'keypress', keys: ['CTRL', 'v'] }, { type: 'press', selector: '#name', key: 'CMD+q' },
        { type: 'click', x: 1, y: 2, keys: ['ALT', 'F4'] }, { type: 'goto', url: `${outside}/secret-token` },
        { type: 'goto', url: `blob:${origin}/secret-token` }, { type: 'goto', url: 'javascript:void(0)' },
    ]) await assert.rejects(browser.run([mutate, bad]), /viewport|shortcut|origin/);
    for (const crop of [null, {}, { x: -1 }, { width: 0 }, { height: 1.5 }, { x: 1599, width: 2 }, { y: 900 }]) {
        const box = crop && Object.keys(crop).length ? { x: 0, y: 0, width: 1, height: 1, ...crop } : crop;
        await assert.rejects(browser.run([mutate], { crop: box }), /crop/);
    }
    await assert.rejects(browser.run([{ type: 'fill', selector: '#pad', text: 'secret-token' }, mutate]), /^Error: Browser action 1 failed\.$/);
    assert.doesNotMatch((await browser.run([])).tree, /must-not-appear/);
    const { tree } = await browser.run([{ type: 'goto', url: `${origin}/huge` }]);
    assert.ok(tree.length > 0 && tree.length <= 16_000);
});

test('only the approved origin, including redirect hops; permissions, workers, downloads and popups denied', { skip }, async t => {
    const { origin, open, hits, outsideHits } = await fixture(t);
    const browser = await open();
    const { tree } = await browser.run([
        { type: 'locator_click', selector: '#popup' }, { type: 'locator_click', selector: 'text=Download' },
    ]);
    assert.match(tree, /geo:denied/);
    assert.match(tree, /blocked/);
    assert.ok(hits.includes('/hop'));
    assert.ok(!hits.some(path => ['/worker.js', '/popup', '/download'].includes(path)));
    const next = await browser.run([{ type: 'goto', url: `${origin}/redirect` }]);
    assert.equal(next.url, `${origin}/next`);
    assert.match(next.tree, /returning/);
    await assert.rejects(browser.run([{ type: 'goto', url: `${origin}/hop` }]), error => !error.message.includes('secret-token'));
    await browser.close();
    assert.deepEqual(outsideHits, []);
});

test('abort interrupts work, close is idempotent and another launch has no prior session data', { skip }, async t => {
    const { open } = await fixture(t);
    const browser = await open();
    const controller = new AbortController();
    const pending = browser.run([{ type: 'wait_for', selector: '#never' }], { signal: controller.signal });
    await assert.rejects(browser.run([]), /busy/);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await Promise.all([browser.close(), browser.close()]);
    await assert.rejects(browser.run([]), /closed/);
    const fresh = await open();
    assert.match((await fresh.run([])).tree, /fresh/);
});

test('aborting the initial navigation cleans up an incompletely opened session', { skip }, async t => {
    const controller = new AbortController();
    const origin = await server(t, () => controller.abort());
    await assert.rejects(openBrowser(`${origin}/`, { signal: controller.signal }), { name: 'AbortError' });
});
