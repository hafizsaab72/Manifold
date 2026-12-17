import { ActionButton } from "@swc-react/action-button";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TOKENS_COLUMN, type ElementInfo, type MasterScan } from "../../models/DocumentSandboxApi";
import { Field, ManifoldConsent, Section, Stepper } from "../components/parts";
import { api, ApiError, errorMessage } from "../lib/api";
import { samplesFor } from "../lib/csv";
import {
    defaultKeyColumn,
    defaultNameColumn,
    fromBinding,
    isImageColumn,
    mergeSuggestions,
    suggestLocal,
    toBinding,
    validateMapping,
    type ColumnInfo,
    type MappingDraft,
    type Suggestion
} from "../lib/mapping";
import { useAddOn } from "../lib/sdk";
import { imageThumbnails } from "../lib/thumbnails";
import { useJob } from "../lib/useJob";
import { AiNotice, AppShell, EmptyState, JobCancelledNote, JobProgress, StatusBanner } from "../shared";
import { useStore } from "../state";

interface SuggestResponse {
    pairs: Suggestion[];
    source: "ai" | "fallback";
}

/** Prefer a unique name-like column as the record key, so Refresh matches rows even if order changes. */
function keyColumnFor(columns: ColumnInfo[], rows: Record<string, string>[], nameCol: string): string {
    const explicit = defaultKeyColumn(columns.map(c => c.name));
    if (explicit) return explicit;
    if (nameCol) {
        const values = rows.map(r => (r[nameCol] ?? "").trim().toLowerCase());
        if (values.every(Boolean) && new Set(values).size === values.length) return nameCol;
    }
    return "";
}

/** Step 2: scan the master page, suggest column → element pairs, let the user confirm, save the binding. */
function plural(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

export function MapScreen() {
    const { sdk, sandbox } = useAddOn();
    const store = useStore();
    const { data, scan, setScan, draft, setDraft, binding, masterId, settings } = store;
    const [reasons, setReasons] = useState<Record<string, string>>({});
    const [aiSource, setAiSource] = useState<"ai" | "fallback" | "local" | null>(null);
    const [scanError, setScanError] = useState<string | null>(null);
    const [scanning, setScanning] = useState(false);
    const [saveErrors, setSaveErrors] = useState<string[]>([]);
    const [notice, setNotice] = useState<string | null>(null);
    const suggestJob = useJob<SuggestResponse>();
    const saveJob = useJob<boolean>();
    const autoSuggested = useRef(false);
    const [thumbs, setThumbs] = useState<Record<string, string>>({});
    const [highlight, setHighlight] = useState<string | null>(null);
    const [findNote, setFindNote] = useState<string | null>(null);
    const rowRefs = useRef<Record<string, HTMLLIElement | null>>({});

    // Thumbnails make each image field recognisable (IMAGE 1, IMAGE 2 alone are not enough).
    useEffect(() => {
        if (!scan) return;
        let cancelled = false;
        setThumbs({});
        void imageThumbnails(sdk, scan.pageId, store.doc?.currentPageId === scan.pageId, scan.elements)
            .then(result => {
                if (!cancelled) setThumbs(result);
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scan, sdk]);

    /** Selects the element on the canvas so the user sees exactly which one a field is. */
    const showOnPage = async (el: ElementInfo) => {
        if (!scan) return;
        setHighlight(el.id);
        const res = await sandbox.showElement(scan.pageId, el.id, el.index, el.kind).catch(() => ({ ok: false }));
        setFindNote(res.ok ? null : "Couldn't show that element. It may have been deleted or locked.");
    };

    /** The reverse: the user selects an element on the canvas and the panel finds its field. */
    const findSelected = async () => {
        if (!scan) return;
        const ids = new Set(await sandbox.selectedIds().catch(() => [] as string[]));
        const match = scan.elements.find(e => ids.has(e.id));
        if (!match) {
            setFindNote("Select a text box or image on the master page in Adobe Express, then choose Find selected again.");
            return;
        }
        setFindNote(null);
        setHighlight(match.id);
        const row = rowRefs.current[match.id];
        row?.scrollIntoView({ block: "center", behavior: "smooth" });
        row?.querySelector("select")?.focus();
    };

    const keepImagesUnchanged = () => {
        if (!draft || !scan) return;
        const fields = { ...draft.fields };
        for (const el of scan.elements) if (el.kind === "image") fields[el.id] = "";
        setDraft({ ...draft, fields });
    };

    const columns: ColumnInfo[] = useMemo(
        () => (data ? data.columns.map(name => ({ name, samples: samplesFor(data, name) })) : []),
        [data]
    );

    const doScan = useCallback(
        async (pageId?: string) => {
            setScanning(true);
            setScanError(null);
            try {
                const result = await sandbox.scanMaster(pageId);
                setScan(result);
                return result;
            } catch {
                setScanError("Couldn't read the page. Make sure your master page is open, then try again.");
                return null;
            } finally {
                setScanning(false);
            }
        },
        [sandbox, setScan]
    );

    const initialDraft = useCallback(
        (result: MasterScan): MappingDraft => {
            if (binding && masterId === result.pageId) return fromBinding(binding, result.elements);
            const fields = suggestLocal(columns, result.elements);
            const nameCol = defaultNameColumn(fields, data?.columns ?? []);
            return { fields, nameCol, keyCol: keyColumnFor(columns, data?.rows ?? [], nameCol) };
        },
        [binding, masterId, columns, data]
    );

    useEffect(() => {
        if (!data) return;
        if (scan && draft) return;
        void (async () => {
            const result = scan ?? (await doScan(masterId ?? undefined));
            if (result) setDraft(initialDraft(result));
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [data]);

    const suggest = useCallback(
        (result: MasterScan) =>
            suggestJob.run(async signal => {
                const elements = result.elements.filter(e => !e.issue?.includes("can't edit"));
                let res: SuggestResponse;
                try {
                    res = await api.post<SuggestResponse>(
                        "/v1/mapping/suggest",
                        {
                            columns: columns.slice(0, 60).map(c => ({ name: c.name.slice(0, 120), samples: c.samples.slice(0, 5) })),
                            elements: elements.slice(0, 80).map(e => ({ id: e.id, kind: e.kind, name: e.name, preview: e.preview.slice(0, 300) }))
                        },
                        { signal, timeoutMs: 90_000 }
                    );
                } catch (error) {
                    if (error instanceof ApiError && (error.kind === "aborted" || error.status === 429)) throw error;
                    // Server unreachable or AI unavailable: name and {{token}} matching still works.
                    setAiSource("local");
                    setNotice(`AI suggestions aren't available right now (${errorMessage(error)}). Name matching was used instead.`);
                    return { pairs: [], source: "fallback" };
                }
                const local = suggestLocal(columns, result.elements);
                const merged = mergeSuggestions(local, res.pairs, result.elements, columns);
                const nameCol = defaultNameColumn(merged, data?.columns ?? []);
                setDraft({ fields: merged, nameCol, keyCol: keyColumnFor(columns, data?.rows ?? [], nameCol) });
                setReasons(Object.fromEntries(res.pairs.map(p => [p.element_id, p.reason])));
                setAiSource(res.source);
                setNotice(res.source === "ai" ? null : "AI suggestions aren't available right now. Name matching was used instead.");
                return res;
            }),
        [suggestJob, columns, data, setDraft]
    );

    // Ask the AI once for a new mapping (not when a saved binding is being reused).
    useEffect(() => {
        if (!scan || autoSuggested.current || !draft || !store.consented) return;
        if (binding && masterId === scan.pageId) return;
        if (!scan.elements.length) return;
        autoSuggested.current = true;
        void suggest(scan);
    }, [scan, draft, binding, masterId, suggest, store.consented]);

    const setField = (el: ElementInfo, value: string) => draft && setDraft({ ...draft, fields: { ...draft.fields, [el.id]: value } });

    const save = () => {
        if (!scan || !draft || !data) return;
        const errors = validateMapping(draft, data.columns, scan.elements);
        setSaveErrors(errors);
        if (errors.length) return;
        void saveJob.run(async signal => {
            const next = toBinding(draft, scan.elements, data.source, settings.minRatio);
            const local = await sandbox.saveBinding(scan.pageId, next);
            if (store.docId) {
                await api
                    .put("/v1/bindings", { document_id: store.docId, page_id: scan.pageId, binding: next }, { signal })
                    .catch(() => setNotice("The mapping is saved in the document, but not on the server. Refresh still works in this document."));
            }
            if (!local.ok && !store.docId) throw new Error("save");
            store.setBinding(next, scan.pageId);
            await store.refreshDoc();
            store.go("generate");
            return true;
        });
    };

    const back = () => store.go("connect");

    if (!data) {
        return (
            <AppShell title="Map fields" onBack={back}>
                <Stepper current="map" />
                <EmptyState title="Load your data first" description="Upload a CSV or paste a published Google Sheet link on the first step." action={{ label: "Choose data", onClick: back }} />
            </AppShell>
        );
    }

    const mappedCount = draft ? Object.values(draft.fields).filter(Boolean).length : 0;

    return (
        <AppShell
            title="Map fields"
            onBack={back}
            onReconnect={() => scan && aiSource === "local" && void suggest(scan)}
            footer={
                scan?.elements.length && store.consented ? (
                    <Button variant="accent" className="full-width" disabled={!draft || saveJob.status === "running" || suggestJob.status === "running"} onClick={save}>
                        Save mapping
                    </Button>
                ) : undefined
            }
        >
            <Stepper current="map" />
            <ManifoldConsent>
                {scanning ? (
                    <div className="center">
                        <ProgressCircle indeterminate size="m" label="Reading the master page" />
                    </div>
                ) : null}
                {scanError ? <StatusBanner kind="error" message={scanError} onRetry={() => void doScan(masterId ?? undefined)} /> : null}
                {scan ? (
                    <div className="card">
                        <p className="card__title">
                            Master page: page {scan.pageNumber}
                            {scan.pageName ? ` · ${scan.pageName}` : ""}
                        </p>
                        <p className="muted small">
                            {plural(scan.elements.filter(e => e.kind === "text").length, "text box", "text boxes")} and {plural(scan.elements.filter(e => e.kind === "image").length, "image", "images")} found.
                            Manifold copies this page once per record and never changes it.
                        </p>
                        <Button
                            size="s"
                            variant="secondary"
                            treatment="outline"
                            onClick={async () => {
                                autoSuggested.current = false;
                                const result = await doScan();
                                if (result) setDraft(initialDraft(result));
                            }}
                        >
                            Use the current page instead
                        </Button>
                    </div>
                ) : null}
                {scan?.isGeneratedPage ? (
                    <StatusBanner kind="info" message="This page was made by Manifold. Open your master page in Adobe Express, then choose Use the current page instead." />
                ) : null}
                {scan && !scan.elements.length ? (
                    <EmptyState
                        title="No text or images on this page"
                        description="Add text boxes and images to your master page (for example product name, price and photo), then scan again."
                        action={{ label: "Scan again", onClick: () => void doScan(scan.pageId) }}
                    />
                ) : null}

                {suggestJob.status === "running" ? <JobProgress label="Suggesting a mapping..." progress={null} onCancel={suggestJob.cancel} /> : null}
                {suggestJob.status === "cancelled" ? <JobCancelledNote onDismiss={suggestJob.reset} /> : null}
                {suggestJob.status === "error" && suggestJob.error ? <StatusBanner kind="error" message={suggestJob.error} onDismiss={suggestJob.reset} /> : null}
                {notice ? <StatusBanner kind="info" message={notice} onDismiss={() => setNotice(null)} /> : null}

                {scan && draft && scan.elements.length ? (
                    <>
                        <Section
                            title={`Elements (${mappedCount} of ${scan.elements.length} change per page)`}
                            aside={
                                <Button size="s" variant="secondary" treatment="outline" disabled={suggestJob.status === "running"} onClick={() => void suggest(scan)}>
                                    Suggest again
                                </Button>
                            }
                        >
                            {aiSource === "ai" ? <AiNotice compact /> : null}
                            <p className="muted small">
                                Check each pair. Choose “Keep unchanged” for anything that should stay the same on every page. Use Show to
                                see an element on the page, or select one on the page and choose Find selected.
                            </p>
                            <div className="row">
                                <Button size="s" variant="secondary" treatment="outline" onClick={() => void findSelected()}>
                                    Find selected
                                </Button>
                                {scan.elements.some(e => e.kind === "image" && draft.fields[e.id]) ? (
                                    <Button size="s" variant="secondary" treatment="outline" onClick={keepImagesUnchanged}>
                                        Keep all images unchanged
                                    </Button>
                                ) : null}
                            </div>
                            {findNote ? <StatusBanner kind="info" message={findNote} onDismiss={() => setFindNote(null)} /> : null}
                            <ul className="maplist">
                                {scan.elements.map(el => {
                                    const value = draft.fields[el.id] ?? "";
                                    const options = el.kind === "image" ? [...columns].sort((a, b) => Number(isImageColumn(b)) - Number(isImageColumn(a))) : columns;
                                    const thumb = thumbs[el.id];
                                    return (
                                        <li
                                            key={el.id}
                                            ref={node => {
                                                rowRefs.current[el.id] = node;
                                            }}
                                            className={`mapitem${value ? " is-mapped" : " is-kept"}${highlight === el.id ? " is-highlighted" : ""}`}
                                        >
                                            <div className="mapitem__head">
                                                {el.kind === "image" ? (
                                                    <button
                                                        type="button"
                                                        className="mapitem__thumb"
                                                        onClick={() => void showOnPage(el)}
                                                        aria-label={`Show ${el.name} on the page`}
                                                        title="Show on the page"
                                                    >
                                                        {thumb ? <img src={thumb} alt="" draggable={false} /> : <span aria-hidden="true">{el.name.replace("Image ", "")}</span>}
                                                    </button>
                                                ) : null}
                                                <span className="mapitem__label">
                                                    <span className="mapitem__kind">
                                                        {el.name}
                                                        {el.where && el.kind === "text" ? <span className="muted"> · {el.where}</span> : null}
                                                    </span>
                                                    <span className="mapitem__preview muted" title={el.preview}>
                                                        {el.preview}
                                                    </span>
                                                </span>
                                                <ActionButton quiet size="s" onClick={() => void showOnPage(el)} label={`Show ${el.name} on the page`}>
                                                    Show
                                                </ActionButton>
                                            </div>
                                            <label className="visually-hidden" htmlFor={`map-${el.id}`}>
                                                Column for {el.name}
                                            </label>
                                            <select id={`map-${el.id}`} className="select" value={value} onChange={e => setField(el, e.target.value)}>
                                                <option value="">Keep unchanged (same on every page)</option>
                                                {el.tokens.length ? <option value={TOKENS_COLUMN}>Fill {el.tokens.map(t => `{{${t}}}`).join(", ")} from matching columns</option> : null}
                                                {options.map(c => (
                                                    <option key={c.name} value={c.name}>
                                                        {c.name}
                                                        {c.samples[0] ? ` (e.g. ${c.samples[0].slice(0, 24)})` : ""}
                                                    </option>
                                                ))}
                                            </select>
                                            {!value ? <span className="mapitem__why">Kept as on the master page.</span> : null}
                                            {el.issue ? <span className="mapitem__why">{el.issue}</span> : null}
                                            {reasons[el.id] && value && value !== TOKENS_COLUMN ? <span className="mapitem__why">AI: {reasons[el.id]}</span> : null}
                                        </li>
                                    );
                                })}
                            </ul>
                        </Section>
                        <Section title="Pages">
                            <Field label="Name each page from" htmlFor="name-col">
                                <select id="name-col" className="select" value={draft.nameCol} onChange={e => setDraft({ ...draft, nameCol: e.target.value })}>
                                    <option value="">Record number</option>
                                    {data.columns.map(c => (
                                        <option key={c} value={c}>
                                            {c}
                                        </option>
                                    ))}
                                </select>
                            </Field>
                            <Field label="Match records on Refresh by" htmlFor="key-col" hint="Pick a column with a unique value per row (an ID or name). Row number works if the order never changes.">
                                <select id="key-col" className="select" value={draft.keyCol} onChange={e => setDraft({ ...draft, keyCol: e.target.value })}>
                                    <option value="">Row number</option>
                                    {data.columns.map(c => (
                                        <option key={c} value={c}>
                                            {c}
                                        </option>
                                    ))}
                                </select>
                            </Field>
                        </Section>
                    </>
                ) : null}
                {saveErrors.map(e => (
                    <StatusBanner key={e} kind="error" message={e} />
                ))}
                {saveJob.status === "running" ? <JobProgress label="Saving the mapping..." progress={null} onCancel={saveJob.cancel} /> : null}
                {saveJob.status === "error" ? <StatusBanner kind="error" message="The mapping couldn't be saved. Please try again." onRetry={save} onDismiss={saveJob.reset} /> : null}
            </ManifoldConsent>
        </AppShell>
    );
}
