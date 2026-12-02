const byId = id => document.getElementById(id);
const form = byId("evaluate");
const status = byId("status");
const progress = byId("progress");
let worker;
let reportUrl;

function finish() {
    worker?.terminate();
    worker = undefined;
    for (const id of ["module", "rules", "dataset", "run"]) byId(id).disabled = false;
    byId("cancel").hidden = true;
    byId("progress-area").hidden = true;
}

function fail(message) {
    finish();
    status.textContent = message;
    status.className = "error";
}

form.addEventListener("submit", event => {
    event.preventDefault();
    const dataset = byId("dataset").files[0];
    const files = Array.from(byId("rules").files);
    if (reportUrl) URL.revokeObjectURL(reportUrl);
    byId("results").hidden = true;
    status.className = "";
    status.textContent = "Reading selected files…";
    progress.removeAttribute("value");
    byId("progress-area").hidden = false;
    byId("cancel").hidden = false;
    for (const id of ["module", "rules", "dataset", "run"]) byId(id).disabled = true;
    try {
        worker = new Worker(new URL("./worker.mjs", import.meta.url), {type: "module"});
        worker.onerror = () => fail("The evaluation worker could not run. Try a current desktop browser.");
        worker.onmessage = ({data}) => {
            if (data.error) return fail(data.error);
            if (data.progress !== undefined) {
                status.textContent = data.message;
                progress.max = data.total;
                progress.value = data.progress;
                return;
            }
            finish();
            status.textContent = 'Evaluated ' + data.count.toLocaleString() + ' sequences across ' +
                data.subtypes + ' subtype rule sets (k1–k' + data.maxK + ').';
            byId("rows").replaceChildren(...data.preview.map(values => {
                const row = document.createElement("tr");
                for (const value of values) row.insertCell().textContent = value;
                return row;
            }));
            reportUrl = URL.createObjectURL(data.report);
            const download = byId("download");
            download.href = reportUrl;
            download.download = dataset.name.replace(/\.csv$/i, "") + "_k1_k" + data.maxK + ".xlsx";
            byId("results").hidden = false;
        };
        worker.postMessage({dataset, files, maxK: Number(byId("module").value)});
    } catch (error) {
        fail(error.message);
    }
});

byId("cancel").addEventListener("click", () => {
    finish();
    status.textContent = "Evaluation canceled.";
});
