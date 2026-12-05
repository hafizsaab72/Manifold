import { Button } from "@swc-react/button";
import React, { useMemo, useRef, useState } from "react";
import type { RecordStatus } from "../../models/DocumentSandboxApi";
import { StatusBadge, Section, Stepper, ManifoldConsent } from "../components/parts";
import { api, ApiError } from "../lib/api";
import { parseCsv, readTextFile, tableFromMatrix, type DataTable } from "../lib/csv";
import { exportPages, ExportBlockedError, type ExportFormat } from "../lib/exporter";
import { validateMapping, fromBinding } from "../lib/mapping";
import { brandPass, refresh, refreshMessage, runRecords } from "../lib/pipeline";
import { pagesLeft, type PriorRecord } from "../lib/records";
import { SAMPLE_REF, SAMPLE_REFRESH_CSV } from "../lib/sample";
import { useAddOn } from "../lib/sdk";
import { useJob } from "../lib/useJob";
import { AiNotice, AppShell, EmptyState, JobCancelledNote, JobProgress, StatusBanner } from "../shared";
import { rowsFromDoc, useStore, type ReviewRow, type Run } from "../state";

const ORDER: RecordStatus[] = ["ok", "fitted", "shortened", "flagged"];
const LABELS: Record<RecordStatus, string> = { ok: "OK", fitted: "Fitted", shortened: "Shortened", flagged: "Flagged" };

/** Step 4: review list, Export all, Refresh. */
export function ReviewScreen() {
    const { sdk, sandbox } = useAddOn();
    const store = useStore();
    const { rows, setRows, binding, masterId, brand } = store;
    const [format, setFormat] = useState<ExportFormat>("png");
    const [focus, setFocus] = useState<{ pageId: string; message: string } | null>(null);
    const [filter, setFilter] = useState<RecordStatus | "all">("all");
    const [notice, setNotice] = useState<{ kind: "success" | "info" | "error"; text: string } | null>(null);
    const exportJob = useJob<number>();
    const refreshJob = useJob<string>();
    const fixJob = useJob<number>();
    const [exportLabel, setExportLabel] = useState("Preparing pages...");
    const [refreshLabel, setRefreshLabel] = useState("Reading your data...");
    const fileInput = useRef<HTMLInputElement>(null);

    const counts = useMemo(() => {
        const c: Record<RecordStatus, number> = { ok: 0, fitted: 0, shortened: 0, flagged: 0 };
        for (const r of rows) c[r.status] += 1;
        return c;
    }, [rows]);
    const shown = filter === "all" ? rows : rows.filter(r => r.status === filter);
    const hasColorIssues = rows.some(r => r.brand.some(b => b.kind === "text-color"));
    const back = () => store.go("generate");

    const jump = async (row: ReviewRow) => {
        const res = await sandbox.goToPage(row.pageId).catch(() => ({ ok: false }));
        setFocus({
            pageId: row.pageId,
            message: res.ok ? `Showing page ${row.pageNumber}.` : `Open page ${row.pageNumber} (“${row.pageName}”) from the Pages panel in Adobe Express.`
        });
    };

    const startExport = () =>
        exportJob.run(async (signal, setProgress) => {
            setProgress(0);
            setNotice(null);
            try {
                const n = await exportPages(
                    sdk,
                    rows.map(r => ({ id: r.pageId, name: r.pageName })),
                    format,
                    (done, total) => {
                        setProgress(done / total);
                        setExportLabel(`Rendering ${done} of ${total} pages...`);
                    },
                    signal
                );
                setNotice({ kind: "success", text: `Downloaded a zip with ${n} ${n === 1 ? "file" : "files"}.` });
                return n;
            } catch (error) {
                if (error instanceof ExportBlockedError) throw new ApiError("http", error.message, 403);
                if ((error as Error)?.name === "AbortError") throw new ApiError("aborted", "Cancelled.");
                throw error instanceof ApiError ? error : new ApiError("http", "Export didn't finish. Please try again.", 500);
            }
        });

    /** Re-reads the source behind the binding (or the given CSV) and updates changed pages only. */
    const startRefresh = (csvText?: string, csvName?: string) => {
        if (!binding || !masterId) return;
        setNotice(null);
        void refreshJob.run(async (signal, setProgress) => {
            const source = binding.source;
            let data: DataTable;
            setRefreshLabel("Reading your data...");
            if (csvText !== undefined) {
                data = parseCsv(csvText, { kind: "csv", name: csvName ?? source.name, ref: source.ref });
            } else if (source.kind === "sheet-link" && source.ref) {
                const res = await api.post<{ csv: string }>("/v1/sources/fetch", { url: source.ref }, { signal, timeoutMs: 45_000 });
                data = parseCsv(res.csv, source);
            } else if (source.kind === "google" && source.ref) {
                const ref = JSON.parse(source.ref) as { id: string; sheet: string };
                const res = await api.post<{ columns: string[]; rows: string[][] }>("/v1/sources/google/read", { spreadsheet: ref.id, sheet: ref.sheet }, { signal, timeoutMs: 45_000 });
                data = tableFromMatrix([res.columns, ...res.rows], source);
            } else if (source.kind === "hubspot" && source.ref) {
                const ref = JSON.parse(source.ref) as { object: string; properties: string[]; limit: number };
                const res = await api.post<{ columns: string[]; rows: string[][] }>("/v1/sources/hubspot/read", ref, { signal, timeoutMs: 60_000 });
                data = tableFromMatrix([res.columns, ...res.rows], source);
            } else {
                throw new ApiError("http", "Upload the updated CSV to refresh.", 400);
            }
            const scan = await sandbox.scanMaster(masterId);
            const problems = validateMapping(fromBinding(binding, scan.elements), data.columns, scan.elements);
            if (problems.length) throw new ApiError("http", `The new data doesn't match the saved mapping: ${problems[0]}`, 400);
            const doc = await store.refreshDoc();
            if (!doc) throw new ApiError("http", "Couldn't read this document. Please try again.", 500);
            const existing = rows.length ? rows : rowsFromDoc(doc, store.run);
            let prior: PriorRecord[] = store.run?.records ?? [];
            if (!prior.length) prior = doc.generated.map(g => ({ key: g.key, hash: g.hash, page_id: g.pageId }));
            const summary = await refresh(
                {
                    sandbox,
                    binding,
                    masterId,
                    elements: scan.elements,
                    data,
                    minRatio: store.settings.minRatio,
                    aiShorten: store.settings.aiShorten,
                    brand: store.settings.brandCheck ? brand : null,
                    signal,
                    onProgress: (value, text) => {
                        setProgress(value);
                        setRefreshLabel(text);
                    },
                    onRows: next => setRows(next)
                },
                prior,
                existing,
                pagesLeft(doc.pageCount)
            );
            store.setData(data);
            const records = runRecords(summary.rows);
            if (store.docId) {
                const saved = store.run
                    ? await api.patch<{ run_id: string; updated_at: string }>(`/v1/runs/${encodeURIComponent(store.run.run_id)}`, { records }, { signal }).catch(() => null)
                    : await api.post<{ run_id: string; created_at: string }>("/v1/runs", { document_id: store.docId, page_id: masterId, source_name: data.source.name, records }, { signal }).catch(() => null);
                if (saved) {
                    const now = new Date().toISOString();
                    const run: Run = {
                        run_id: saved.run_id,
                        document_id: store.docId,
                        page_id: masterId,
                        source_name: data.source.name,
                        created_at: store.run?.created_at ?? now,
                        updated_at: now,
                        records
                    };
                    store.setRun(run);
                }
            }
            await store.refreshDoc();
            const text = refreshMessage(summary);
            setNotice({ kind: "success", text: `Refresh done: ${text}.` });
            return text;
        });
    };

    const onFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        startRefresh(await readTextFile(file), file.name);
    };

    const fixColors = () =>
        fixJob.run(async () => {
            const ids = rows.filter(r => r.brand.some(b => b.kind === "text-color")).map(r => r.pageId);
            const res = await sandbox.fixTextColors(ids, brand.colors);
            const next = rows.map(r => ({ ...r, brand: [...r.brand] }));
            await brandPass({ sandbox, brand }, next.filter(r => ids.includes(r.pageId)));
            setRows(next);
            setNotice({ kind: "success", text: `Changed ${res.fixed} text ${res.fixed === 1 ? "colour" : "colours"} to the nearest brand colour.` });
            return res.fixed;
        });

    const busy = exportJob.status === "running" || refreshJob.status === "running" || fixJob.status === "running";
    const isCsv = binding?.source.kind === "csv";
    const isSample = binding?.source.ref === SAMPLE_REF;

    if (!rows.length) {
        return (
            <AppShell title="Review" onBack={back}>
                <Stepper current="review" />
                <EmptyState title="No generated pages yet" description="Generate pages from your master page, then review them here." action={{ label: "Go to Generate", onClick: back }} />
            </AppShell>
        );
    }

    return (
        <AppShell
            title="Review"
            onBack={busy ? undefined : back}
            footer={
                exportJob.status === "running" || !store.consented ? undefined : (
                    <Button variant="accent" className="full-width" disabled={busy} onClick={startExport}>
                        Export all ({rows.length})
                    </Button>
                )
            }
        >
            <Stepper current="review" />
            <ManifoldConsent>
                <div className="summary" role="group" aria-label="Status summary">
                    {ORDER.map(s => (
                        <button
                            type="button"
                            key={s}
                            className="summary__cell"
                            style={{ border: filter === s ? "2px solid var(--mf-indigo)" : "2px solid transparent", cursor: "pointer", color: "inherit", font: "inherit" }}
                            aria-pressed={filter === s}
                            onClick={() => setFilter(filter === s ? "all" : s)}
                        >
                            <span className="summary__num">{counts[s]}</span>
                            <span className="summary__label">{LABELS[s]}</span>
                        </button>
                    ))}
                </div>
                {counts.shortened ? <AiNotice compact /> : null}
                {notice ? <StatusBanner kind={notice.kind} message={notice.text} onDismiss={() => setNotice(null)} /> : null}

                <Section title={filter === "all" ? `${rows.length} generated pages` : `${shown.length} ${LABELS[filter].toLowerCase()}`}>
                    <ul className="review">
                        {shown.map(row => (
                            <li key={row.pageId}>
                                <button type="button" className="review-row" onClick={() => void jump(row)}>
                                    <span className="review-row__head">
                                        <StatusBadge status={row.status} />
                                        <span className="review-row__name">
                                            Page {row.pageNumber} · {row.pageName}
                                        </span>
                                    </span>
                                    {row.reasons.map(r => (
                                        <span key={r} className="review-row__reason">
                                            {r}
                                        </span>
                                    ))}
                                    {row.brand.map(b => (
                                        <span key={b.detail} className="review-row__reason">
                                            Brand: {b.detail}
                                        </span>
                                    ))}
                                    {focus?.pageId === row.pageId ? <span className="review-row__reason">{focus.message}</span> : null}
                                </button>
                            </li>
                        ))}
                    </ul>
                </Section>

                {hasColorIssues ? (
                    <Button size="s" variant="secondary" treatment="outline" disabled={busy || !brand.colors.length} onClick={() => void fixColors()}>
                        Fix text colours to nearest brand colour
                    </Button>
                ) : null}

                <Section title="Export">
                    <div className="row">
                        <span className="muted small">Format</span>
                        <div className="segmented" role="group" aria-label="Export format">
                            <button type="button" aria-pressed={format === "png"} onClick={() => setFormat("png")}>
                                PNG
                            </button>
                            <button type="button" aria-pressed={format === "pdf"} onClick={() => setFormat("pdf")}>
                                PDF
                            </button>
                        </div>
                    </div>
                    <p className="muted small">All generated pages are downloaded as one zip file.</p>
                    {exportJob.status === "running" ? <JobProgress label={exportLabel} progress={exportJob.progress} onCancel={exportJob.cancel} /> : null}
                    {exportJob.status === "cancelled" ? <JobCancelledNote onDismiss={exportJob.reset} message="Export cancelled. No zip was downloaded." /> : null}
                    {exportJob.status === "error" && exportJob.error ? <StatusBanner kind="error" message={exportJob.error} onRetry={startExport} onDismiss={exportJob.reset} /> : null}
                </Section>

                <Section title="Refresh">
                    <p className="muted small">
                        Reload {binding?.source.name ?? "your data"} and update only the pages whose data changed. Manifold can only refresh while this document is open.
                    </p>
                    <input ref={fileInput} type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" className="visually-hidden" onChange={onFile} tabIndex={-1} aria-hidden="true" />
                    <div className="row">
                        {isCsv ? (
                            <Button size="s" variant="secondary" disabled={busy} onClick={() => fileInput.current?.click()}>
                                Refresh from CSV
                            </Button>
                        ) : (
                            <Button size="s" variant="secondary" disabled={busy || !binding} onClick={() => startRefresh()}>
                                Refresh
                            </Button>
                        )}
                        {isSample ? (
                            <Button size="s" variant="secondary" treatment="outline" disabled={busy} onClick={() => startRefresh(SAMPLE_REFRESH_CSV, "sample-data-refresh.csv")}>
                                Refresh with updated sample
                            </Button>
                        ) : null}
                    </div>
                    {refreshJob.status === "running" ? <JobProgress label={refreshLabel} progress={refreshJob.progress} onCancel={refreshJob.cancel} /> : null}
                    {refreshJob.status === "cancelled" ? <JobCancelledNote onDismiss={refreshJob.reset} message="Refresh cancelled. Pages updated before you cancelled keep their new content; run Refresh again to finish." /> : null}
                    {refreshJob.status === "error" && refreshJob.error ? <StatusBanner kind="error" message={refreshJob.error} onDismiss={refreshJob.reset} /> : null}
                </Section>
                <p className="muted small">
                    Tip: to remove pages, delete them in Adobe Express. Manifold never deletes pages.
                </p>
            </ManifoldConsent>
        </AppShell>
    );
}

