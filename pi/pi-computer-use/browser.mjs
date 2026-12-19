import { addAbortListener } from 'node:events';
import { isAbsolute } from 'node:path';

const viewport = { width: 1600, height: 900 };
const treeLimit = 16_000;
class BrowserError extends Error {}

function scopedURL(value, origin) {
    const url = typeof value === 'string' && URL.parse(value, origin);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        (origin && url.origin !== origin) || !/^(?:[\w.-]+|\[[\da-f:]+\])$/.test(url.hostname)) return null;
    return url;
}

async function launch(target, signal) {
    const { chromium } = await import('playwright-core').catch(() => {
        throw new BrowserError('Browser mode requires playwright-core.');
    });
    const executablePath = process.env.PI_COMPUTER_USE_BROWSER_PATH ?? process.env.SIWC_COMPUTER_BROWSER_PATH;
    if (executablePath && !isAbsolute(executablePath)) throw new BrowserError('Browser path must be absolute.');
    const candidates = executablePath ? [{ executablePath }] : [{ channel: 'chrome' }, { channel: 'msedge' }, {}, { channel: 'chromium' }];
    const port = target.port || (target.protocol === 'https:' ? '443' : '80');
    // Keep gateway secrets out of the child. launch(), unlike a persistent context,
    // supplies a new temporary user-data directory and deletes it on close.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(path|systemroot|windir|systemdrive|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|lang|lc_all)$/i.test(name)));
    for (const candidate of candidates) {
        signal?.throwIfAborted();
        try {
            return await chromium.launch({ ...candidate, env, headless: true, chromiumSandbox: true, timeout: 15_000,
                ignoreDefaultArgs: ['--disable-popup-blocking'],
                args: [
                    // Fail closed for traffic outside page routing (e.g. speculative
                    // connections). Remove Chromium's implicit loopback exception.
                    '--proxy-server=http://denied.invalid',
                    `--proxy-bypass-list=<-loopback>;${target.protocol}//${target.hostname}:${port}`,
                    `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${target.hostname}`,
                    '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
                    '--auth-schemes=basic,digest',
                ],
            });
        } catch { /* Never retry unsandboxed or expose the launch command. */ }
    }
    signal?.throwIfAborted();
    throw new BrowserError('Cannot start sandboxed Chrome, Edge or Chromium. Check PI_COMPUTER_USE_BROWSER_PATH.');
}

// Add a separate policy (never replace a site's CSP). In particular this prevents
// window.open and downloads even in response to a trusted click.
const policy = { name: 'Content-Security-Policy', value: "sandbox allow-forms allow-scripts allow-same-origin; base-uri 'self'; form-action 'self'; frame-src 'self'; object-src 'none'; connect-src 'self'" };

async function confine(page, origin, stop) {
    const context = page.context();
    context.on('page', other => { if (other !== page) other.close().catch(stop); });
    page.on('filechooser', () => {}); // Intercept, never open a native picker or supply files.
    // Some Chromium builds expose a WindowProxy or start a network request
    // before applying sandbox/download restrictions. Stop these UI paths early;
    // the network rules, popup close handler and context policy still apply.
    await context.addInitScript(() => {
        Object.defineProperty(window, 'open', { value: () => null });
        window.addEventListener('click', event => {
            if (event.composedPath().some(el => el instanceof HTMLAnchorElement && el.hasAttribute('download')))
                event.preventDefault();
        }, true);
    });
    await context.routeWebSocket('**/*', socket => socket.close().catch(() => {}));
    await context.route('**/*', route => {
        const request = route.request();
        let allowed = false;
        try { allowed = request.frame().page() === page && !!scopedURL(request.url(), origin); }
        catch { /* A new popup can request its first document before it has a frame. */ }
        return (allowed ? route.continue() : route.abort('blockedbyclient')).catch(stop);
    });

    // Playwright route handlers only see the first hop of a redirect chain.
    // Check each Location before Chromium follows it, without replaying requests.
    const cdp = await context.newCDPSession(page);
    cdp.on('Fetch.requestPaused', ({ requestId, request, resourceType, responseStatusCode: code, responseHeaders = [] }) => {
        const location = code >= 300 && code < 400 && responseHeaders.find(h => h.name.toLowerCase() === 'location');
        const redirect = location && URL.parse(location.value, request.url);
        if (location && !scopedURL(redirect?.href, origin)) {
            cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(stop);
        } else if (resourceType === 'Document' && code) {
            cdp.send('Fetch.continueResponse', { requestId, responseCode: code, responseHeaders: [...responseHeaders, policy] }).catch(stop);
        } else {
            cdp.send('Fetch.continueRequest', { requestId }).catch(stop);
        }
    });
    await cdp.send('Fetch.enable', { patterns: [{ requestStage: 'Response' }] });
    return cdp;
}

function checkPoint(p, size) {
    if (!Number.isInteger(p?.x) || !Number.isInteger(p.y) || p.x < 0 || p.y < 0 || p.x >= size.width || p.y >= size.height)
        throw new BrowserError('Point outside the browser viewport.');
}

function checkCrop(crop, size) {
    if (crop === undefined) return { x: 0, y: 0, ...size };
    const { x, y, width, height } = crop ?? {};
    if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
        x + width > size.width || y + height > size.height) throw new BrowserError('Invalid browser crop.');
    return { x, y, width, height };
}

const modifiers = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const keyNames = new Map([
    ...[...Object.keys(modifiers), 'Backspace', 'Delete', 'Insert', 'Tab', 'Enter', 'Escape', 'Space', 'Home', 'End',
        'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].map(k => [k.toLowerCase(), k]),
    ['ctrl', 'Control'], ['cmd', 'Meta'], ['command', 'Meta'], ['option', 'Alt'], ['return', 'Enter'],
    ['esc', 'Escape'], ['del', 'Delete'], ['spacebar', 'Space'], ['pgup', 'PageUp'], ['pgdn', 'PageDown'],
    ['left', 'ArrowLeft'], ['right', 'ArrowRight'], ['up', 'ArrowUp'], ['down', 'ArrowDown'],
]);

function chord(keys) {
    const names = keys.map(key => {
        if (/^[ -~]$/.test(key) || /^F(?:[1-9]|10)$/i.test(key)) return key.length === 1 ? key : key.toUpperCase();
        const name = keyNames.get(key.toLowerCase().replace(/[ _-]/g, ''));
        if (!name) throw new BrowserError('Unsupported browser key.');
        return name;
    });
    const mods = names.filter(k => k in modifiers);
    const rest = names.filter(k => !(k in modifiers));
    // Only editing/navigation shortcuts. In particular never copy, cut or paste
    // via the host clipboard, switch windows or invoke browser/file commands.
    const alt = mods.includes('Alt'), command = mods.includes('Control') || mods.includes('Meta');
    if (new Set(names).size !== names.length || (alt && command) ||
        rest.some(k => (mods.includes('Shift') && ['Insert', 'Delete'].includes(k)) ||
            (alt && !/^Arrow/.test(k)) || (command && !/^(?:[azy]|Arrow\w+|Home|End|Backspace|Delete|Enter)$/i.test(k))))
        throw new BrowserError('Blocked browser shortcut.');
    return [...mods, ...rest];
}

async function withKeys(page, keys, perform) {
    const held = [];
    try {
        for (const key of keys) { await page.keyboard.down(key); held.push(key); }
        await perform();
    } finally {
        for (const key of held.reverse()) await page.keyboard.up(key);
    }
}

// Playwright Mouse only exposes three buttons; Chromium also exposes buttons 4/5.
async function sideClick(page, cdp, { x, y, button }, keys) {
    await page.mouse.move(x, y);
    const event = { x, y, button, clickCount: 1, modifiers: keys.reduce((mask, k) => mask | modifiers[k], 0) };
    await cdp.send('Input.dispatchMouseEvent', { ...event, type: 'mousePressed', buttons: button === 'back' ? 8 : 16 });
    await cdp.send('Input.dispatchMouseEvent', { ...event, type: 'mouseReleased', buttons: 0 });
}

// Plan the whole approved batch before touching the page, including every drag point.
function plan(page, cdp, action, size, origin) {
    const { type, x, y, button = 'left', selector, text, path, scroll_x, scroll_y } = action;
    switch (type) {
        case 'goto': {
            const url = scopedURL(action.url, origin);
            if (!url) throw new BrowserError('Navigation outside approved HTTP(S) origin.');
            return () => page.goto(url.href, { waitUntil: 'domcontentloaded' });
        }
        case 'locator_click': return () => page.locator(selector).click();
        case 'fill': return () => page.locator(selector).fill(text);
        case 'press': {
            const key = chord(action.key.split(/\+(?!$)/)).join('+');
            return () => page.locator(selector).press(key);
        }
        case 'wait_for': return () => page.locator(selector).waitFor({ state: 'visible' });
        case 'type': return () => page.keyboard.insertText(text);
        case 'wait': return () => page.waitForTimeout(action.ms ?? 1000);
        case 'screenshot': return () => {};
    }
    const keys = chord(action.keys ?? []);
    const { mouse } = page;
    if (type === 'drag') {
        if (!path?.length) throw new BrowserError('Empty browser drag path.');
        for (const p of path) checkPoint(p, size);
    } else if (type !== 'keypress') checkPoint(action, size);
    if (type === 'click' && !['left', 'middle', 'right', 'back', 'forward'].includes(button))
        throw new BrowserError('Unsupported browser button.');
    if (type === 'scroll' && ![scroll_x, scroll_y].every(Number.isFinite)) throw new BrowserError('Invalid browser scroll.');
    if (!['click', 'double_click', 'move', 'drag', 'keypress', 'scroll'].includes(type)) throw new BrowserError('Unsupported browser action.');
    return () => withKeys(page, keys, async () => {
        switch (type) {
            case 'keypress': return; // withKeys performs the chord
            case 'move': return mouse.move(x, y);
            case 'click': return button === 'back' || button === 'forward' ? sideClick(page, cdp, action, keys) : mouse.click(x, y, { button });
            case 'double_click': return mouse.dblclick(x, y);
            case 'scroll': await mouse.move(x, y); return mouse.wheel(scroll_x, scroll_y);
            case 'drag':
                await mouse.move(path[0].x, path[0].y);
                await mouse.down();
                try { for (const p of path.slice(1)) await mouse.move(p.x, p.y); }
                finally { await mouse.up(); }
        }
    });
}

export async function openBrowser(url, { signal } = {}) {
    signal?.throwIfAborted();
    const target = scopedURL(url);
    if (!target) throw new BrowserError('Expected a credential-free HTTP(S) browser URL.');
    const browser = await launch(target, signal);
    const { origin } = target;
    let page, cdp, closing, busy = false, escaped = false;
    const close = () => closing ??= browser.close();
    const stop = () => { close().catch(() => {}); };

    // An interrupted batch is not replayable. Kill the isolated browser to stop
    // pending navigation, locator waits and input, then wait for profile cleanup.
    async function operation(signal, task) {
        signal?.throwIfAborted();
        if (closing || !browser.isConnected()) throw new BrowserError('Browser is closed.');
        if (busy) throw new BrowserError('Browser is busy.');
        busy = true;
        const listener = signal && addAbortListener(signal, stop);
        let stage = 'Browser setup';
        try {
            const result = await task(label => { stage = label; });
            if (closing) throw new BrowserError('Browser is closed.');
            return result;
        } catch (error) {
            if (closing) await closing.catch(() => {});
            signal?.throwIfAborted();
            if (escaped) throw new BrowserError('Browser left the approved origin.');
            if (error instanceof BrowserError) throw error;
            // Playwright errors can include headers, URLs, selectors and typed text.
            throw new BrowserError(`${stage} ${error.name === 'TimeoutError' ? 'timed out' : 'failed'}.`);
        } finally {
            listener?.[Symbol.dispose]();
            busy = false;
        }
    }

    try {
        await operation(signal, async () => {
            const context = await browser.newContext({ viewport, screen: viewport, deviceScaleFactor: 1,
                acceptDownloads: false, permissions: [], serviceWorkers: 'block' });
            context.setDefaultTimeout(8000);
            context.setDefaultNavigationTimeout(15_000);
            page = await context.newPage();
            page.once('crash', stop);
            page.once('close', stop);
            page.on('framenavigated', frame => {
                if (frame === page.mainFrame() && !scopedURL(frame.url(), origin)) { escaped = true; stop(); }
            });
            cdp = await confine(page, origin, stop);
            await page.goto(target.href, { waitUntil: 'domcontentloaded' });
            // The browser's initial about:blank isn't part of the approved site.
            await cdp.send('Page.resetNavigationHistory');
        });
    } catch (error) {
        await close().catch(() => {});
        throw error;
    }

    async function run(actions, { crop, signal } = {}) {
        return operation(signal, async stage => {
            stage('Browser validation');
            const size = page.viewportSize();
            const clip = checkCrop(crop, size);
            const steps = structuredClone(actions).map(action => plan(page, cdp, action, size, origin));
            for (const [index, step] of steps.entries()) {
                if (closing) throw new BrowserError('Browser is closed.');
                stage(`Browser action ${index + 1}`);
                await step();
            }
            stage('Browser observation');
            const png = await page.screenshot({ type: 'png', scale: 'css', clip });
            const { width, height } = clip;
            if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw new BrowserError('Unexpected browser screenshot size.');
            const tree = (await page.ariaSnapshot({ depth: 12 })).slice(0, treeLimit).toWellFormed();
            return { png, width, height, fullWidth: size.width, fullHeight: size.height, url: page.url(), tree };
        });
    }
    return { run, close };
}
