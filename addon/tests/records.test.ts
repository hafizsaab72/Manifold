import { describe, expect, it } from "vitest";
import { TOKENS_COLUMN, type Binding, type ElementInfo } from "../src/models/DocumentSandboxApi";
import { parseCsv } from "../src/ui/lib/csv";
import { buildFills, diffRecords, hashString, pageNameFor, pagesLeft, planBatch, recordMeta, usedColumns } from "../src/ui/lib/records";
import { refreshMessage } from "../src/ui/lib/pipeline";
import { SAMPLE_CSV, SAMPLE_REFRESH_CSV } from "../src/ui/lib/sample";

const elements: ElementInfo[] = [
    { id: "img", kind: "image", index: 0, name: "Image 1", preview: "", text: "", tokens: [] },
    { id: "name", kind: "text", index: 1, name: "Text 1", preview: "Product name", text: "Product name", tokens: [] },
    { id: "price", kind: "text", index: 2, name: "Text 2", preview: "$00", text: "$00", tokens: [] },
    { id: "cta", kind: "text", index: 3, name: "Text 3", preview: "", text: "{{cta}} · in {{Store City}}", tokens: ["cta", "Store City"] }
];
const binding: Binding = {
    v: 1,
    source: { kind: "csv", name: "sample-data.csv" },
    fields: [
        { el: "img", i: 0, kind: "image", col: "image_url" },
        { el: "name", i: 1, kind: "text", col: "product_name" },
        { el: "price", i: 2, kind: "text", col: "price" },
        { el: "cta", i: 3, kind: "text", col: TOKENS_COLUMN }
    ],
    nameCol: "product_name",
    keyCol: "product_name",
    minRatio: 0.7,
    savedAt: "2026-12-05T00:00:00Z"
};

describe("hashing", () => {
    it("is deterministic and 14 hex chars", () => {
        expect(hashString("abc")).toBe(hashString("abc"));
        expect(hashString("abc")).not.toBe(hashString("abd"));
        expect(hashString("abc")).toMatch(/^[0-9a-f]{14}$/);
    });
    it("keys and hashes never contain the raw value", () => {
        const t = parseCsv(SAMPLE_CSV, { kind: "csv", name: "s" });
        const meta = recordMeta(t.rows[0], 0, binding, usedColumns(binding, elements, t.columns));
        expect(meta.k).toMatch(/^k[0-9a-f]{14}$/);
        expect(meta.h).toMatch(/^h[0-9a-f]{14}$/);
        expect(JSON.stringify(meta)).not.toContain("Trailhead");
    });
});

describe("usedColumns and buildFills", () => {
    it("includes token columns (case-insensitive) and the name column", () => {
        expect(usedColumns(binding, elements, ["product_name", "price", "image_url", "cta", "store_city", "category"])).toEqual(["cta", "image_url", "price", "product_name", "store_city"]);
    });
    it("renders tokens and direct columns", () => {
        const row = { product_name: "Tent", price: "$249", image_url: "https://x/y.jpg", cta: "Shop now", store_city: "Delhi" };
        const f = buildFills(row, binding, elements);
        expect(f.images).toEqual([{ el: "img", i: 0, url: "https://x/y.jpg" }]);
        expect(f.texts.find(t => t.el === "cta")).toEqual({ el: "cta", i: 3, text: "Shop now · in Delhi", tokens: { cta: "Shop now", "Store City": "Delhi" } });
        expect(f.texts.find(t => t.el === "price")?.text).toBe("$249");
    });
});

describe("page names", () => {
    it("dedupes and falls back to the record number", () => {
        const taken = new Set<string>();
        expect(pageNameFor({ n: "A" }, "n", 0, taken)).toBe("A");
        expect(pageNameFor({ n: "a" }, "n", 1, taken)).toBe("a (2)");
        expect(pageNameFor({ n: "" }, "n", 2, taken)).toBe("Record 3");
    });
});

describe("refresh diff on the kit sample", () => {
    it("finds exactly 3 changed records (two prices, one tagline is unused here so 2) ", () => {
        const used = usedColumns(binding, elements, ["product_name", "tagline", "price", "image_url", "cta", "store_city"]);
        const a = parseCsv(SAMPLE_CSV, { kind: "csv", name: "a" });
        const b = parseCsv(SAMPLE_REFRESH_CSV, { kind: "csv", name: "b" });
        const prior = a.rows.map((r, i) => {
            const m = recordMeta(r, i, binding, used);
            return { key: m.k, hash: m.h, page_id: `p${i}` };
        });
        const current = b.rows.map((r, i) => {
            const m = recordMeta(r, i, binding, used);
            return { key: m.k, hash: m.h };
        });
        const diff = diffRecords(prior, current, new Set(prior.map(p => p.page_id)));
        // tagline is not bound in this test binding, so only the two price changes count.
        expect(diff.changed.map(c => c.pageId)).toEqual(["p1", "p4"]);
        expect(diff.unchanged).toHaveLength(10);
        expect(diff.added).toEqual([]);
    });
    it("counts the tagline change when it is bound", () => {
        const b2: Binding = { ...binding, fields: [...binding.fields, { el: "tag", i: 4, kind: "text", col: "tagline" }] };
        const els = [...elements, { id: "tag", kind: "text" as const, index: 4, name: "Text 4", preview: "Tagline", text: "Tagline", tokens: [] }];
        const used = usedColumns(b2, els, ["product_name", "tagline", "price", "image_url", "cta", "store_city"]);
        const a = parseCsv(SAMPLE_CSV, { kind: "csv", name: "a" });
        const b = parseCsv(SAMPLE_REFRESH_CSV, { kind: "csv", name: "b" });
        const prior = a.rows.map((r, i) => ({ key: recordMeta(r, i, b2, used).k, hash: recordMeta(r, i, b2, used).h, page_id: `p${i}` }));
        const current = b.rows.map((r, i) => ({ key: recordMeta(r, i, b2, used).k, hash: recordMeta(r, i, b2, used).h }));
        const diff = diffRecords(prior, current, new Set(prior.map(p => p.page_id)));
        expect(diff.changed).toHaveLength(3);
        expect(refreshMessage({ updated: 3, unchanged: 9, added: 0, removed: 0, skipped: 0 })).toBe("3 updated, 9 unchanged");
    });
    it("reports added and removed keys, ignoring deleted pages", () => {
        const diff = diffRecords(
            [
                { key: "k1", hash: "h1", page_id: "p1" },
                { key: "k2", hash: "h2", page_id: "gone" },
                { key: "k3", hash: "h3", page_id: "p3" }
            ],
            [
                { key: "k1", hash: "h1" },
                { key: "k2", hash: "h2" },
                { key: "k4", hash: "h4" }
            ],
            new Set(["p1", "p3"])
        );
        expect(diff.unchanged).toEqual([{ index: 0, pageId: "p1" }]);
        expect(diff.added).toEqual([1, 2]);
        expect(diff.removed).toEqual(["k3"]);
    });
});

describe("99-page plan", () => {
    it("computes pages left and a batch", () => {
        expect(pagesLeft(1)).toBe(98);
        expect(pagesLeft(120)).toBe(0);
        expect(planBatch(12, 1)).toEqual({ total: 12, from: 1, to: 12, left: 98, fitsAll: true });
        expect(planBatch(150, 1)).toEqual({ total: 150, from: 1, to: 98, left: 98, fitsAll: false });
        expect(planBatch(150, 1, 99)).toMatchObject({ from: 99, to: 150, fitsAll: true });
        expect(planBatch(10, 95, 1, 10)).toMatchObject({ to: 4, left: 4, fitsAll: false });
        expect(planBatch(10, 99)).toMatchObject({ left: 0, fitsAll: false });
    });
});
