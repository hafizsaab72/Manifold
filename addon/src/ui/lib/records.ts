import {
    PAGE_LIMIT,
    TOKENS_COLUMN,
    type Binding,
    type ElementInfo,
    type RecordMeta,
    type TextFill
} from "../../models/DocumentSandboxApi";
import { renderTemplate, tokenValue } from "../../models/tokens";

/** cyrb53: small, fast, deterministic string hash (not for security). 14 hex characters. */
export function hashString(value: string, seed = 0): string {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < value.length; i++) {
        const ch = value.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    return n.toString(16).padStart(14, "0");
}

/** Columns a binding reads (directly or through {{tokens}}), plus the page-name column. */
export function usedColumns(binding: Binding, elements: ElementInfo[], columns: string[]): string[] {
    const out = new Set<string>();
    const blank = Object.fromEntries(columns.map(c => [c, c]));
    for (const f of binding.fields) {
        if (f.col !== TOKENS_COLUMN) out.add(f.col);
        else {
            const el = elements.find(e => e.id === f.el) ?? elements.find(e => e.index === f.i);
            for (const t of el?.tokens ?? []) {
                const col = tokenValue(t, blank);
                if (col) out.add(col);
            }
        }
    }
    if (binding.nameCol) out.add(binding.nameCol);
    return [...out].sort();
}

/** Key hash: from the key column, or the row number when there is none. Never the raw value. */
export function recordKey(row: Record<string, string>, keyCol: string | undefined, index: number): string {
    const raw = keyCol ? (row[keyCol] ?? "").trim().toLowerCase() : `#${index + 1}`;
    return `k${hashString(raw)}`;
}

/** Value hash over the used columns: changes when anything that appears on the page changes. */
export function recordHash(row: Record<string, string>, used: string[]): string {
    return `h${hashString(JSON.stringify(used.map(c => [c, row[c] ?? ""])))}`;
}

export function recordMeta(row: Record<string, string>, index: number, binding: Binding, used: string[]): RecordMeta {
    return { k: recordKey(row, binding.keyCol, index), h: recordHash(row, used), n: index + 1 };
}

/** Page name from the name column, made unique within `taken` (max 60 characters). */
export function pageNameFor(row: Record<string, string>, nameCol: string | undefined, index: number, taken: Set<string>): string {
    const base = ((nameCol && row[nameCol]) || `Record ${index + 1}`).replace(/\s+/g, " ").trim().slice(0, 56);
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
    taken.add(name.toLowerCase());
    return name;
}

export interface ImageJob {
    el: string;
    i: number;
    url: string;
}

/** Text fills and image URLs for one record. */
export function buildFills(row: Record<string, string>, binding: Binding, elements: ElementInfo[]): { texts: TextFill[]; images: ImageJob[] } {
    const texts: TextFill[] = [];
    const images: ImageJob[] = [];
    for (const f of binding.fields) {
        const el = elements.find(e => e.id === f.el) ?? elements.find(e => e.index === f.i && e.kind === f.kind);
        if (!el) continue;
        if (f.kind === "image") {
            images.push({ el: el.id, i: el.index, url: (row[f.col] ?? "").trim() });
        } else if (f.col === TOKENS_COLUMN) {
            const tokens: Record<string, string> = {};
            for (const t of el.tokens) {
                const v = tokenValue(t, row);
                if (v !== undefined) tokens[t] = v;
            }
            texts.push({ el: el.id, i: el.index, text: renderTemplate(el.text, row), tokens });
        } else {
            texts.push({ el: el.id, i: el.index, text: row[f.col] ?? "" });
        }
    }
    return { texts, images };
}

export interface PriorRecord {
    key: string;
    hash: string;
    page_id: string;
}

export interface DiffResult {
    changed: { index: number; pageId: string }[];
    unchanged: { index: number; pageId: string }[];
    added: number[];
    /** Keys from the last run that are no longer in the data. */
    removed: string[];
}

/** Compares the current data with the last run by key hash and value hash. */
export function diffRecords(prior: PriorRecord[], current: { key: string; hash: string }[], livePages: Set<string>): DiffResult {
    const byKey = new Map(prior.filter(p => livePages.has(p.page_id)).map(p => [p.key, p]));
    const seen = new Set<string>();
    const result: DiffResult = { changed: [], unchanged: [], added: [], removed: [] };
    current.forEach((rec, index) => {
        const prev = byKey.get(rec.key);
        if (!prev || seen.has(rec.key)) {
            result.added.push(index);
            return;
        }
        seen.add(rec.key);
        if (prev.hash === rec.hash) result.unchanged.push({ index, pageId: prev.page_id });
        else result.changed.push({ index, pageId: prev.page_id });
    });
    for (const key of byKey.keys()) if (!seen.has(key)) result.removed.push(key);
    return result;
}

export function pagesLeft(pageCount: number): number {
    return Math.max(0, PAGE_LIMIT - pageCount);
}

export interface BatchPlan {
    total: number;
    from: number;
    to: number;
    left: number;
    /** All requested records fit in this document. */
    fitsAll: boolean;
}

/** Records from..to (1-based, inclusive) that fit in the pages left. */
export function planBatch(total: number, pageCount: number, from = 1, to = total): BatchPlan {
    const left = pagesLeft(pageCount);
    const start = Math.min(Math.max(1, Math.floor(from) || 1), Math.max(1, total));
    const wanted = Math.min(Math.max(start, Math.floor(to) || total), total);
    const end = Math.min(wanted, start + left - 1);
    return { total, from: start, to: end, left, fitsAll: end >= wanted && left > 0 };
}
