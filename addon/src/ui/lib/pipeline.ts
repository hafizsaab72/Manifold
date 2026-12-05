import type {
    Binding,
    BrandIssue,
    BrandProfile,
    DocumentSandboxApi,
    ElementInfo,
    ImageFill,
    OverflowItem,
    RecordResult
} from "../../models/DocumentSandboxApi";
import type { ReviewRow, RunRecord } from "../state";
import { api, ApiError } from "./api";
import type { DataTable } from "./csv";
import { createImageLoader } from "./images";
import { buildFills, diffRecords, pageNameFor, recordMeta, usedColumns, type ImageJob, type PriorRecord } from "./records";

// Generation, copy fitting, brand checks and refresh, driven one record per sandbox call so each
// synchronous block in the document stays short (Large Document Support).

export interface PipelineContext {
    sandbox: DocumentSandboxApi;
    binding: Binding;
    masterId: string;
    elements: ElementInfo[];
    data: DataTable;
    minRatio: number;
    aiShorten: boolean;
    brand: BrandProfile | null;
    /** Record keys that already have a generated page (resume after an error instead of duplicating). */
    skipKeys?: ReadonlySet<string>;
    signal: AbortSignal;
    /** 0..1 */
    onProgress: (value: number, label: string) => void;
    /** Called as rows change, so a cancelled run still shows what was made. */
    onRows: (rows: ReviewRow[]) => void;
}

export class PageLimitError extends Error {}

const SHORTEN_BATCH = 40;

function aborted(signal: AbortSignal) {
    if (signal.aborted) throw new ApiError("aborted", "Cancelled.");
}

function reasonFor(result: RecordResult): string[] {
    const reasons = [...result.notes];
    if (result.status === "fitted") reasons.unshift("Text was made smaller to fit.");
    return reasons;
}

/** Short, safe text for an unexpected error, shown in review reasons. */
function errorDetail(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return message.replace(/\s+/g, " ").trim().slice(0, 120) || "unknown error";
}

async function loadImages(jobs: ImageJob[], load: ReturnType<typeof createImageLoader>, signal: AbortSignal): Promise<ImageFill[]> {
    return Promise.all(
        jobs.map(async job => {
            const image = await load(job.url, signal);
            return { el: job.el, i: job.i, blob: image.blob, error: image.error };
        })
    );
}

function toRow(result: RecordResult, n: number, key: string, hash: string): ReviewRow {
    return {
        pageId: result.pageId,
        pageName: result.pageName,
        pageNumber: result.pageNumber,
        n,
        key,
        hash,
        status: result.status,
        fitStatus: result.status,
        reasons: reasonFor(result),
        brand: []
    };
}

/** Shortens overflowing text with AI (one request per batch), then puts it back on the pages. */
async function shortenAndApply(ctx: PipelineContext, overflow: Map<string, OverflowItem[]>, rows: ReviewRow[]): Promise<void> {
    const entries = [...overflow.entries()].filter(([, items]) => items.length);
    if (!entries.length) return;
    const mark = (pageId: string, reason: string) => {
        const row = rows.find(r => r.pageId === pageId);
        if (row) {
            row.status = "flagged";
            row.fitStatus = "flagged";
            if (!row.reasons.includes(reason)) row.reasons.push(reason);
        }
    };
    if (!ctx.aiShorten) {
        for (const [pageId] of entries) mark(pageId, "Text is still too long at the minimum size.");
        return;
    }
    // Up to two rounds: if the first shortened text still overflows (line breaks make the budget a
    // guess), ask again with a tighter budget measured on the shortened text.
    let pending = entries.flatMap(([pageId, items]) => items.map(item => ({ pageId, item })));
    for (let round = 0; round < 2 && pending.length; round++) {
        const next: { pageId: string; item: OverflowItem }[] = [];
        for (let start = 0; start < pending.length; start += SHORTEN_BATCH) {
            aborted(ctx.signal);
            const batch = pending.slice(start, start + SHORTEN_BATCH);
            ctx.onProgress(0.8 + (0.1 * start) / pending.length, "Asking AI for shorter text...");
            let shortened: { id: string; text: string; fits: boolean }[] = [];
            try {
                const res = await api.post<{ items: { id: string; text: string; fits: boolean }[] }>(
                    "/v1/copy/shorten",
                    {
                        items: batch.map((b, i) => ({
                            id: String(start + i),
                            text: b.item.text,
                            max_chars: Math.max(4, round ? Math.floor(b.item.maxChars * 0.85) : b.item.maxChars),
                            field: null
                        }))
                    },
                    { signal: ctx.signal, timeoutMs: 120_000 }
                );
                shortened = res.items;
            } catch (error) {
                if (error instanceof ApiError && error.kind === "aborted") throw error;
                const message = error instanceof ApiError ? error.message : "Shortening failed.";
                for (const b of batch) mark(b.pageId, `Text is still too long. AI shortening didn't run: ${message}`);
                continue;
            }
            const byPage = new Map<string, { el: string; i: number; text: string }[]>();
            batch.forEach((b, i) => {
                const s = shortened.find(x => x.id === String(start + i));
                if (!s) return;
                const list = byPage.get(b.pageId) ?? [];
                list.push({ el: b.item.el, i: b.item.i, text: s.text });
                byPage.set(b.pageId, list);
            });
            for (const [pageId, items] of byPage) {
                aborted(ctx.signal);
                let result: Awaited<ReturnType<typeof ctx.sandbox.applyShortened>>;
                try {
                    result = await ctx.sandbox.applyShortened(pageId, items, ctx.minRatio);
                } catch (error) {
                    // One page failing must not stop the whole run: flag it with the reason.
                    console.error("[Manifold] applyShortened failed", error);
                    mark(pageId, `The shorter text couldn't be applied (${errorDetail(error)}). Edit it on the page.`);
                    continue;
                }
                const row = rows.find(r => r.pageId === pageId);
                if (!row) continue;
                if (result.status === "shortened") {
                    row.status = "shortened";
                    row.fitStatus = "shortened";
                    row.reasons = ["AI shortened the text to fit.", `New text: "${items[0].text}"`];
                } else if (round === 0 && result.overflow.length && !result.notes.length) {
                    next.push(...result.overflow.map(item => ({ pageId, item })));
                } else {
                    row.status = "flagged";
                    row.fitStatus = "flagged";
                    row.reasons = ["Text is still too long after shortening. Edit it on the page.", ...result.notes];
                }
            }
            ctx.onRows([...rows]);
        }
        pending = next;
    }
}

/** Checks pages against the brand rules and flags the ones with issues. */
export async function brandPass(ctx: Pick<PipelineContext, "sandbox" | "brand">, rows: ReviewRow[]): Promise<void> {
    const brand = ctx.brand;
    if (!brand || (!brand.colors.length && !brand.fonts.length && !brand.minFontSize) || !rows.length) return;
    let reports: Awaited<ReturnType<typeof ctx.sandbox.checkBrand>>;
    try {
        reports = await ctx.sandbox.checkBrand(
            rows.map(r => r.pageId),
            brand
        );
    } catch (error) {
        console.error("[Manifold] brand check failed", error);
        for (const row of rows) {
            const reason = `The brand check couldn't run (${errorDetail(error)}).`;
            if (!row.reasons.includes(reason)) row.reasons.push(reason);
        }
        return;
    }
    for (const report of reports) {
        const row = rows.find(r => r.pageId === report.pageId);
        if (!row) continue;
        row.brand = report.issues;
        row.status = report.issues.length ? "flagged" : (row.fitStatus ?? row.status);
    }
}

const BRAND_REASON: Record<BrandIssue["kind"], string> = {
    "text-color": "Brand: a text colour isn't one of the brand colours.",
    font: "Brand: a font isn't one of the brand fonts.",
    "font-size": "Brand: some text is smaller than the minimum size.",
    "shape-color": "Brand: a shape colour isn't one of the brand colours."
};

/**
 * The short note kept with a run record on the backend. It must never carry record content, so
 * quoted text (shortened copy, text previews) is removed and brand issues use a fixed sentence.
 */
export function persistedReason(row: Pick<ReviewRow, "reasons" | "brand">): string | null {
    const first = row.reasons[0] ?? (row.brand.length ? BRAND_REASON[row.brand[0].kind] : null);
    if (!first) return null;
    const clean = first.replace(/"[^"]*"?/g, "").replace(/[“”][^“”]*[“”]?/g, "").replace(/\s+/g, " ").replace(/\s+([.:,])/g, "$1").trim();
    return clean ? clean.slice(0, 300) : null;
}

export function runRecords(rows: ReviewRow[]): RunRecord[] {
    return rows.map(r => ({
        key: r.key,
        hash: r.hash,
        page_id: r.pageId,
        status: r.status,
        reason: persistedReason(r)
    }));
}

/** Generates records from..to (1-based, inclusive). Returns the rows made. */
export async function generate(ctx: PipelineContext, from: number, to: number, afterPageId: string | undefined, takenNames: Set<string>): Promise<ReviewRow[]> {
    const { binding, data, elements, sandbox, signal } = ctx;
    const used = usedColumns(binding, elements, data.columns);
    const load = createImageLoader();
    const rows: ReviewRow[] = [];
    const overflow = new Map<string, OverflowItem[]>();
    let last = afterPageId;
    const total = to - from + 1;
    for (let index = from - 1; index < to; index++) {
        aborted(signal);
        const done = index - (from - 1);
        ctx.onProgress((0.8 * done) / total, `Creating page ${done + 1} of ${total}...`);
        const row = data.rows[index];
        const meta = recordMeta(row, index, binding, used);
        if (ctx.skipKeys?.has(meta.k)) continue;
        const fills = buildFills(row, binding, elements);
        const images = await loadImages(fills.images, load, signal);
        aborted(signal);
        const result = await sandbox.generateRecord({
            masterId: ctx.masterId,
            afterPageId: last,
            pageName: pageNameFor(row, binding.nameCol, index, takenNames),
            meta,
            texts: fills.texts,
            images,
            minRatio: ctx.minRatio
        });
        if (!result.ok) {
            if (result.reason === "page-limit") throw new PageLimitError("This document is full (99 pages).");
            if (result.reason === "cancelled") throw new ApiError("aborted", "Cancelled.");
            if (result.reason === "master-missing") throw new Error("The master page is missing. Go back and choose it again.");
            continue;
        }
        last = result.pageId;
        rows.push(toRow(result, index + 1, meta.k, meta.h));
        if (result.overflow.length) overflow.set(result.pageId, result.overflow);
        ctx.onRows([...rows]);
    }
    await shortenAndApply(ctx, overflow, rows);
    aborted(signal);
    ctx.onProgress(0.92, "Checking brand rules...");
    await brandPass(ctx, rows);
    ctx.onRows([...rows]);
    return rows;
}

export interface RefreshSummary {
    updated: number;
    unchanged: number;
    added: number;
    removed: number;
    skipped: number;
    rows: ReviewRow[];
}

/** Re-reads data, updates only changed pages in place, adds new records if there is room. */
export async function refresh(
    ctx: PipelineContext,
    prior: PriorRecord[],
    existing: ReviewRow[],
    pagesLeftNow: number
): Promise<RefreshSummary> {
    const { binding, data, elements, sandbox, signal } = ctx;
    const used = usedColumns(binding, elements, data.columns);
    const metas = data.rows.map((row, index) => recordMeta(row, index, binding, used));
    const live = new Set(existing.map(r => r.pageId));
    const diff = diffRecords(
        prior,
        metas.map(m => ({ key: m.k, hash: m.h })),
        live
    );
    const load = createImageLoader();
    const rows = existing.map(r => ({ ...r, reasons: [...r.reasons], brand: r.brand }));
    const overflow = new Map<string, OverflowItem[]>();
    const touched: ReviewRow[] = [];
    const work = diff.changed.length + Math.min(diff.added.length, pagesLeftNow);
    let done = 0;
    const taken = new Set(rows.map(r => r.pageName.toLowerCase()));
    for (const change of diff.changed) {
        aborted(signal);
        ctx.onProgress((0.8 * done) / Math.max(1, work), `Updating page ${done + 1} of ${work}...`);
        const row = data.rows[change.index];
        const fills = buildFills(row, binding, elements);
        const images = await loadImages(fills.images, load, signal);
        const current = rows.find(r => r.pageId === change.pageId);
        if (current) taken.delete(current.pageName.toLowerCase());
        const result = await sandbox.updateRecord({
            pageId: change.pageId,
            pageName: pageNameFor(row, binding.nameCol, change.index, taken),
            meta: metas[change.index],
            texts: fills.texts,
            images,
            minRatio: ctx.minRatio
        });
        done += 1;
        if (!result.ok) continue;
        const updated = toRow(result, change.index + 1, metas[change.index].k, metas[change.index].h);
        updated.reasons.unshift("Updated from new data.");
        const at = rows.findIndex(r => r.pageId === change.pageId);
        if (at >= 0) rows[at] = updated;
        touched.push(updated);
        if (result.overflow.length) overflow.set(result.pageId, result.overflow);
        ctx.onRows([...rows]);
    }
    let added = 0;
    let last = rows[rows.length - 1]?.pageId;
    for (const index of diff.added.slice(0, pagesLeftNow)) {
        aborted(signal);
        ctx.onProgress((0.8 * done) / Math.max(1, work), `Adding page ${done + 1} of ${work}...`);
        const row = data.rows[index];
        const fills = buildFills(row, binding, elements);
        const images = await loadImages(fills.images, load, signal);
        const result = await sandbox.generateRecord({
            masterId: ctx.masterId,
            afterPageId: last,
            pageName: pageNameFor(row, binding.nameCol, index, taken),
            meta: metas[index],
            texts: fills.texts,
            images,
            minRatio: ctx.minRatio
        });
        done += 1;
        if (!result.ok) break;
        last = result.pageId;
        added += 1;
        const newRow = toRow(result, index + 1, metas[index].k, metas[index].h);
        newRow.reasons.unshift("New record.");
        rows.push(newRow);
        touched.push(newRow);
        if (result.overflow.length) overflow.set(result.pageId, result.overflow);
        ctx.onRows([...rows]);
    }
    await shortenAndApply(ctx, overflow, rows);
    aborted(signal);
    await brandPass(ctx, touched);
    ctx.onRows([...rows]);
    return {
        updated: diff.changed.length,
        unchanged: diff.unchanged.length,
        added,
        removed: diff.removed.length,
        skipped: diff.added.length - added,
        rows
    };
}

/** "3 updated, 9 unchanged" (+ added / no longer in data / skipped). */
export function refreshMessage(s: Omit<RefreshSummary, "rows">): string {
    const parts = [`${s.updated} updated`, `${s.unchanged} unchanged`];
    if (s.added) parts.push(`${s.added} added`);
    if (s.removed) parts.push(`${s.removed} no longer in the data (pages kept)`);
    if (s.skipped) parts.push(`${s.skipped} new not added (document full)`);
    return parts.join(", ");
}
