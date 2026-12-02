import {observed} from "./evaluate.mjs";

export async function loadSparse(files, maxK) {
    const byName = new Map(files.map(file => [file.name, file]));
    const index = byName.get("sparse_rules.json");
    if (!index) return null;
    const manifest = JSON.parse(await index.text());
    if (manifest.format !== "kmer-sparse-v1" || !Number.isInteger(manifest.max_k) ||
        manifest.max_k < maxK || manifest.max_k > 16 ||
        !Array.isArray(manifest.subtypes) || !manifest.subtypes.length) {
        throw new Error("The sparse rule folder does not cover the selected module.");
    }

    const rules = manifest.subtypes.map((label, subtype) => {
        if (typeof label !== "string" || !label) throw new Error("Invalid subtype label.");
        const entries = Array.from({length: maxK}, (_, index) => {
            const path = 'bounds_' + subtype + '_k' + (index + 1) + '.bin';
            const file = byName.get(path);
            if (!file) throw new Error("Missing sparse rule file " + path + ".");
            return file;
        });
        return {label, entries};
    });
    return {rules, maxK: manifest.max_k};
}

function lookup(view, count, index) {
    let lo = 0, hi = count;
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (view.getUint32(16 + 20 * mid, true) < index) lo = mid + 1;
        else hi = mid;
    }
    const offset = 16 + 20 * lo;
    return lo < count && view.getUint32(offset, true) === index ? offset : -1;
}

export async function scoreSparse(sequences, rules, maxK, notify = () => {}) {
    const scores = sequences.map(() => new Float64Array(rules.length));
    for (let k = 1; k <= maxK; k++) {
        const total = 4 ** k;
        const features = sequences.map(sequence => observed(sequence, k, total));
        for (const [column, rule] of rules.entries()) {
            const bounds = new DataView(await rule.entries[k - 1].arrayBuffer());
            if (bounds.byteLength < 16 || bounds.getUint32(0, true) !== 0x31524d4b) {
                throw new Error("Invalid sparse bounds for " + rule.label + ".");
            }
            const mode = bounds.getUint32(4, true);
            const count = bounds.getUint32(8, true);
            const rejectZero = bounds.getUint32(12, true);
            if (mode > 1 || count > total || rejectZero > count || bounds.byteLength !== 16 + 20 * count) {
                throw new Error("Unexpected sparse bounds size or metadata.");
            }
            if (!mode) {
                for (const [row, {indices, biases}] of features.entries()) {
                    let passed = total - rejectZero;
                    for (let i = 0; i < indices.length; i++) {
                        const offset = lookup(bounds, count, indices[i]);
                        if (offset === -1) {
                            passed--;
                        } else {
                            const low = bounds.getFloat64(offset + 4, true);
                            const high = bounds.getFloat64(offset + 12, true);
                            passed += (low <= biases[i] && biases[i] <= high) - (low <= 0 && 0 <= high);
                        }
                    }
                    scores[row][column] += passed;
                }
            }
            notify((k - 1) * rules.length + column + 1, maxK * rules.length, 'Scoring k=' + k + ' · ' + rule.label);
        }
    }
    return scores;
}
