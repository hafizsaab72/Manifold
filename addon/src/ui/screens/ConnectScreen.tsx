import { Button } from "@swc-react/button";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Field, ManifoldConsent, PreviewTable, Section, Stepper } from "../components/parts";
import { api, errorMessage } from "../lib/api";
import { isGoogleSheetUrl, parseCsv, readTextFile, type DataTable } from "../lib/csv";
import { bindingSummary, fromBinding, validateMapping } from "../lib/mapping";
import { SAMPLE_CSV, SAMPLE_NAME, SAMPLE_REF } from "../lib/sample";
import { useAddOn } from "../lib/sdk";
import { useJob } from "../lib/useJob";
import { AppShell, JobCancelledNote, JobProgress, StatusBanner } from "../shared";
import { useStore } from "../state";

// Google Sheets sign-in and HubSpot were removed from the panel in 1.0.3 (not offered until they are fully
// supported). A published Google Sheet link needs no sign-in and stays.
type SourceId = "csv" | "sheet-link";

const MAX_CSV_BYTES = 10 * 1024 * 1024;

function SourceOption(props: { id: SourceId; name: string; desc: string; selected: boolean; disabled?: boolean; onSelect: (id: SourceId) => void }) {
    return (
        <button
            type="button"
            className={`source${props.selected ? " is-selected" : ""}`}
            aria-pressed={props.selected}
            disabled={props.disabled}
            onClick={() => props.onSelect(props.id)}
        >
            <span className="source__radio" aria-hidden="true" />
            <span className="source__name">{props.name}</span>
            <span className="source__desc">{props.desc}</span>
        </button>
    );
}

/** Step 1: choose a data source and preview the first rows. */
export function ConnectScreen() {
    const { sandbox } = useAddOn();
    const store = useStore();
    const { data, setData, binding, doc } = store;
    const [source, setSource] = useState<SourceId>(binding?.source.kind === "sheet-link" ? "sheet-link" : "csv");
    const [serverError, setServerError] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [sheetUrl, setSheetUrl] = useState(binding?.source.kind === "sheet-link" ? (binding.source.ref ?? "") : "");
    const fileInput = useRef<HTMLInputElement>(null);
    const job = useJob<DataTable>();

    /** The published-sheet option needs the Manifold server; CSV upload and the sample work without it. */
    const checkServer = useCallback(async () => {
        try {
            await api.get("/health");
            setServerError(null);
        } catch (e) {
            setServerError(errorMessage(e));
        }
    }, []);

    useEffect(() => {
        void checkServer();
    }, [checkServer]);

    const accept = (table: DataTable) => {
        setData(table);
        setError(null);
    };

    const runLoad = (task: (signal: AbortSignal) => Promise<DataTable>) =>
        job.run(async (signal, setProgress) => {
            setProgress(null);
            const table = await task(signal);
            accept(table);
            return table;
        });

    const onFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        if (file.size > MAX_CSV_BYTES) {
            setError("That file is larger than 10 MB. Split it into smaller files.");
            return;
        }
        try {
            const text = await readTextFile(file);
            accept(parseCsv(text, { kind: "csv", name: file.name.slice(0, 120) }));
        } catch (e) {
            setError(e instanceof Error ? e.message : "That file couldn't be read as CSV.");
        }
    };

    const useSample = () => accept(parseCsv(SAMPLE_CSV, { kind: "csv", name: SAMPLE_NAME, ref: SAMPLE_REF }));

    const loadSheetLink = (url = sheetUrl) => {
        if (!isGoogleSheetUrl(url)) {
            setError("Paste a Google Sheets link (File > Share > Publish to web, then choose CSV).");
            return;
        }
        void runLoad(async signal => {
            const res = await api.post<{ csv: string; export_url: string }>("/v1/sources/fetch", { url: url.trim() }, { signal, timeoutMs: 45_000 });
            return parseCsv(res.csv, { kind: "sheet-link", name: "Google Sheet (published)", ref: url.trim() });
        });
    };

    const reloadBound = () => {
        if (!binding) return;
        const { kind, ref } = binding.source;
        if (kind === "csv" && ref === SAMPLE_REF) useSample();
        else if (kind === "csv") fileInput.current?.click();
        else if (kind === "sheet-link" && ref) loadSheetLink(ref);
        else {
            // Saved with an older version that offered Google sign-in or HubSpot.
            setSource("csv");
            setError("That data source is no longer offered. Export it as a CSV and upload it, or publish the sheet and paste its link.");
        }
    };

    const generatedCount = doc?.generated.length ?? 0;

    /** Reopen path: the saved binding is reused, so generation is one step away. */
    const useSaved = async () => {
        if (!binding || !data || !store.masterId) return;
        try {
            const scan = await sandbox.scanMaster(store.masterId);
            const draft = fromBinding(binding, scan.elements);
            const problems = validateMapping(draft, data.columns, scan.elements);
            store.setScan(scan);
            store.setDraft(draft);
            if (problems.length) {
                setError(`${problems[0]} Review the mapping to fix it.`);
                store.go("map");
                return;
            }
            // Restored from the server copy: put it back on the master page so the document carries it again.
            if (store.bindingOrigin === "server") await sandbox.saveBinding(store.masterId, binding).catch(() => undefined);
            await store.refreshDoc();
            store.go("generate");
        } catch {
            setError("Couldn't read the master page. Make sure it still exists, then try again.");
        }
    };

    return (
        <AppShell
            onReconnect={() => void checkServer()}
            footer={
                <>
                    {binding && data && store.masterId ? (
                        <Button variant="accent" className="full-width" disabled={job.status === "running"} onClick={() => void useSaved()}>
                            Use saved mapping
                        </Button>
                    ) : null}
                    <Button
                        variant={binding && data ? "secondary" : "accent"}
                        treatment={binding && data ? "outline" : "fill"}
                        className="full-width"
                        disabled={!data || job.status === "running"}
                        onClick={() => store.go("map")}
                    >
                        {binding && data ? "Review the mapping" : "Next: map fields"}
                    </Button>
                </>
            }
        >
            <Stepper current="connect" />
            <p className="muted">Turn your master page into one page per row of data. Start by choosing your data.</p>
            {store.docError ? <StatusBanner kind="error" message={store.docError} onRetry={() => void store.refreshDoc()} /> : null}

            {binding ? (
                <div className="card card--bound">
                    <p className="card__title">{bindingSummary(binding)}</p>
                    <p className="muted small">
                        {store.doc?.master ? `Master: page ${store.doc.master.pageNumber}${store.doc.master.pageName ? ` · ${store.doc.master.pageName}` : ""}. ` : ""}
                        {generatedCount ? `${generatedCount} generated ${generatedCount === 1 ? "page" : "pages"} in this document.` : "No pages generated yet."}
                        {store.bindingOrigin === "server" ? " Restored from your saved mappings." : ""}
                    </p>
                    <div className="row">
                        <Button size="s" variant="accent" onClick={reloadBound}>
                            {binding.source.kind === "csv" && binding.source.ref !== SAMPLE_REF ? "Upload the CSV again" : "Reload data"}
                        </Button>
                        {generatedCount ? (
                            <Button size="s" variant="secondary" treatment="outline" onClick={() => store.go("review")}>
                                Review pages
                            </Button>
                        ) : null}
                    </div>
                </div>
            ) : null}

            {serverError ? (
                <StatusBanner
                    kind="info"
                    message="The Manifold server can't be reached, so Google Sheet links are unavailable. Uploading a CSV and the sample data still work."
                    onRetry={() => void checkServer()}
                    retryLabel="Try again"
                />
            ) : null}
            <Section title="Choose your data">
                <div className="sources" role="group" aria-label="Data source">
                    <SourceOption id="csv" name="Upload CSV" desc="A .csv file with a header row. UTF-8 works best." selected={source === "csv"} onSelect={setSource} />
                    <SourceOption
                        id="sheet-link"
                        name="Google Sheet link"
                        desc={serverError ? "Needs a connection to the Manifold server." : "A sheet published to the web as CSV. No sign-in."}
                        selected={source === "sheet-link"}
                        disabled={Boolean(serverError)}
                        onSelect={setSource}
                    />
                </div>
            </Section>

            <input ref={fileInput} type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" className="visually-hidden" onChange={onFile} tabIndex={-1} aria-hidden="true" />

            {source === "csv" ? (
                <div className="row">
                    <Button variant="accent" onClick={() => fileInput.current?.click()}>
                        Choose CSV file
                    </Button>
                    <Button variant="secondary" treatment="outline" onClick={useSample}>
                        Try sample data
                    </Button>
                </div>
            ) : (
                <ManifoldConsent>
                    {source === "sheet-link" ? (
                        <div className="stack">
                            <Field label="Published Google Sheet link" htmlFor="sheet-url" hint="In Google Sheets: File > Share > Publish to web > CSV. A link shared with “Anyone with the link” also works.">
                                <input
                                    id="sheet-url"
                                    className="input"
                                    type="url"
                                    inputMode="url"
                                    placeholder="https://docs.google.com/spreadsheets/..."
                                    value={sheetUrl}
                                    onChange={e => setSheetUrl(e.target.value)}
                                />
                            </Field>
                            <Button variant="accent" disabled={!sheetUrl.trim() || job.status === "running"} onClick={() => loadSheetLink()}>
                                Load sheet
                            </Button>
                        </div>
                    ) : null}
                </ManifoldConsent>
            )}

            {job.status === "running" ? <JobProgress label="Loading your data..." progress={job.progress} onCancel={job.cancel} /> : null}
            {job.status === "cancelled" ? <JobCancelledNote onDismiss={job.reset} message="Cancelled. No data was loaded." /> : null}
            {job.status === "error" && job.error ? <StatusBanner kind="error" message={job.error} onDismiss={job.reset} /> : null}
            {error ? <StatusBanner kind="error" message={error} onDismiss={() => setError(null)} /> : null}

            {data ? (
                <Section title={`Preview · ${data.source.name}`}>
                    {data.warnings.map(w => (
                        <StatusBanner key={w} kind="info" message={w} />
                    ))}
                    <PreviewTable table={data} />
                </Section>
            ) : (
                <p className="muted small">No data yet. Your rows stay in this panel; nothing is uploaded until you continue.</p>
            )}
        </AppShell>
    );
}
