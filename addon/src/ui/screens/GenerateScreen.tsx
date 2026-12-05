import { Button } from "@swc-react/button";
import React, { useEffect, useMemo, useState } from "react";
import { PAGE_LIMIT } from "../../models/DocumentSandboxApi";
import { normalizeHex } from "../../models/color";
import { normalizeMinRatio } from "../../models/fit";
import { Chips, Field, ManifoldConsent, Section, Stepper } from "../components/parts";
import { api, ApiError, errorMessage } from "../lib/api";
import { bindingSummary } from "../lib/mapping";
import { generate, PageLimitError, runRecords } from "../lib/pipeline";
import { pagesLeft, planBatch } from "../lib/records";
import { useAddOn } from "../lib/sdk";
import { useJob } from "../lib/useJob";
import { AiNotice, AppShell, EmptyState, JobProgress, StatusBanner } from "../shared";
import { useStore, type ReviewRow, type Run } from "../state";

/** Brand rules form. Adobe Express brand kits can't be read by add-ons, so rules are entered here. */
function BrandRules() {
    const store = useStore();
    const { brand, setBrand } = store;
    const [color, setColor] = useState("");
    const [font, setFont] = useState("");
    const [message, setMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);
    const [saving, setSaving] = useState(false);

    const addColor = () => {
        const hex = normalizeHex(color);
        if (!hex) return setMessage({ kind: "error", text: "Enter a colour as a hex value, for example #4B3FD0." });
        if (!brand.colors.includes(hex) && brand.colors.length < 24) setBrand({ ...brand, colors: [...brand.colors, hex] });
        setColor("");
        setMessage(null);
    };
    const addFont = () => {
        const name = font.trim();
        if (!/^[A-Za-z0-9._+-]{1,80}$/.test(name)) return setMessage({ kind: "error", text: "Enter a PostScript font name, for example SourceSans3-Bold (no spaces)." });
        if (!brand.fonts.includes(name) && brand.fonts.length < 24) setBrand({ ...brand, fonts: [...brand.fonts, name] });
        setFont("");
        setMessage(null);
    };
    const save = async () => {
        setSaving(true);
        try {
            const res = await api.put<{ colors: string[]; fonts: string[]; min_font_size: number | null }>("/v1/brand", {
                colors: brand.colors,
                fonts: brand.fonts,
                min_font_size: brand.minFontSize
            });
            setBrand({ colors: res.colors, fonts: res.fonts, minFontSize: res.min_font_size });
            setMessage({ kind: "success", text: "Brand rules saved." });
        } catch (e) {
            setMessage({ kind: "error", text: errorMessage(e) });
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="stack">
            <p className="muted small">Adobe Express brand kits can't be read by add-ons, so you define the rules here. They're checked on every generated page.</p>
            <Field label="Allowed colours (hex)" htmlFor="brand-color">
                <div className="row">
                    <input id="brand-color" className="input grow" value={color} placeholder="#4B3FD0" onChange={e => setColor(e.target.value)} onKeyDown={e => e.key === "Enter" && addColor()} />
                    <Button size="s" variant="secondary" onClick={addColor}>
                        Add
                    </Button>
                </div>
            </Field>
            <Chips items={brand.colors} swatch onRemove={c => setBrand({ ...brand, colors: brand.colors.filter(x => x !== c) })} />
            <Field label="Allowed fonts (PostScript names)" htmlFor="brand-font">
                <div className="row">
                    <input id="brand-font" className="input grow" value={font} placeholder="SourceSans3-Regular" onChange={e => setFont(e.target.value)} onKeyDown={e => e.key === "Enter" && addFont()} />
                    <Button size="s" variant="secondary" onClick={addFont}>
                        Add
                    </Button>
                </div>
            </Field>
            <Chips items={brand.fonts} onRemove={f => setBrand({ ...brand, fonts: brand.fonts.filter(x => x !== f) })} />
            <Field label="Minimum font size (pt, optional)" htmlFor="brand-min">
                <input
                    id="brand-min"
                    className="input input--short"
                    type="number"
                    min={1}
                    max={400}
                    value={brand.minFontSize ?? ""}
                    onChange={e => setBrand({ ...brand, minFontSize: e.target.value ? Math.max(1, Math.min(400, Number(e.target.value))) : null })}
                />
            </Field>
            <Button size="s" variant="secondary" treatment="outline" disabled={saving} onClick={save}>
                Save brand rules
            </Button>
            {message ? <StatusBanner kind={message.kind} message={message.text} onDismiss={() => setMessage(null)} /> : null}
        </div>
    );
}

/** Step 3: fitting and brand settings, the 99-page plan, then generation with progress and Cancel. */
export function GenerateScreen() {
    const { sandbox } = useAddOn();
    const store = useStore();
    const { binding, masterId, data, scan, settings, setSettings, doc, brand } = store;
    const total = data?.rows.length ?? 0;
    const pageCount = doc?.pageCount ?? 1;
    const [from, setFrom] = useState(1);
    const [to, setTo] = useState(total);
    const [stopped, setStopped] = useState<string | null>(null);
    const job = useJob<ReviewRow[]>();
    const [label, setLabel] = useState("Creating pages...");

    useEffect(() => {
        void store.refreshDoc();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useEffect(() => setTo(total), [total]);

    const plan = useMemo(() => planBatch(total, pageCount, from, to), [total, pageCount, from, to]);
    const back = () => store.go("map");

    if (!binding || !masterId || !data || !scan) {
        return (
            <AppShell title="Generate" onBack={back}>
                <Stepper current="generate" />
                <EmptyState title="Map your fields first" description="Connect your data and save a mapping, then come back here." action={{ label: "Go to mapping", onClick: back }} />
            </AppShell>
        );
    }

    const start = () => {
        setStopped(null);
        const existing = doc?.generated ?? [];
        const taken = new Set(existing.map(g => g.name.toLowerCase()));
        const afterPageId = existing[existing.length - 1]?.pageId;
        void job.run(async (signal, setProgress) => {
            const collected: ReviewRow[] = [];
            const keepPrevious = store.rows.filter(r => existing.some(g => g.pageId === r.pageId));
            try {
                const rows = await generate(
                    {
                        sandbox,
                        binding,
                        masterId,
                        elements: scan.elements,
                        data,
                        minRatio: settings.minRatio,
                        aiShorten: settings.aiShorten,
                        brand: settings.brandCheck ? brand : null,
                        // Records that already have a page (for example after an error and Retry) are
                        // skipped, so Generate resumes instead of duplicating pages. Refresh updates them.
                        skipKeys: new Set(existing.map(g => g.key)),
                        signal,
                        onProgress: (value, text) => {
                            setProgress(value);
                            setLabel(text);
                        },
                        onRows: rows => {
                            collected.splice(0, collected.length, ...rows);
                            store.setRows([...keepPrevious, ...rows]);
                        }
                    },
                    plan.from,
                    plan.to,
                    afterPageId,
                    taken
                );
                setProgress(0.97);
                if (store.docId) {
                    const all = [...keepPrevious, ...rows];
                    const res = await api
                        .post<{ run_id: string; created_at: string }>(
                            "/v1/runs",
                            { document_id: store.docId, page_id: masterId, source_name: data.source.name, records: runRecords(all) },
                            { signal }
                        )
                        .catch(() => null);
                    if (res) {
                        const run: Run = {
                            run_id: res.run_id,
                            document_id: store.docId,
                            page_id: masterId,
                            source_name: data.source.name,
                            created_at: res.created_at,
                            updated_at: res.created_at,
                            records: runRecords(all)
                        };
                        store.setRun(run);
                    }
                }
                await store.refreshDoc();
                store.go("review");
                return rows;
            } catch (error) {
                await store.refreshDoc();
                if (error instanceof PageLimitError) {
                    setStopped(`The document is full after ${collected.length} new pages. Continue in a new document (see below).`);
                    return collected;
                }
                if (error instanceof ApiError && error.kind === "aborted") {
                    setStopped(`Stopped after ${collected.length} ${collected.length === 1 ? "page" : "pages"}. Pages already created stay in your document.`);
                }
                throw error;
            }
        });
    };

    const left = pagesLeft(pageCount);
    const minPercent = Math.round(settings.minRatio * 100);

    return (
        <AppShell
            title="Generate"
            onBack={job.status === "running" ? undefined : back}
            footer={
                job.status === "running" || !store.consented ? undefined : (
                    <Button variant="accent" className="full-width" disabled={left === 0 || plan.to < plan.from || total === 0} onClick={start}>
                        {plan.to >= plan.from ? `Generate records ${plan.from}–${plan.to}` : "Generate"}
                    </Button>
                )
            }
        >
            <Stepper current="generate" />
            <ManifoldConsent>
                <div className="card card--bound">
                    <p className="card__title">{bindingSummary(binding)}</p>
                    <p className="muted small">
                        {total} {total === 1 ? "record" : "records"} in {data.source.name}. This document has {pageCount} of {PAGE_LIMIT} pages, so {left} more fit.
                    </p>
                </div>

                {!plan.fitsAll && left > 0 ? (
                    <StatusBanner
                        kind="info"
                        message={`An Adobe Express document holds up to ${PAGE_LIMIT} pages. Generate records ${plan.from}–${plan.to} now. To continue, duplicate the master page into a new document, open Manifold there and generate records ${plan.to + 1}–${Math.min(to, total)}.`}
                    />
                ) : null}
                {left === 0 ? (
                    <StatusBanner kind="error" message={`This document already has ${PAGE_LIMIT} pages. Duplicate the master page into a new document and continue there.`} />
                ) : null}

                <Section title="Records">
                    <div className="row">
                        <Field label="From" htmlFor="from">
                            <input id="from" className="input input--short" type="number" min={1} max={total} value={from} onChange={e => setFrom(Math.max(1, Number(e.target.value) || 1))} />
                        </Field>
                        <Field label="To" htmlFor="to">
                            <input id="to" className="input input--short" type="number" min={1} max={total} value={to} onChange={e => setTo(Math.min(total, Number(e.target.value) || total))} />
                        </Field>
                    </div>
                </Section>

                <Section title="Copy fitting">
                    <Field label="Smallest font size (% of the original)" htmlFor="min-ratio" hint="Long text shrinks down to this size before anything else happens.">
                        <input
                            id="min-ratio"
                            className="input input--short"
                            type="number"
                            min={50}
                            max={100}
                            step={5}
                            value={minPercent}
                            onChange={e => setSettings({ ...settings, minRatio: normalizeMinRatio(Number(e.target.value)) })}
                        />
                    </Field>
                    <label className="check">
                        <input type="checkbox" checked={settings.aiShorten} onChange={e => setSettings({ ...settings, aiShorten: e.target.checked })} />
                        <span>If text still doesn't fit, ask AI for a shorter version. Otherwise the page is flagged.</span>
                    </label>
                    {settings.aiShorten ? <AiNotice compact /> : null}
                </Section>

                <Section title="Brand rules">
                    <label className="check">
                        <input type="checkbox" checked={settings.brandCheck} onChange={e => setSettings({ ...settings, brandCheck: e.target.checked })} />
                        <span>Check generated pages against these rules</span>
                    </label>
                    <BrandRules />
                </Section>

                {job.status === "running" ? <JobProgress label={label} progress={job.progress} onCancel={job.cancel} /> : null}
                {stopped ? (
                    <StatusBanner kind="info" message={stopped} onRetry={store.rows.length ? () => store.go("review") : undefined} retryLabel="Review pages" onDismiss={() => setStopped(null)} />
                ) : null}
                {job.status === "error" && job.error ? <StatusBanner kind="error" message={job.error} onRetry={start} onDismiss={job.reset} /> : null}
            </ManifoldConsent>
        </AppShell>
    );
}
