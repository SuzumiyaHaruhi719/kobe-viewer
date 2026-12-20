// Byte offsets are half-open as in kv_terrain::Tile. Only the 192 B header
// can be requested before the file length is known.
const HEADER = 192;
const MAX_DIRECTORY = 40 * (1 << 20);

function check(ok, code) {
    if (!ok) throw new Error(code);
}

// For a split map, Content-Range describes this part, but the KVT1 header describes all parts.
export async function fetchRange(url, start, end, partBytes, signal, logicalBytes) {
    const header = start === 0 && end === HEADER;
    const size = end - start;
    check(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 &&
        size > 0 && size <= MAX_DIRECTORY &&
        ((header && partBytes === undefined) || (Number.isSafeInteger(partBytes) && end <= partBytes)) &&
        (logicalBytes === undefined || (Number.isSafeInteger(logicalBytes) && logicalBytes >= partBytes)),
        "KVT_REQUEST");

    const controller = new AbortController();
    try {
        const range = `${start}-${end - 1}`;
        const response = await fetch(url, {
            // Keep each 206 independent of the browser's partial HTTP cache.
            cache: "no-store",
            headers: { Range: `bytes=${range}` },
            signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        });
        check(response.status === 206 && response.body && !response.headers.has("Content-Encoding"),
            "KVT_RESPONSE");
        const value = response.headers.get("Content-Range");
        const total = Number(value?.split("/")[1]);
        check(Number.isSafeInteger(total) && total >= end && (partBytes === undefined || partBytes === total) &&
            value === `bytes ${range}/${total}`, "KVT_RANGE");
        const length = response.headers.get("Content-Length");
        check(length === null || length === String(size), "KVT_LENGTH");

        const bytes = new Uint8Array(size);
        const reader = response.body.getReader();
        let pos = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            check(value.byteLength <= size - pos, "KVT_OVERRUN");
            bytes.set(value, pos);
            pos += value.byteLength;
        }
        check(pos === size, "KVT_SHORT");
        if (header) {
            check(new DataView(bytes.buffer).getBigUint64(8, true) === BigInt(logicalBytes ?? total), "KVT_TOTAL");
        }
        return bytes;
    } catch (error) {
        controller.abort();
        throw error;
    }
}

// Only pass bytes validated by Tile::png or Tile::check, including CRC and IHDR.
// The caller owns the returned bitmap and closes it after upload.
export async function decodePng(bytes) {
    check(bytes instanceof Uint8Array && bytes.length >= 33 && bytes.length <= 1 << 20, "KVT_PNG");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    check(view.getUint32(16) === 258 && view.getUint32(20) === 258, "KVT_PNG");
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }), {
        colorSpaceConversion: "none",
        premultiplyAlpha: "none",
    });
    if (image.width !== 258 || image.height !== 258) {
        image.close();
        throw new Error("KVT_PNG");
    }
    return image;
}
