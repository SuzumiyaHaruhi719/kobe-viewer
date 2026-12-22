// One module Worker per file. The owning page terminates it on close.
const MAX_ARCHIVE = 512 << 20;
const MAX_KVM_SLICE = 512 << 20;
const MAX_TEXT = 1 << 30;
const MAX_REMOTE = 64 << 20;
const MAX_REMOTE_TEXT = 512 << 20;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function check(ok, code = "INVALID_ZIP") {
    if (!ok) throw new Error(code);
}

// Slicing by eight keeps multi-megabyte cache directories off the byte-at-a-time path.
const table = new Uint32Array(8 * 256);
for (let i = 0; i < 256; i++) {
    let x = i;
    for (let row = 0; row < 8; row++) {
        for (let bit = 0; bit < 8; bit++) x = (x >>> 1) ^ ((x & 1) ? 0xedb88320 : 0);
        table[row * 256 + i] = x;
    }
}

function crc32(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let c = -1, i = 0;
    for (; i + 8 <= bytes.length; i += 8) {
        const a = c ^ v.getUint32(i, true), b = v.getUint32(i + 4, true);
        c = table[1792 + (a & 255)] ^ table[1536 + ((a >>> 8) & 255)] ^
            table[1280 + ((a >>> 16) & 255)] ^ table[1024 + (a >>> 24)] ^
            table[768 + (b & 255)] ^ table[512 + ((b >>> 8) & 255)] ^
            table[256 + ((b >>> 16) & 255)] ^ table[b >>> 24];
    }
    for (; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return ~c >>> 0;
}

// Read the central directory so entries with a trailing data descriptor work.
// No filename from the archive is used as a path.
async function unzip(buffer, maxText) {
    const view = new DataView(buffer);
    const u16 = at => view.getUint16(at, true);
    const u32 = at => view.getUint32(at, true);
    let end = buffer.byteLength - 22;
    const limit = Math.max(0, end - 65535);
    while (end >= limit && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== buffer.byteLength)) end--;
    check(end >= limit && !u32(end + 4));
    const count = u16(end + 10);
    check(count <= 4096 && count === u16(end + 8));
    let at = u32(end + 16);
    check(at + u32(end + 12) === end);
    let file;
    for (let i = 0; i < count; i++) {
        check(at + 46 <= end && u32(at) === 0x02014b50);
        const len = u16(at + 28);
        const next = at + 46 + len + u16(at + 30) + u16(at + 32);
        check(next <= end);
        const name = new Uint8Array(buffer, at + 46, len);
        if (/\.acmi$/i.test(String.fromCharCode(...name.subarray(-5)))) {
            check(!file && !u16(at + 34));
            file = { name, flags: u16(at + 8), method: u16(at + 10), crc: u32(at + 16),
                size: u32(at + 24), packed: u32(at + 20), offset: u32(at + 42) };
        }
        at = next;
    }
    check(at === end && file);
    const { name, flags, method, crc, size, packed, offset } = file;
    check(!(flags & ~0x80e) && (method === 0 || method === 8));
    check(size > 0 && size <= maxText, "OUTPUT_LIMIT");
    const central = u32(end + 16);
    check(offset + 30 <= central && u32(offset) === 0x04034b50);
    check(u16(offset + 6) === flags && u16(offset + 8) === method && u16(offset + 26) === name.length);
    if (!(flags & 8)) {
        check(u32(offset + 14) === crc && u32(offset + 18) === packed && u32(offset + 22) === size);
    }
    const start = offset + 30 + name.length + u16(offset + 28);
    check(start + packed <= central);
    const local = new Uint8Array(buffer, offset + 30, name.length);
    check(name.every((b,i) => b === local[i]));
    const compressed = new Uint8Array(buffer, start, packed);
    let text = compressed;
    if (method === 8) {
        text = new Uint8Array(size);
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        const reader = stream.getReader();
        let written = 0;
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value.length > size - written) {
                await reader.cancel();
                throw new Error("OUTPUT_LIMIT");
            }
            text.set(value, written);
            written += value.length;
        }
        check(written === size);
    }
    check(text.length === size && crc32(text) === crc);
    return text;
}

function valid(ok) {
    check(ok, "INVALID_CACHE");
}

function readMeta(buffer, seconds) {
    const view = new DataView(buffer);
    let at = 49;
    const tag = () => {
        const value = view.getUint8(at++);
        valid(value <= 1);
        return value;
    };
    const word = () => { at += 4; return view.getUint32(at - 4, true); };
    const string = () => {
        const n = word();
        at += n;
        return utf8.decode(new Uint8Array(buffer, at - n, n));
    };
    const title = string();
    let frame = { kind: "geodetic" };
    if (tag()) {
        frame = { kind: "local", level: string(), z_sign: view.getFloat64(at, true) };
        valid(Math.abs(frame.z_sign) === 1);
        at += 8;
    }
    const source = tag()
        ? { kind: "acmi", data_source: string(), recorder: string() }
        : { kind: "wtcb", format: word(), game_version: string(), session_id: string() };
    const ns = view.getUint32(12, true), no = view.getUint32(16, true), count = view.getUint32(20, true);
    const align = () => { while (at % 8) valid(view.getUint8(at++) === 0); };
    const rows = buffer.byteLength - 56 * no - 16 * count;
    valid(ns > 0 && at + 4 * ns <= rows);
    if (view.getUint8(3) === 0x32) {
        align();
        valid(at + 4 * (ns + 1) <= rows);
        const end = view.getUint32(at + 4 * ns, true);
        valid(word() === 0 && word() === 0);
        at += 4 * (ns - 1) + end;
    } else {
        valid(word() === 0);
        for (let i = 1; i < ns; i++) {
            const n = word();
            at += n;
            valid(at <= rows);
        }
    }
    align();
    valid(at === rows);
    return {
        title, frame, source, t_start: view.getFloat64(24, true), t_end: view.getFloat64(32, true),
        reference_time_unix: view.getUint8(40) & 1 ? Number(view.getBigInt64(41, true)) : null,
        chunk_seconds: seconds, chunk_count: count,
    };
}

// Validate the transport envelope. Only the consumer's Rust from_index and
// load_chunk may make the object table and columns available for rendering.
function cache(buf, publicMode) {
    const view = new DataView(buf);
    valid(buf.byteLength >= 64 && (view.getUint32(0, true) === 0x314d564b || view.getUint32(0, true) === 0x324d564b));
    const len = view.getUint32(4, true);
    check(len <= MAX_KVM_SLICE, "INPUT_LIMIT");
    valid(len >= 64 && len % 8 === 0 && len <= buf.byteLength);
    valid(view.getUint32(8, true) === crc32(new Uint8Array(buf, 12, len - 12)));
    const flags = view.getUint8(40);
    valid(!(flags & ~3) && ((flags & 1) || view.getBigInt64(41, true) === 0n));
    check(!publicMode || (flags & 2), "PRIVATE_CACHE");
    const start = view.getFloat64(24, true), end = view.getFloat64(32, true);
    const span = end - start;
    let seconds = 30 * Math.max(1, Math.ceil(span / 5400));
    valid(Number.isFinite(span) && span >= 0 && Number.isFinite(Math.fround(seconds)));
    const count = view.getUint32(20, true);
    valid(count > 0 && count * 16 <= len);
    // KVM2 uses the same exact halving sequence as kv_model::Grid.
    for (;;) {
        valid(start + seconds > start && end + seconds > end && Number.isFinite(end + seconds));
        let last = Math.floor(span / seconds);
        if (last && end < start + last * seconds) last--;
        else if (end >= start + (last + 1) * seconds) last++;
        if (count === last + 1) break;
        valid(view.getUint8(3) === 0x32 && span > 0 && last + 1 < count);
        seconds *= 0.5;
    }
    const ranges = [];
    let offset = len;
    for (let at = len - 16 * count; at < len; at += 16) {
        const size = view.getUint32(at + 8, true);
        check(size <= MAX_KVM_SLICE, "INPUT_LIMIT");
        valid(Number(view.getBigUint64(at, true)) === offset);
        valid(size >= 56 && size % 8 === 0 && offset + size <= buf.byteLength);
        ranges.push({ start: offset, end: offset + size, crc: view.getUint32(at + 12, true) });
        offset += size;
    }
    valid(offset === buf.byteLength);
    const objects = buf.slice(0, len);
    const meta = readMeta(objects, seconds);
    const chunk = i => {
        const { start, end, crc } = ranges[i];
        const bytes = buf.slice(start, end);
        valid(new DataView(bytes).getUint32(24, true) === i && crc32(new Uint8Array(bytes)) === crc);
        return bytes;
    };
    return { meta, objects, chunk, stats: () => ({ decodeMs: 0, buildMs: 0, peakBytes: 0 }) };
}

const errors = {
    INVALID_INPUT: "The replay could not be read.",
    INVALID_ZIP: "Invalid or unsupported ACMI archive.",
    INPUT_LIMIT: "The input exceeds the size limit for this source.",
    OUTPUT_LIMIT: "The output exceeds its declared size or the size limit for this source.",
    INVALID_CACHE: "The replay cache is invalid or incomplete.",
    PRIVATE_CACHE: "A private cache cannot be opened in public mode.",
    MODULE: "Could not load kv_ingest.wasm.",
    MEMORY: "Not enough memory for this replay.",
    BUILD: "Could not construct the replay.",
};

async function loadWasm() {
    try {
        const r = await fetch(new URL("./kv_ingest.wasm", import.meta.url));
        check(r.ok, "MODULE");
        const { instance } = await WebAssembly.instantiate(await r.arrayBuffer(), {});
        return instance.exports;
    } catch {
        throw new Error("MODULE");
    }
}

let priority = 0;
let opened = false;
// The end of a ground battle that was opened while it was still downloading. Null when it failed.
let arrived;
const tail = new Promise(resolve => { arrived = resolve; });

async function ingest(type, buf, publicMode, maxText, partial) {
    let input = new Uint8Array(buf);
    const zipped = type === 1 && input[0] === 80 && input[1] === 75;
    if (type === 0 || zipped) check(buf.byteLength <= MAX_ARCHIVE, "INPUT_LIMIT");
    else check(buf.byteLength <= maxText, "OUTPUT_LIMIT");
    const e = await loadWasm();
    const start = performance.now();
    if (zipped) input = await unzip(buf, maxText);
    const ptr = e.kv_alloc(input.length) >>> 0;
    check(ptr, "MEMORY");
    new Uint8Array(e.memory.buffer, ptr, input.length).set(input);
    check(e.kv_decode(partial ? 3 : type, publicMode) === 0, "INVALID_INPUT");
    const decoded = performance.now();
    const output = () => {
        const at = e.kv_ptr() >>> 0, len = e.kv_len() >>> 0;
        check(len <= MAX_KVM_SLICE, "OUTPUT_LIMIT");
        return e.memory.buffer.slice(at, at + len);
    };
    check(e.kv_build(), "BUILD");
    const objects = output();
    const meta = readMeta(objects, e.kv_seconds());
    const buildMs = performance.now() - decoded;
    const chunk = i => {
        check(e.kv_chunk(i), "BUILD");
        return output();
    };
    // Ground battles bring one more block: turret angles and the roster.
    const ground = e.kv_ground() ? output() : null;
    const from = ground ? e.kv_start() : 0;
    // What every hit did takes as long again. It follows once the battle plays.
    const hits = async () => {
        if (!ground) return null;
        if (partial) {
            const more = await tail;
            const at = more ? e.kv_rest(more.byteLength) >>> 0 : 0;
            if (!at) return null;
            new Uint8Array(e.memory.buffer, at, more.byteLength).set(new Uint8Array(more));
            if (!e.kv_join()) return null;
        }
        return e.kv_ground_hits() ? output() : null;
    };
    const stats = () => ({ decodeMs: decoded - start, buildMs, peakBytes: e.memory.buffer.byteLength });
    return { meta, objects, ground, hits, chunk, stats, from };
}

async function open({ kind, buf, opts }) {
    // The start of a ground battle. Its end follows in a "rest" message.
    const partial = kind === "wtcb-part";
    const type = ["wtcb", "acmi", "kvm"].indexOf(partial ? "wtcb" : kind);
    const publicMode = opts?.publicMode !== false;
    check(type >= 0 && buf instanceof ArrayBuffer && buf.byteLength > 0, "INVALID_INPUT");
    const remote = opts?.remote === true;
    if (remote) check(buf.byteLength <= MAX_REMOTE, "INPUT_LIMIT");
    const { meta, objects, ground, hits, chunk, stats, from = 0 } = type === 2 ? cache(buf, publicMode)
        : await ingest(type, buf, publicMode, remote ? MAX_REMOTE_TEXT : MAX_TEXT, partial);
    buf = null;
    const count = meta.chunk_count;
    const first = Math.max(0, Math.min(count - 1, Math.floor((from - meta.t_start) / meta.chunk_seconds)));
    const bytes = chunk(first);
    priority ||= from;
    if (ground) postMessage({ type: "meta", meta, objects, ground }, [objects, ground]);
    else postMessage({ type: "meta", meta, objects }, [objects]);
    postMessage({ type: "chunk", index: first, bytes }, [bytes]);

    const pending = Array.from({ length: count }, (_, i) => i).filter(i => i !== first);
    while (pending.length) {
        // A microtask cannot service prioritize messages.
        await new Promise(resolve => setTimeout(resolve, 0));
        const wanted = Math.floor((priority - meta.t_start) / meta.chunk_seconds);
        let best = 0;
        for (let i = 1; i < pending.length; i++) {
            if (Math.abs(pending[i] - wanted) < Math.abs(pending[best] - wanted)) best = i;
        }
        const [index] = pending.splice(best, 1);
        const bytes = chunk(index);
        postMessage({ type: "chunk", index, bytes }, [bytes]);
    }
    const late = await hits?.();
    if (late) postMessage({ type: "ground", ground: late }, [late]);
    else if (ground) postMessage({ type: "ground", ground: null });
    postMessage({ type: "done", stats: stats() });
}

self.onmessage = ({ data }) => {
    if (data?.type === "prioritize" && Number.isFinite(data.t)) priority = data.t;
    if (data?.type === "rest") arrived(data.buf instanceof ArrayBuffer ? data.buf : null);
    if (data?.type !== "open" || opened) return;
    opened = true;
    open(data).catch(error => {
        // Never echo input strings (including private metadata) into error messages.
        const code = Object.hasOwn(errors, error?.message) ? error.message :
            data.kind === "kvm" ? "INVALID_CACHE" : "INVALID_INPUT";
        postMessage({ type: "error", code, message: errors[code] });
    });
};
