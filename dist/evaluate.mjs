import {readZip, summarizeBounds} from "./npz.mjs";

export function parseDataset(text) {
    const rows = [];
    let row = [], field = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted) {
            if (char === '"' && text[i + 1] === '"') {
                field += '"';
                i++;
            } else if (char === '"') quoted = false;
            else field += char;
        } else if (char === '"' && !field) {
            quoted = true;
        } else if (char === "," || char === "\r" || char === "\n") {
            row.push(field);
            field = "";
            if (char !== ",") {
                if (row.length > 1 || row[0] !== "") rows.push(row);
                row = [];
                if (char === "\r" && text[i + 1] === "\n") i++;
            }
        } else field += char;
    }
    if (quoted) throw new Error("The CSV ends inside a quoted field.");
    if (row.length || field) rows.push([...row, field]);
    const header = rows.shift() || [];
    const sequenceColumn = header.indexOf("sequence");
    const labelColumn = header.indexOf("subtype");
    if (sequenceColumn === -1) throw new Error("The CSV needs a sequence column.");
    const sequences = rows.map((values, index) => {
        if (values.length !== header.length) throw new Error('Check the number of fields in data row ' + (index + 1) + '.');
        return values[sequenceColumn].replace(/[^ACGT]/g, "");
    });
    if (!sequences.length) throw new Error("The CSV has no sequences.");
    return {sequences, labels: labelColumn === -1 ? null : rows.map(values => values[labelColumn])};
}

export async function loadRules(files) {
    const byName = new Map(files.map(file => [file.name, file]));
    const lookup = byName.get("subtype_rules_dictionary.txt");
    if (!lookup) throw new Error("Select the Development folder containing subtype_rules_dictionary.txt.");
    const lines = (await lookup.text()).trim().split(/\r?\n/);
    if (lines.shift()?.trim() !== "subtype_rules = {" || lines.pop()?.trim() !== "}") {
        throw new Error("The subtype lookup is not in the Development notebook format.");
    }
    const rules = [];
    for (const line of lines) {
        const entry = /^\s*(['"])(.*)\1:\s*get_rules_([\p{L}\p{N}_]+)\(row\),\s*$/u.exec(line);
        if (!entry) throw new Error("Could not read a subtype entry in the Development lookup.");
        const label = entry[2].replace(/\\(u[\da-f]{4}|U[\da-f]{8}|x[\da-f]{2}|.)/gi, (_, escaped) => {
            if (/^[uUx].{2,}$/.test(escaped)) return String.fromCodePoint(parseInt(escaped.slice(1), 16));
            return ({n: "\n", r: "\r", t: "\t"})[escaped] ?? escaped;
        });
        const archive = byName.get('rules_' + entry[3] + '.npz');
        if (!archive) throw new Error('Missing bounds archive for ' + label + '.');
        rules.push({label, archive});
    }
    if (!rules.length) throw new Error("No subtype rules were found.");
    for (const rule of rules) {
        rule.entries = await readZip(rule.archive);
    }
    const maxK = Math.max(...rules[0].entries.keys());
    if (!Number.isInteger(maxK) || maxK < 1 || maxK > 16 ||
        rules.some(({entries}) => entries.size !== maxK ||
            Array.from({length: maxK}, (_, index) => index + 1).some(k => !entries.has(k)))) {
        throw new Error("The bounds archives must share a complete range beginning at k=1 and ending by k=16.");
    }
    return {rules, maxK};
}

export function observed(sequence, k, featureCount) {
    const counts = new Map();
    let index = 0;
    for (let end = 0; end < sequence.length; end++) {
        index = (index * 4 + "ACGT".indexOf(sequence[end])) % featureCount;
        if (end >= k - 1) counts.set(index, (counts.get(index) ?? 0) + 1);
    }
    const indices = Uint32Array.from(counts.keys());
    const biases = Float64Array.from(counts.values(), count => count / (sequence.length - k + 1) * featureCount);
    return {indices, biases};
}

export async function score(sequences, rules, maxK, notify = () => {}) {
    const scores = sequences.map(() => new Float64Array(rules.length));
    const jobs = maxK * rules.length;
    for (let k = 1; k <= maxK; k++) {
        const featureCount = 4 ** k;
        const features = sequences.map(sequence => observed(sequence, k, featureCount));
        const slots = new Map();
        for (const {indices} of features) {
            for (const index of indices) slots.set(index, 0);
        }
        const sorted = Uint32Array.from(slots.keys()).sort();
        sorted.forEach((index, slot) => slots.set(index, slot));
        for (const [column, rule] of rules.entries()) {
            const job = (k - 1) * rules.length + column;
            const message = 'Scoring k=' + k + ' · ' + rule.label;
            notify(job, jobs, message);
            let last = -1;
            const {baseline, observedLow, observedHigh} = await summarizeBounds(
                rule.entries.get(k), featureCount, sorted, fraction => {
                    const percent = Math.floor(fraction * 100);
                    if (percent !== last) {
                        last = percent;
                        notify(job + fraction, jobs, message + ' · ' + percent + '%');
                    }
                }
            );
            for (const [row, {indices, biases}] of features.entries()) {
                let passed = baseline;
                for (let i = 0; i < indices.length; i++) {
                    const slot = slots.get(indices[i]);
                    const low = observedLow[slot], high = observedHigh[slot];
                    passed += (low <= biases[i] && biases[i] <= high) - (low <= 0 && 0 <= high);
                }
                scores[row][column] += passed;
            }
        }
    }
    return scores;
}

export function reportRows(scores, labels, subtypes, maxK) {
    const total = (4 ** (maxK + 1) - 4) / 3;
    const percent = count => (count / total) * 100;
    const columns = subtypes.map((_, index) => index);
    const header = ["Row_ID", ...(labels ? ["True_Subtype"] : []), "Best_Match", "Best_Match_Percent"];
    for (const rank of columns.slice(0, 10)) header.push('Top_' + (rank + 1) + '_Match', 'Top_' + (rank + 1) + '_Percent');
    for (const subtype of subtypes) header.push(subtype + "_num_true", subtype + "_percent_true");
    const preview = [];
    const rows = scores.map((counts, row) => {
        const ranked = [...columns].sort((a, b) => counts[b] - counts[a]);
        const best = counts[ranked[0]];
        const winners = ranked.filter(index => counts[index] === best).map(index => subtypes[index]).join(",");
        const values = [row, ...(labels ? [labels[row]] : []), winners, percent(best)];
        for (const index of ranked.slice(0, 10)) values.push(subtypes[index], percent(counts[index]));
        for (const count of counts) values.push(count, percent(count));
        if (row < 10) preview.push([row, winners, percent(best).toLocaleString(undefined, {maximumFractionDigits: 6}) + "%"]);
        return values;
    });
    return {rows: [header, ...rows], preview};
}
