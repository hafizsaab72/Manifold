import { Button } from "@swc-react/button";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Field, ManifoldConsent, PreviewTable, Section, Stepper } from "../components/parts";
import { api, ApiError, errorMessage } from "../lib/api";
import { ConnectError, connectProvider, disconnectProvider, spreadsheetIdFrom, type ConnectionStatus, type Provider, type ProvidersResponse } from "../lib/connectors";
import { isGoogleSheetUrl, parseCsv, readTextFile, tableFromMatrix, type DataTable } from "../lib/csv";
import { bindingSummary, fromBinding, validateMapping } from "../lib/mapping";
import { SAMPLE_CSV, SAMPLE_NAME, SAMPLE_REF } from "../lib/sample";
import { useAddOn } from "../lib/sdk";
import { useJob } from "../lib/useJob";
import { AppShell, JobCancelledNote, JobProgress, StatusBanner } from "../shared";
import { useStore } from "../state";

type SourceId = "csv" | "sheet-link" | "google" | "hubspot";

const MAX_CSV_BYTES = 10 * 1024 * 1024;

interface GoogleFile {
    id: string;
    name: string;
    modified: string;
}

interface SheetRead {
    title: string;
    sheets: string[];
    sheet: string;
    columns: string[];
    rows: string[][];
}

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
    const [source, setSource] = useState<SourceId>(binding?.source.kind ?? "csv");
    const [providers, setProviders] = useState<ProvidersResponse | null>(null);
    const [providersError, setProvidersError] = useState<string | null>(null);
    const [status, setStatus] = useState<ConnectionStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [sheetUrl, setSheetUrl] = useState(binding?.source.kind === "sheet-link" ? (binding.source.ref ?? "") : "");
    const fileInput = useRef<HTMLInputElement>(null);
    const job = useJob<DataTable>();

    const loadProviders = useCallback(async () => {
        try {
            setProviders(await api.get<ProvidersResponse>("/v1/oauth/providers"));
            setProvidersError(null);
            const s = await api.get<ConnectionStatus>("/v1/oauth/status").catch(() => null);
            if (s) setStatus(s);
        } catch (e) {
            setProvidersError(errorMessage(e));
        }
    }, []);

    useEffect(() => {
        void loadProviders();
    }, [loadProviders]);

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
        else setSource(kind);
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
            onReconnect={() => void loadProviders()}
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

            {providersError ? (
                <StatusBanner
                    kind="info"
                    message="The Manifold server can't be reached, so sheet links, Google Sheets and HubSpot are unavailable. Uploading a CSV and the sample data still work."
                    onRetry={() => void loadProviders()}
                    retryLabel="Try again"
                />
            ) : null}
            <Section title="Choose your data">
                <div className="sources" role="group" aria-label="Data source">
                    <SourceOption id="csv" name="Upload CSV" desc="A .csv file with a header row. UTF-8 works best." selected={source === "csv"} onSelect={setSource} />
                    <SourceOption
                        id="sheet-link"
                        name="Google Sheet link"
                        desc={providersError ? "Needs a connection to the Manifold server." : "A sheet published to the web as CSV. No sign-in."}
                        selected={source === "sheet-link"}
                        disabled={Boolean(providersError)}
                        onSelect={setSource}
                    />
                    <SourceOption
                        id="google"
                        name="Google Sheets (sign in)"
                        desc={providers?.google.configured ? "Sign in with Google and pick a spreadsheet." : providersError ? "Needs a connection to the Manifold server." : "Not configured on this server."}
                        selected={source === "google"}
                        disabled={!providers?.google.configured}
                        onSelect={setSource}
                    />
                    <SourceOption
                        id="hubspot"
                        name="HubSpot CRM"
                        desc={providers?.hubspot.configured ? "Contacts, companies or deals." : providersError ? "Needs a connection to the Manifold server." : "Not configured on this server."}
                        selected={source === "hubspot"}
                        disabled={!providers?.hubspot.configured}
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
                    {source === "google" && providers ? (
                        <GoogleSource providers={providers} status={status} setStatus={setStatus} onLoaded={accept} onError={setError} />
                    ) : null}
                    {source === "hubspot" && providers ? (
                        <HubSpotSource providers={providers} status={status} setStatus={setStatus} onLoaded={accept} onError={setError} />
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

interface SourceProps {
    providers: ProvidersResponse;
    status: ConnectionStatus | null;
    setStatus: (s: ConnectionStatus) => void;
    onLoaded: (table: DataTable) => void;
    onError: (message: string | null) => void;
}

function useConnect(provider: Provider, props: SourceProps) {
    const { sdk } = useAddOn();
    const [busy, setBusy] = useState(false);
    const connected = props.status?.[provider].connected ?? false;
    const connect = async () => {
        setBusy(true);
        props.onError(null);
        try {
            const res = await connectProvider(sdk, provider, props.providers[provider]);
            props.setStatus({ ...(props.status ?? { google: { connected: false, account: null }, hubspot: { connected: false, account: null } }), [provider]: { connected: true, account: res.account } });
        } catch (e) {
            props.onError(e instanceof ConnectError || e instanceof ApiError ? e.message : "Sign-in didn't complete. Please try again.");
        } finally {
            setBusy(false);
        }
    };
    const disconnect = async () => {
        setBusy(true);
        try {
            await disconnectProvider(provider);
            if (props.status) props.setStatus({ ...props.status, [provider]: { connected: false, account: null } });
        } catch (e) {
            props.onError(errorMessage(e));
        } finally {
            setBusy(false);
        }
    };
    return { connected, busy, connect, disconnect };
}

function GoogleSource(props: SourceProps) {
    const { connected, busy, connect, disconnect } = useConnect("google", props);
    const [files, setFiles] = useState<GoogleFile[] | null>(null);
    const [chosen, setChosen] = useState("");
    const [pasted, setPasted] = useState("");
    const [read, setRead] = useState<SheetRead | null>(null);
    const [waiting, setWaiting] = useState(false);
    const job = useJob<SheetRead>();
    const poll = useRef<number | null>(null);

    const listFiles = useCallback(async () => {
        try {
            const res = await api.get<{ files: GoogleFile[] }>("/v1/sources/google/files");
            setFiles(res.files);
        } catch (e) {
            props.onError(errorMessage(e));
        }
    }, [props]);

    useEffect(() => {
        if (connected && files === null) void listFiles();
    }, [connected, files, listFiles]);
    useEffect(() => () => {
        if (poll.current) window.clearInterval(poll.current);
    }, []);

    const readSheet = (spreadsheet: string, sheet: string | null = null) =>
        job.run(async signal => {
            const res = await api.post<SheetRead>("/v1/sources/google/read", { spreadsheet, sheet }, { signal, timeoutMs: 45_000 });
            setRead(res);
            props.onLoaded(tableFromMatrix([res.columns, ...res.rows], { kind: "google", name: `${res.title} · ${res.sheet}`.slice(0, 120), ref: JSON.stringify({ id: spreadsheet, sheet: res.sheet }) }));
            return res;
        });

    // Google Picker can't run inside the Adobe Express iframe, so it opens in a popup served by the backend.
    const pick = async () => {
        props.onError(null);
        // Open the window during the click: Safari and Firefox block pop-ups opened after an await.
        const popup = window.open("", "manifold-picker", "width=760,height=620");
        if (!popup) {
            props.onError("The spreadsheet picker window was blocked. Allow pop-ups for Adobe Express and try again.");
            return;
        }
        try {
            const session = await api.post<{ session_id: string; url: string }>("/v1/oauth/google/picker-session", {});
            popup.location.href = session.url;
            setWaiting(true);
            const started = Date.now();
            if (poll.current) window.clearInterval(poll.current);
            poll.current = window.setInterval(async () => {
                if (Date.now() - started > 10 * 60_000) {
                    if (poll.current) window.clearInterval(poll.current);
                    setWaiting(false);
                    return;
                }
                const s = await api
                    .get<{ status: string; file_id: string | null; file_name: string | null }>(`/v1/oauth/google/picker-session/${encodeURIComponent(session.session_id)}`)
                    .catch(() => null);
                if (s?.status === "picked" && s.file_id) {
                    if (poll.current) window.clearInterval(poll.current);
                    setWaiting(false);
                    setChosen(s.file_id);
                    void listFiles();
                    void readSheet(s.file_id);
                } else if (s?.status === "expired") {
                    if (poll.current) window.clearInterval(poll.current);
                    setWaiting(false);
                }
            }, 2000);
        } catch (e) {
            popup.close();
            props.onError(errorMessage(e));
        }
    };

    if (!connected) {
        return (
            <div className="stack">
                <p className="muted small">Manifold asks only for access to the spreadsheets you choose (Google Drive “drive.file” access).</p>
                <Button variant="accent" disabled={busy} onClick={connect}>
                    Sign in with Google
                </Button>
            </div>
        );
    }
    return (
        <div className="stack">
            {props.status?.google.account ? <p className="muted small">Connected as {props.status.google.account}.</p> : null}
            {props.providers.google.picker ? (
                <Button variant="accent" onClick={pick} disabled={waiting}>
                    {waiting ? "Waiting for your choice..." : "Pick a spreadsheet"}
                </Button>
            ) : null}
            {files && files.length ? (
                <Field label="Spreadsheets Manifold can open" htmlFor="g-files">
                    <select id="g-files" className="select" value={chosen} onChange={e => { setChosen(e.target.value); if (e.target.value) void readSheet(e.target.value); }}>
                        <option value="">Choose…</option>
                        {files.map(f => (
                            <option key={f.id} value={f.id}>
                                {f.name}
                            </option>
                        ))}
                    </select>
                </Field>
            ) : null}
            <Field label="Or paste the spreadsheet link" htmlFor="g-url" hint="Works for spreadsheets you picked before. Otherwise use Pick a spreadsheet or a published link.">
                <div className="row">
                    <input id="g-url" className="input grow" type="url" value={pasted} onChange={e => setPasted(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/..." />
                    <Button size="s" variant="secondary" disabled={!spreadsheetIdFrom(pasted)} onClick={() => void readSheet(spreadsheetIdFrom(pasted) ?? "")}>
                        Open
                    </Button>
                </div>
            </Field>
            {read && read.sheets.length > 1 ? (
                <Field label="Sheet tab" htmlFor="g-tab">
                    <select id="g-tab" className="select" value={read.sheet} onChange={e => void readSheet(chosen || spreadsheetIdFrom(pasted) || "", e.target.value)}>
                        {read.sheets.map(s => (
                            <option key={s} value={s}>
                                {s}
                            </option>
                        ))}
                    </select>
                </Field>
            ) : null}
            {job.status === "running" ? <JobProgress label="Reading the spreadsheet..." progress={null} onCancel={job.cancel} /> : null}
            {job.status === "error" && job.error ? <StatusBanner kind="error" message={job.error} onDismiss={job.reset} /> : null}
            <Button size="s" variant="secondary" treatment="outline" disabled={busy} onClick={disconnect}>
                Disconnect Google
            </Button>
        </div>
    );
}

const HUBSPOT_OBJECTS = [
    { id: "contacts", label: "Contacts" },
    { id: "companies", label: "Companies" },
    { id: "deals", label: "Deals" }
];

function HubSpotSource(props: SourceProps) {
    const { connected, busy, connect, disconnect } = useConnect("hubspot", props);
    const [object, setObject] = useState("contacts");
    const [properties, setProperties] = useState<{ name: string; label: string }[] | null>(null);
    const [selected, setSelected] = useState<string[]>([]);
    const [limit, setLimit] = useState(98);
    const job = useJob<boolean>();

    const loadProps = useCallback(
        async (obj: string) => {
            setProperties(null);
            try {
                const res = await api.get<{ properties: { name: string; label: string }[] }>(`/v1/sources/hubspot/properties?object=${obj}`);
                setProperties(res.properties);
                const defaults = obj === "contacts" ? ["firstname", "lastname", "email", "company"] : obj === "companies" ? ["name", "domain", "city", "industry"] : ["dealname", "amount", "dealstage", "closedate"];
                setSelected(res.properties.map(p => p.name).filter(n => defaults.includes(n)));
            } catch (e) {
                props.onError(errorMessage(e));
            }
        },
        [props]
    );

    useEffect(() => {
        if (connected) void loadProps(object);
    }, [connected, object, loadProps]);

    const load = () =>
        job.run(async signal => {
            const res = await api.post<{ columns: string[]; rows: string[][] }>("/v1/sources/hubspot/read", { object, properties: selected, limit }, { signal, timeoutMs: 60_000 });
            const label = HUBSPOT_OBJECTS.find(o => o.id === object)?.label ?? object;
            props.onLoaded(tableFromMatrix([res.columns, ...res.rows], { kind: "hubspot", name: `HubSpot ${label}`, ref: JSON.stringify({ object, properties: selected, limit }) }));
            return true;
        });

    if (!connected) {
        return (
            <div className="stack">
                <p className="muted small">Manifold reads contacts, companies and deals. It never changes your CRM.</p>
                <Button variant="accent" disabled={busy} onClick={connect}>
                    Sign in with HubSpot
                </Button>
            </div>
        );
    }
    const toggle = (name: string) => setSelected(s => (s.includes(name) ? s.filter(n => n !== name) : s.length >= 30 ? s : [...s, name]));
    return (
        <div className="stack">
            {props.status?.hubspot.account ? <p className="muted small">Connected to {props.status.hubspot.account}.</p> : null}
            <Field label="Records" htmlFor="hs-object">
                <select id="hs-object" className="select" value={object} onChange={e => setObject(e.target.value)}>
                    {HUBSPOT_OBJECTS.map(o => (
                        <option key={o.id} value={o.id}>
                            {o.label}
                        </option>
                    ))}
                </select>
            </Field>
            <Field label={`Properties (${selected.length} chosen, up to 30)`} htmlFor="hs-props">
                <div id="hs-props" className="stack" style={{ maxHeight: 180, overflowY: "auto" }}>
                    {properties === null ? <p className="muted small">Loading properties…</p> : null}
                    {properties?.map(p => (
                        <label key={p.name} className="check">
                            <input type="checkbox" checked={selected.includes(p.name)} onChange={() => toggle(p.name)} />
                            <span>{p.label}</span>
                        </label>
                    ))}
                </div>
            </Field>
            <Field label="How many records" htmlFor="hs-limit" hint="A document holds up to 99 pages, so 98 records fit next to the master.">
                <input id="hs-limit" className="input input--short" type="number" min={1} max={500} value={limit} onChange={e => setLimit(Math.max(1, Math.min(500, Number(e.target.value) || 1)))} />
            </Field>
            <Button variant="accent" disabled={!selected.length || job.status === "running"} onClick={load}>
                Load records
            </Button>
            {job.status === "running" ? <JobProgress label="Reading HubSpot..." progress={null} onCancel={job.cancel} /> : null}
            {job.status === "error" && job.error ? <StatusBanner kind="error" message={job.error} onDismiss={job.reset} /> : null}
            <Button size="s" variant="secondary" treatment="outline" disabled={busy} onClick={disconnect}>
                Disconnect HubSpot
            </Button>
        </div>
    );
}
