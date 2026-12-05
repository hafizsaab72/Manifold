import Papa from "papaparse";
import type { SourceKind } from "../../models/DocumentSandboxApi";

/** Rows from any source, normalised: unique non-empty column names, string values. */
export interface DataTable {
    columns: string[];
    rows: Record<string, string>[];
    source: { kind: SourceKind; name: string; ref?: string };
    /** Notes for the user, e.g. "2 empty rows skipped". */
    warnings: string[];
}

export const MAX_ROWS = 5000;

/** Blank headers become "Column N"; duplicates get " (2)", " (3)"... */
export function normalizeHeaders(raw: string[]): string[] {
    const seen = new Map<string, number>();
    return raw.map((value, index) => {
        const base = (value ?? "").replace(/\s+/g, " ").trim() || `Column ${index + 1}`;
        const count = seen.get(base.toLowerCase()) ?? 0;
        seen.set(base.toLowerCase(), count + 1);
        return count ? `${base} (${count + 1})` : base;
    });
}

/** Header row + value rows -> DataTable. Short rows are padded, long rows trimmed; empty rows skipped. */
export function tableFromMatrix(matrix: string[][], source: DataTable["source"]): DataTable {
    const warnings: string[] = [];
    const [header = [], ...body] = matrix;
    const width = Math.max(header.length, ...body.map(r => r.length), 0);
    const padded = [...header, ...Array(Math.max(0, width - header.length)).fill("")];
    const columns = normalizeHeaders(padded);
    let skipped = 0;
    const rows: Record<string, string>[] = [];
    for (const raw of body) {
        if (!raw.some(cell => String(cell ?? "").trim())) {
            skipped += 1;
            continue;
        }
        if (rows.length >= MAX_ROWS) {
            warnings.push(`Only the first ${MAX_ROWS} rows are used.`);
            break;
        }
        const row: Record<string, string> = {};
        columns.forEach((col, i) => {
            row[col] = String(raw[i] ?? "").trim();
        });
        rows.push(row);
    }
    if (skipped) warnings.push(`${skipped} empty ${skipped === 1 ? "row was" : "rows were"} skipped.`);
    return { columns, rows, source, warnings };
}

/** Parses CSV text: strips a byte-order mark, detects , ; tab or | delimiters, handles quotes. */
export function parseCsv(text: string, source: DataTable["source"]): DataTable {
    const clean = text.replace(/^﻿/, "");
    const result = Papa.parse<string[]>(clean, {
        header: false,
        skipEmptyLines: "greedy",
        delimiter: "",
        delimitersToGuess: [",", ";", "\t", "|"]
    });
    if (!result.data.length) throw new Error("This file has no rows. Check it has a header row and data.");
    const table = tableFromMatrix(result.data, source);
    if (!table.rows.length) throw new Error("This file has a header row but no data rows.");
    const quoteErrors = result.errors.filter(e => e.type === "Quotes").length;
    if (quoteErrors) table.warnings.push("Some quotes in the file look unbalanced. Check the preview.");
    return table;
}

/** Reads a File as UTF-8, falling back to Windows-1252 when the bytes aren't valid UTF-8. */
export async function readTextFile(file: File): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder("windows-1252").decode(bytes);
    }
}

/** True for http(s) links: used to spot image columns. */
export function looksLikeUrl(value: string): boolean {
    return /^https?:\/\/\S+$/i.test(value.trim());
}

/** Up to `count` non-empty sample values for a column. */
export function samplesFor(table: DataTable, column: string, count = 5): string[] {
    const out: string[] = [];
    for (const row of table.rows) {
        const v = row[column];
        if (v && !out.includes(v)) out.push(v.slice(0, 200));
        if (out.length >= count) break;
    }
    return out;
}

/** Accepts the share, edit and publish-to-web link shapes of Google Sheets. */
export function isGoogleSheetUrl(value: string): boolean {
    try {
        const url = new URL(value.trim());
        return url.protocol === "https:" && url.hostname === "docs.google.com" && url.pathname.startsWith("/spreadsheets/");
    } catch {
        return false;
    }
}
