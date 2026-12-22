// Every download of the player: it tries again with growing pauses, reports progress, and keeps a copy in
// the browser, so that one dropped connection never leaves the ground empty or the aircraft generic.
const PAUSES = [500, 1200, 3000, 7000, 15000];
const FIRST_BYTE_MS = 30000;
const STALL_MS = 20000;
const RANGE_MS = 90000;
const PREFIX = 'kobe-viewer-';

// Asking again cannot help (not found, too big).
class Final extends Error {}

function pause(ms, signal) {
    return new Promise((done, fail) => {
        const end = (settle) => () => {
            clearTimeout(timer);
            globalThis.removeEventListener?.('online', resume);
            signal?.removeEventListener('abort', stop);
            settle();
        };
        const resume = end(done);
        const stop = end(() => fail(signal.reason));
        const timer = setTimeout(resume, ms);
        // The network is back: no reason to sit out the rest of the pause.
        globalThis.addEventListener?.('online', resume);
        signal?.addEventListener('abort', stop);
    });
}

export async function again(work, signal, retrying, pauses = PAUSES) {
    for (let n = 0; ; n++) {
        signal?.throwIfAborted();
        try {
            return await work(n);
        } catch (error) {
            if (signal?.aborted || error instanceof Final || n >= pauses.length) throw error;
            retrying?.(n + 1);
            await pause(pauses[n] * (0.8 + 0.4 * Math.random()), signal);
        }
    }
}

// ---- the copy in the browser. A bucket is named after the content hash of one published file, so a
// new release never reads an old copy. Private windows may refuse storage; downloads still work then.
const open = (bucket) => globalThis.caches.open(PREFIX + bucket);

async function recall(bucket, key) {
    try {
        const hit = await (await open(bucket)).match(key);
        return hit && new Uint8Array(await hit.arrayBuffer());
    } catch {
        return undefined;
    }
}

async function keep(bucket, key, bytes) {
    try {
        await (await open(bucket)).put(key, new Response(bytes));
    } catch {}
}

export async function forget(bucket, key) {
    try {
        await (await open(bucket)).delete(key);
    } catch {}
}

export async function prune(buckets) {
    try {
        const live = new Set(buckets.map((b) => PREFIX + b));
        for (const name of await caches.keys()) {
            if (name.startsWith(PREFIX) && !live.has(name)) await caches.delete(name);
        }
    } catch {}
}

// ---- whole files. progress(done, total, retry): total is 0 while unknown, retry counts from 1.
export async function download(spec, progress) {
    const { url, bucket, signal } = spec;
    const hit = bucket && await recall(bucket, url);
    if (hit) {
        progress?.(hit.length, hit.length, 0);
        return hit;
    }
    const bytes = await again((n) => once(spec, n, progress), signal, (n) => progress?.(0, 0, n));
    if (bucket) keep(bucket, url, bytes);
    return bytes;
}

// Optional, same host as the terrain. Never let a damaged compressed file expand without a bound.
export async function buildings(terrain, level, signal) {
    if (!/^[a-z0-9_]+$/.test(level)) throw new Error('bad level');
    const url = new URL('../buildings/' + level + '.kvb.gz', terrain).href;
    const data = await download({ url, signal, foreign: true, low: true, limit: 8000000 });
    const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 32 << 20 || signal.aborted) {
            await reader.cancel();
            throw new Error('building download stopped');
        }
        chunks.push(value);
    }
    return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function once({ url, limit = Infinity, foreign, low, fresh, signal, peek }, n, progress) {
    const stop = new AbortController();
    let timer;
    const expect = (ms) => {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(new Error('STALLED')), ms);
    };
    try {
        expect(FIRST_BYTE_MS);
        // index.html may have started this very request while the player itself was still loading.
        const early = n === 0 ? globalThis.__kvEarly?.[url] : undefined;
        if (early) delete globalThis.__kvEarly[url];
        const response = await (early ?? fetch(url, {
            signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal,
            cache: fresh ? 'no-cache' : 'default',
            priority: low ? 'low' : 'auto',
            ...(foreign ? { mode: 'cors', credentials: 'omit', redirect: 'error' } : {}),
        }));
        if (!response.ok) {
            const code = 'HTTP ' + response.status;
            throw response.status >= 500 || [408, 425, 429].includes(response.status) ? new Error(code) : new Final(code);
        }
        const declared = Number(response.headers.get('Content-Length')) || 0;
        if (declared > limit) throw new Final('TOO_BIG');
        const parts = [];
        let size = 0;
        const reader = response.body.getReader();
        for (;;) {
            expect(STALL_MS);
            const { done, value } = await (early ? Promise.race([reader.read(), aborted(stop.signal)]) : reader.read());
            if (done) break;
            size += value.byteLength;
            if (size > limit) throw new Final('TOO_BIG');
            parts.push(value);
            if (peek?.(value, size - value.byteLength)) peek = undefined;
            // A compressed answer declares its packed length. Then the total is simply unknown.
            progress?.(size, size <= declared ? declared : 0, 0);
        }
        const bytes = new Uint8Array(size);
        let at = 0;
        for (const part of parts) {
            bytes.set(part, at);
            at += part.byteLength;
        }
        return bytes;
    } catch (error) {
        stop.abort(error);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

const aborted = (signal) => new Promise((_, fail) => signal.addEventListener('abort', () => fail(signal.reason)));

// ---- parts of files, through terrain.mjs fetchRange, which checks status, range and length.
const partKey = ({ url, start, end }) => url + (url.includes('?') ? '&' : '?') + 'part=' + start + '-' + end;

export async function range(terrain, spec, progress) {
    const { url, start, end, total, logical, bucket, signal } = spec;
    const key = partKey(spec);
    const hit = bucket && await recall(bucket, key);
    if (hit?.length === end - start) return hit;
    const bytes = await again(() => {
        const limit = AbortSignal.timeout(RANGE_MS);
        const both = signal ? AbortSignal.any([limit, signal]) : limit;
        const args = [url, start, end, total, both];
        if (logical !== undefined) args.push(logical);
        return terrain.fetchRange(...args);
    }, signal, (n) => progress?.(0, 0, n));
    if (bucket) keep(bucket, key, bytes);
    return bytes;
}

// Both or neither: a model is of use only with its vertices and its triangles.
export const pair = (terrain, first, second, progress) =>
    Promise.all([range(terrain, first, progress), range(terrain, second, progress)]);

export const forgetPart = (spec) => forget(spec.bucket, partKey(spec));

// A module that failed once stays failed under the same address, so each try gets its own.
export const load = (url, bring = (u) => import(u)) =>
    again((n) => bring(n ? url + (url.includes('?') ? '&' : '?') + 'again=' + n : url));

// NASA Blue Marble Next Generation, May 2004. NASA/GSFC, Reto Stöckli.
// https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/
export async function blueMarble() {
    // The 2048 x 1024 picture of NASA WorldWind (BMNG_world.topo.bathy.200405.3), public domain, next to the models.
    const url = new URL("assets/earth.jpg", document.baseURI).href;
    const r = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(30000) });
    if (!r.ok || Number(r.headers.get("Content-Length")) > 3000000) throw Error("Blue Marble unavailable");
    let size = 0;
    const parts = [];
    for await (const part of r.body) {
        size += part.length;
        if (size > 3000000) throw Error("Blue Marble too large");
        parts.push(part);
    }
    return createImageBitmap(new Blob(parts, { type: "image/jpeg" }));
}
