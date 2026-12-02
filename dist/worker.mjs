import {loadRules, parseDataset, reportRows, score} from "./evaluate.mjs";
import {loadSparse, scoreSparse} from "./sparse.mjs";
import {workbook} from "./workbook.mjs";

self.onmessage = async ({data: {dataset, files, maxK}}) => {
    try {
        const {sequences, labels} = parseDataset(await dataset.text());
        const progress = (step, total, message) => self.postMessage({progress: step, total, message});
        const sparse = await loadSparse(files, maxK);
        const model = sparse ?? await loadRules(files);
        if (model.maxK < maxK) throw new Error("The selected rule folder only covers k1–k" + model.maxK + ".");
        const {rules} = model;
        const counts = await (sparse ? scoreSparse : score)(sequences, rules, maxK, progress);
        const {rows, preview} = reportRows(counts, labels, rules.map(rule => rule.label), maxK);
        self.postMessage({count: sequences.length, subtypes: rules.length, maxK, preview, report: workbook(rows)});
    } catch (error) {
        self.postMessage({error: error.message});
    }
};
