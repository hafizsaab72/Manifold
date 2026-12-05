import { describe, expect, it } from "vitest";
import { isGoogleSheetUrl, looksLikeUrl, normalizeHeaders, parseCsv, samplesFor, tableFromMatrix } from "../src/ui/lib/csv";
import { SAMPLE_CSV } from "../src/ui/lib/sample";

const src = { kind: "csv" as const, name: "t.csv" };

describe("parseCsv", () => {
    it("parses the sample with a quoted, comma-containing cell", () => {
        const t = parseCsv(SAMPLE_CSV, src);
        expect(t.columns).toEqual(["product_name", "tagline", "price", "category", "store_city", "image_url", "cta"]);
        expect(t.rows).toHaveLength(12);
        expect(t.rows[6].tagline).toContain("Fully taped seams, pit zips");
    });
    it("strips a BOM", () => {
        const t = parseCsv("﻿name,price\nA,1\n", src);
        expect(t.columns[0]).toBe("name");
    });
    it("detects semicolon and tab delimiters", () => {
        expect(parseCsv("a;b\n1;2\n", src).rows[0]).toEqual({ a: "1", b: "2" });
        expect(parseCsv("a\tb\n1\t2\n", src).rows[0]).toEqual({ a: "1", b: "2" });
    });
    it("handles escaped quotes and newlines inside quotes", () => {
        const t = parseCsv('name,quote\nA,"He said ""hi""\nthen left"\n', src);
        expect(t.rows[0].quote).toBe('He said "hi"\nthen left');
    });
    it("skips empty rows", () => {
        const t = parseCsv("a,b\n1,2\n,\n3,4\n", src);
        expect(t.rows).toHaveLength(2);
        expect(tableFromMatrix([["a"], [""], ["1"]], src).warnings.join(" ")).toMatch(/empty row/);
    });
    it("rejects a header-only file", () => {
        expect(() => parseCsv("a,b\n", src)).toThrow(/no data rows/);
    });
});

describe("headers and helpers", () => {
    it("names blank and duplicate headers", () => {
        expect(normalizeHeaders(["Name", "", "name", " Price "])).toEqual(["Name", "Column 2", "name (2)", "Price"]);
    });
    it("pads short rows", () => {
        const t = tableFromMatrix([["a", "b", "c"], ["1"]], src);
        expect(t.rows[0]).toEqual({ a: "1", b: "", c: "" });
    });
    it("collects unique samples", () => {
        const t = tableFromMatrix([["a"], ["x"], ["x"], ["y"]], src);
        expect(samplesFor(t, "a")).toEqual(["x", "y"]);
    });
    it("recognises URLs and sheet links", () => {
        expect(looksLikeUrl("https://picsum.photos/1")).toBe(true);
        expect(looksLikeUrl("picsum.photos")).toBe(false);
        expect(isGoogleSheetUrl("https://docs.google.com/spreadsheets/d/abc/edit#gid=0")).toBe(true);
        expect(isGoogleSheetUrl("https://evil.com/spreadsheets/d/abc")).toBe(false);
        expect(isGoogleSheetUrl("http://docs.google.com/spreadsheets/d/abc")).toBe(false);
    });
});
