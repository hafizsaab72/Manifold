import {
    TOKENS_COLUMN,
    type Binding,
    type BindingField,
    type ElementInfo,
    type SourceKind
} from "../../models/DocumentSandboxApi";
import { tokenKey, tokenValue } from "../../models/tokens";
import { looksLikeUrl } from "./csv";

export interface ColumnInfo {
    name: string;
    samples: string[];
}

export interface Suggestion {
    column: string;
    element_id: string;
    confidence: number;
    reason: string;
}

/** Element id -> column name, TOKENS_COLUMN, or "" (not filled). */
export type FieldMap = Record<string, string>;

export interface MappingDraft {
    fields: FieldMap;
    nameCol: string;
    keyCol: string;
}

const SYNONYMS: string[][] = [
    ["name", "title", "product", "productname", "headline", "heading", "fullname", "company", "companyname"],
    ["tagline", "subtitle", "subhead", "description", "summary", "slogan", "body"],
    ["price", "cost", "amount", "00"],
    ["cta", "button", "shopnow", "action", "calltoaction", "seedetails"],
    ["image", "photo", "picture", "img", "imageurl", "photourl", "logo", "url"],
    ["city", "location", "storecity", "region", "town"],
    ["email", "mail"],
    ["phone", "tel", "mobile"]
];

function words(value: string): string[] {
    return value
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

function groupOf(word: string): number {
    return SYNONYMS.findIndex(g => g.includes(word));
}

/** Similarity 0..1 between a column name and an element's label/text. */
export function nameScore(column: string, label: string): number {
    const a = tokenKey(column);
    const b = tokenKey(label);
    if (!a || !b) return 0;
    if (a === b) return 0.9;
    const wa = new Set([...words(column), a]);
    const wb = new Set([...words(label), b]);
    const shared = [...wa].filter(w => wb.has(w)).length;
    const jaccard = shared / new Set([...wa, ...wb]).size;
    if (jaccard >= 0.5) return 0.7;
    const groupsA = new Set([...wa].map(groupOf).filter(g => g >= 0));
    if ([...wb].some(w => groupsA.has(groupOf(w)) && groupOf(w) >= 0)) return 0.6;
    if (/\$|€|£|₹/.test(label) && groupsA.has(groupOf("price"))) return 0.6;
    return jaccard > 0 ? 0.4 : 0;
}

export function isImageColumn(column: ColumnInfo): boolean {
    if (column.samples.length && column.samples.every(looksLikeUrl)) return true;
    return /image|photo|picture|logo|img/i.test(column.name) && column.samples.some(looksLikeUrl);
}

/**
 * Deterministic suggestions (used without AI or when the server can't be reached):
 * tokens first, then a column saved on the node earlier, then name matching.
 */
export function suggestLocal(columns: ColumnInfo[], elements: ElementInfo[]): FieldMap {
    const fields: FieldMap = {};
    const used = new Set<string>();
    const names = columns.map(c => c.name);
    for (const el of elements) {
        if (el.kind === "text" && el.tokens.length) fields[el.id] = TOKENS_COLUMN;
        else if (el.boundColumn && names.includes(el.boundColumn)) {
            fields[el.id] = el.boundColumn;
            used.add(el.boundColumn);
        }
    }
    const candidates: { el: ElementInfo; col: ColumnInfo; score: number }[] = [];
    for (const el of elements) {
        if (fields[el.id] || el.issue?.includes("can't edit")) continue;
        for (const col of columns) {
            const image = isImageColumn(col);
            if (el.kind === "image" !== image) continue;
            const score = el.kind === "image" ? 0.5 + nameScore(col.name, el.name) / 10 : Math.max(nameScore(col.name, el.preview), nameScore(col.name, el.name));
            if (score >= 0.6 || el.kind === "image") candidates.push({ el, col, score });
        }
    }
    candidates.sort((x, y) => y.score - x.score);
    for (const c of candidates) {
        if (fields[c.el.id] || used.has(c.col.name)) continue;
        fields[c.el.id] = c.col.name;
        used.add(c.col.name);
    }
    for (const el of elements) fields[el.id] ??= "";
    return fields;
}

/** AI pairs win over name matching; {{tokens}} and earlier saved columns win over AI. */
export function mergeSuggestions(local: FieldMap, ai: Suggestion[], elements: ElementInfo[], columns: ColumnInfo[]): FieldMap {
    const names = new Set(columns.map(c => c.name));
    const out: FieldMap = { ...local };
    const best = new Map<string, Suggestion>();
    for (const s of ai) {
        if (!names.has(s.column)) continue;
        const prev = best.get(s.element_id);
        if (!prev || s.confidence > prev.confidence) best.set(s.element_id, s);
    }
    for (const el of elements) {
        const fixed = local[el.id] === TOKENS_COLUMN || (el.boundColumn && local[el.id] === el.boundColumn);
        const s = best.get(el.id);
        if (!fixed && s && s.confidence >= 0.4) out[el.id] = s.column;
    }
    return out;
}

/** Picks a column for page names: the first mapped text column, else the first column. */
export function defaultNameColumn(fields: FieldMap, columns: string[]): string {
    const mapped = Object.values(fields).find(c => c && c !== TOKENS_COLUMN && columns.includes(c));
    return mapped ?? columns[0] ?? "";
}

/** Picks a key column: one with id/sku/key/email in its name, else none (row number). */
export function defaultKeyColumn(columns: string[]): string {
    return columns.find(c => /(^|[^a-z])(id|sku|key|code|email)([^a-z]|$)/i.test(c)) ?? "";
}

/** Problems that block saving. Empty list = OK. */
export function validateMapping(draft: MappingDraft, columns: string[], elements: ElementInfo[]): string[] {
    const errors: string[] = [];
    const mapped = elements.filter(el => draft.fields[el.id]);
    if (!mapped.length) errors.push("Map at least one element to a column.");
    for (const el of mapped) {
        const col = draft.fields[el.id];
        if (col === TOKENS_COLUMN) {
            const missing = el.tokens.filter(t => tokenValue(t, Object.fromEntries(columns.map(c => [c, ""]))) === undefined);
            if (missing.length) errors.push(`${el.name} has {{${missing[0]}}}, but there is no column with that name.`);
        } else if (!columns.includes(col)) {
            errors.push(`${el.name} is mapped to "${col}", which isn't in this data.`);
        }
    }
    if (draft.nameCol && !columns.includes(draft.nameCol)) errors.push("Choose a column for page names.");
    if (draft.keyCol && !columns.includes(draft.keyCol)) errors.push("Choose a column that identifies each record.");
    return errors;
}

export function toBinding(
    draft: MappingDraft,
    elements: ElementInfo[],
    source: { kind: SourceKind; name: string; ref?: string },
    minRatio: number
): Binding {
    const fields: BindingField[] = elements
        .filter(el => draft.fields[el.id])
        .map(el => ({ el: el.id, i: el.index, kind: el.kind, col: draft.fields[el.id] }));
    return {
        v: 1,
        source: { kind: source.kind, name: source.name.slice(0, 120), ref: source.ref?.slice(0, 600) },
        fields,
        nameCol: draft.nameCol || undefined,
        keyCol: draft.keyCol || undefined,
        minRatio,
        savedAt: new Date().toISOString()
    };
}

/** Restores a draft from a saved binding, re-anchoring by element id, then by walk index. */
export function fromBinding(binding: Binding, elements: ElementInfo[]): MappingDraft {
    const fields: FieldMap = {};
    for (const el of elements) fields[el.id] = "";
    for (const f of binding.fields) {
        const el = elements.find(e => e.id === f.el) ?? elements.find(e => e.index === f.i && e.kind === f.kind);
        if (el) fields[el.id] = f.col;
    }
    return { fields, nameCol: binding.nameCol ?? "", keyCol: binding.keyCol ?? "" };
}

/** "Bound to sample-data.csv · 4 fields" */
export function bindingSummary(binding: Binding): string {
    const n = binding.fields.length;
    return `Bound to ${binding.source.name} · ${n} ${n === 1 ? "field" : "fields"}`;
}
