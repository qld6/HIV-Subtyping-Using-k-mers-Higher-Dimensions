const decoder = new TextDecoder();
const LIMIT32 = 0xffffffff;
const BLOCK_BYTES = 1024 * 1024;

async function viewAt(file, offset, length) {
    const view = new DataView(await file.slice(offset, offset + length).arrayBuffer());
    if (view.byteLength !== length) throw new Error("Truncated NPZ archive.");
    return view;
}

function uint64(view, offset) {
    const value = Number(view.getBigUint64(offset, true));
    if (!Number.isSafeInteger(value)) throw new Error("NPZ offset exceeds the supported range.");
    return value;
}

export async function readZip(file) {
    if (file.size < 22) throw new Error("Invalid NPZ archive.");
    const tailStart = Math.max(0, file.size - 65557);
    const tail = await viewAt(file, tailStart, file.size - tailStart);
    let end = tail.byteLength - 22;
    while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 ||
        end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength)) end--;
    if (end < 0) throw new Error("Invalid NPZ archive directory.");
    let count = tail.getUint16(end + 10, true);
    let offset = tail.getUint32(end + 16, true);
    if (count === 0xffff || offset === LIMIT32 || tail.getUint32(end + 12, true) === LIMIT32) {
        const locator = await viewAt(file, tailStart + end - 20, 20);
        if (locator.getUint32(0, true) !== 0x07064b50) throw new Error("Missing ZIP64 locator.");
        const directory = await viewAt(file, uint64(locator, 8), 56);
        if (directory.getUint32(0, true) !== 0x06064b50) throw new Error("Invalid ZIP64 directory.");
        count = uint64(directory, 32);
        offset = uint64(directory, 48);
    }

    const entries = new Map();
    for (let i = 0; i < count; i++) {
        const header = await viewAt(file, offset, 46);
        if (header.getUint32(0, true) !== 0x02014b50) throw new Error("Invalid NPZ directory entry.");
        const nameLength = header.getUint16(28, true);
        const extraLength = header.getUint16(30, true);
        const fields = await viewAt(file, offset + 46, nameLength + extraLength);
        const name = decoder.decode(new Uint8Array(fields.buffer, 0, nameLength));
        const key = /^k(\d+)\.npy$/.exec(name);
        if (key) {
            let size = header.getUint32(24, true);
            let compressedSize = header.getUint32(20, true);
            let localOffset = header.getUint32(42, true);
            if ([size, compressedSize, localOffset].includes(LIMIT32)) {
                let field = nameLength;
                while (field + 4 <= fields.byteLength && fields.getUint16(field, true) !== 1) {
                    field += 4 + fields.getUint16(field + 2, true);
                }
                if (field + 4 > fields.byteLength) throw new Error("Missing ZIP64 size metadata.");
                field += 4;
                if (size === LIMIT32) { size = uint64(fields, field); field += 8; }
                if (compressedSize === LIMIT32) { compressedSize = uint64(fields, field); field += 8; }
                if (localOffset === LIMIT32) localOffset = uint64(fields, field);
            }

            const local = await viewAt(file, localOffset, 30);
            if (local.getUint32(0, true) !== 0x04034b50) throw new Error("Invalid NPZ file header.");
            const start = localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
            if (start + compressedSize > file.size) throw new Error("Truncated NPZ entry.");
            entries.set(Number(key[1]), {size, compressed: file.slice(start, start + compressedSize),
                method: header.getUint16(10, true)});
        }
        offset += 46 + nameLength + extraLength + header.getUint16(32, true);
    }
    return entries;
}

function byteReader(entry) {
    const stream = entry.method === 8
        ? entry.compressed.stream().pipeThrough(new DecompressionStream("deflate-raw"))
        : entry.compressed.stream();
    const reader = stream.getReader();
    let chunk = new Uint8Array(), position = 0;
    return {
        async take(length, output) {
            let copied = 0;
            while (copied < length) {
                if (position === chunk.length) {
                    const next = await reader.read();
                    if (next.done) throw new Error("Truncated NumPy bounds.");
                    chunk = next.value;
                    position = 0;
                }
                const count = Math.min(length - copied, chunk.length - position);
                if (output) output.set(chunk.subarray(position, position + count), copied);
                position += count;
                copied += count;
            }
        },
        async finish() {
            if (position !== chunk.length || !(await reader.read()).done) {
                throw new Error("The bounds entry contains extra data.");
            }
        },
        cancel() { return reader.cancel().catch(() => {}); }
    };
}

async function readHeader(reader, entry, features) {
    const prefix = new Uint8Array(8);
    await reader.take(8, prefix);
    const version = prefix[6];
    if (prefix[0] !== 0x93 || decoder.decode(prefix.subarray(1, 6)) !== "NUMPY" ||
        ![1, 2, 3].includes(version)) throw new Error("Invalid NumPy bounds header.");
    const lengthBytes = new Uint8Array(version === 1 ? 2 : 4);
    await reader.take(lengthBytes.length, lengthBytes);
    const view = new DataView(lengthBytes.buffer);
    const length = version === 1 ? view.getUint16(0, true) : view.getUint32(0, true);
    if (length > 4096 || 8 + lengthBytes.length + length + 16 * features !== entry.size) {
        throw new Error("Unexpected bounds array size.");
    }
    const headerBytes = new Uint8Array(length);
    await reader.take(length, headerBytes);
    const header = decoder.decode(headerBytes);
    if (!header.includes("'<f8'") || !header.includes("False") ||
        !new RegExp('\\(2,\\s*' + features + '\\)').test(header)) {
        throw new Error("Expected a little-endian float64 NumPy bounds array.");
    }
}

// The archive stores a lower row followed by an upper row. Two streams pair
// the rows in fixed blocks without retaining either full row in browser memory.
export async function summarizeBounds(entry, features, indices, notify) {
    if (!entry || ![0, 8].includes(entry.method)) throw new Error("Missing or unsupported NPZ bounds.");
    const lower = byteReader(entry), upper = byteReader(entry);
    const lowBytes = new Uint8Array(BLOCK_BYTES), highBytes = new Uint8Array(BLOCK_BYTES);
    const low = new Float64Array(lowBytes.buffer), high = new Float64Array(highBytes.buffer);
    const observedLow = new Float64Array(indices.length), observedHigh = new Float64Array(indices.length);
    let baseline = 0, next = 0;
    try {
        await Promise.all([readHeader(lower, entry, features), readHeader(upper, entry, features)]);
        for (let bytes = features * 8; bytes > 0;) {
            const step = Math.min(bytes, 16 * BLOCK_BYTES);
            await upper.take(step);
            bytes -= step;
            notify((1 - bytes / (features * 8)) / 3);
        }
        for (let start = 0; start < features; start += low.length) {
            const length = Math.min(features - start, low.length);
            await Promise.all([lower.take(length * 8, lowBytes), upper.take(length * 8, highBytes)]);
            for (let i = 0; i < length; i++) baseline += low[i] <= 0 && 0 <= high[i];
            while (next < indices.length && indices[next] < start + length) {
                const position = indices[next] - start;
                observedLow[next] = low[position];
                observedHigh[next] = high[position];
                next++;
            }
            notify(1 / 3 + (2 / 3) * ((start + length) / features));
        }
        await upper.finish();
        return {baseline, observedLow, observedHigh};
    } finally {
        await Promise.all([lower.cancel(), upper.cancel()]);
    }
}
