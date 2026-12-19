import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname, join, parse} from 'node:path';
import {fileURLToPath} from 'node:url';

const helper = fileURLToPath(new URL('./window.py', import.meta.url));
const maxReply = 100 * 1024 * 1024; // 32 million RGB pixels plus PNG overhead

function interpreter() {
    if (process.platform !== 'win32') throw new Error('Computer window control requires Windows.');
    // Do not resolve python.exe, a launcher, a venv or DLLs from the workspace/PATH.
    const roots = [parse(process.env.SystemRoot).root, process.env.ProgramFiles,
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Python')];
    const exe = roots.filter(Boolean).map(root => join(root, 'Python314', 'python.exe')).find(existsSync);
    if (!exe) throw new Error('Python 3.14 was not found in a standard Windows installation directory.');
    return exe;
}

// One isolated process per operation. stdin stays open as a cancellation/liveness
// lease. No titles, text, screenshots or action lists in argv, files or logs.
async function invoke(mode, request, signal) {
    signal?.throwIfAborted();
    const exe = interpreter();
    const line = Buffer.from(JSON.stringify(request) + '\n');
    if (line.length > 4 * 1024 * 1024) throw new Error('Window request too large.');
    return new Promise((resolve, reject) => {
        const child = spawn(exe, ['-I', '-B', '-S', helper, mode], {
            cwd: dirname(exe), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
            env: {SystemRoot: process.env.SystemRoot},
        });
        const chunks = [];
        let size = 0, stopped, killTimer;
        function stop(reason) {
            if (stopped) return;
            stopped = reason;
            child.stdin.destroy(); // let the helper release any held inputs first
            killTimer = setTimeout(() => child.kill(), 1500); // e.g. hung PrintWindow
        }
        const abort = () => stop(signal.reason ?? new DOMException('Cancelled', 'AbortError'));
        const timer = setTimeout(() => stop(new Error('Window operation timed out.')), mode === 'run' ? 120000 : 15000);
        signal?.addEventListener('abort', abort, {once: true});
        child.on('error', stop);
        child.stdin.on('error', stop);
        child.stdout.on('error', stop);
        child.stdout.on('data', chunk => {
            size += chunk.length;
            if (size > maxReply) stop(new Error('Window response too large.'));
            if (!stopped) chunks.push(chunk);
        });
        child.once('close', code => {
            clearTimeout(timer);
            clearTimeout(killTimer);
            signal?.removeEventListener('abort', abort);
            if (stopped) return reject(stopped);
            const reply = Buffer.concat(chunks);
            const end = reply.indexOf(10);
            let result;
            try { if (end >= 0) result = JSON.parse(reply.toString('utf8', 0, end)); } catch { /* private output */ }
            if (code !== 0 || !result || result.error) {
                return reject(new Error(result?.error ?? 'Window helper failed. No actions were retried.'));
            }
            if (mode === 'run') result.png = reply.subarray(end + 1);
            resolve(result);
        });
        if (signal?.aborted) abort();
        else child.stdin.write(line);
    });
}

let offered = new Set();
let running = false; // SendInput and the foreground window are shared across instances.

export async function listWindows({signal} = {}) {
    const entries = await invoke('list', {}, signal);
    offered = new Set(entries.map(entry => entry.id));
    return entries;
}

export async function openWindow(entry, {signal} = {}) {
    signal?.throwIfAborted();
    if (!offered.has(entry?.id)) throw new Error('Select a window from the current local list.');
    const {id, pid, title} = entry;
    const target = await invoke('open', {id, pid, title}, signal);
    const lifetime = new AbortController();
    let pending;
    return {
        async run(actions, {crop, signal} = {}) {
            if (lifetime.signal.aborted) throw new Error('Window session is closed.');
            if (running) throw new Error('A window operation is already running.');
            const batch = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
            running = true;
            try {
                pending = invoke('run', {target, actions, crop}, batch);
                return await pending;
            } finally {
                pending = undefined;
                running = false;
            }
        },
        async close() {
            lifetime.abort();
            await pending?.catch(() => {});
        },
    };
}
