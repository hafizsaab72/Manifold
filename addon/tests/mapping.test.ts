import { describe, expect, it } from "vitest";
import { TOKENS_COLUMN, type ElementInfo } from "../src/models/DocumentSandboxApi";
import {
    bindingSummary,
    defaultKeyColumn,
    fromBinding,
    mergeSuggestions,
    nameScore,
    suggestLocal,
    toBinding,
    validateMapping,
    type ColumnInfo
} from "../src/ui/lib/mapping";

const el = (id: string, kind: "text" | "image", index: number, preview: string, extra: Partial<ElementInfo> = {}): ElementInfo => ({
    id,
    kind,
    index,
    name: kind === "text" ? `Text ${index}` : `Image ${index}`,
    preview,
    text: kind === "text" ? preview : "",
    tokens: [],
    ...extra
});

const elements: ElementInfo[] = [
    el("img", "image", 0, "Image slot 1080 x 640"),
    el("name", "text", 1, "Product name"),
    el("tag", "text", 2, "Tagline"),
    el("price", "text", 3, "$00"),
    el("cta", "text", 4, "{{cta}} · in {{store_city}}", { tokens: ["cta", "store_city"] })
];
const columns: ColumnInfo[] = [
    { name: "product_name", samples: ["Trailhead Daypack 22L"] },
    { name: "tagline", samples: ["Light enough"] },
    { name: "price", samples: ["$79"] },
    { name: "store_city", samples: ["Pune"] },
    { name: "image_url", samples: ["https://picsum.photos/seed/a/800/800"] },
    { name: "cta", samples: ["Shop now"] }
];

describe("suggestLocal", () => {
    it("maps the sample template by name, price symbol, URL column and tokens", () => {
        const f = suggestLocal(columns, elements);
        expect(f).toEqual({ img: "image_url", name: "product_name", tag: "tagline", price: "price", cta: TOKENS_COLUMN });
    });
    it("prefers a column saved on the node earlier", () => {
        const f = suggestLocal(columns, [el("t", "text", 0, "Headline", { boundColumn: "tagline" })]);
        expect(f.t).toBe("tagline");
    });
    it("never maps an image slot to a non-URL column", () => {
        const f = suggestLocal([{ name: "photo", samples: ["not a link"] }], [el("i", "image", 0, "Image")]);
        expect(f.i).toBe("");
    });
});

describe("nameScore", () => {
    it("scores exact, overlapping and synonym matches", () => {
        expect(nameScore("product_name", "Product name")).toBe(0.9);
        expect(nameScore("price", "$00")).toBeGreaterThanOrEqual(0.6);
        expect(nameScore("subtitle", "Tagline")).toBeGreaterThanOrEqual(0.6);
        expect(nameScore("zip", "Tagline")).toBe(0);
    });
});

describe("mergeSuggestions", () => {
    it("lets AI override name matching but not tokens", () => {
        const local = suggestLocal(columns, elements);
        const merged = mergeSuggestions(
            local,
            [
                { column: "cta", element_id: "price", confidence: 0.8, reason: "x" },
                { column: "price", element_id: "cta", confidence: 0.9, reason: "x" },
                { column: "missing", element_id: "name", confidence: 0.99, reason: "x" }
            ],
            elements,
            columns
        );
        expect(merged.price).toBe("cta");
        expect(merged.cta).toBe(TOKENS_COLUMN);
        expect(merged.name).toBe("product_name");
    });
});

describe("validate and bind", () => {
    const names = columns.map(c => c.name);
    it("requires at least one mapped element", () => {
        expect(validateMapping({ fields: {}, nameCol: "", keyCol: "" }, names, elements)).toHaveLength(1);
    });
    it("flags tokens without a column", () => {
        const errors = validateMapping({ fields: { cta: TOKENS_COLUMN }, nameCol: "", keyCol: "" }, ["cta"], elements);
        expect(errors[0]).toMatch(/store_city/);
    });
    it("round-trips through a binding and re-anchors by walk index", () => {
        const draft = { fields: suggestLocal(columns, elements), nameCol: "product_name", keyCol: "" };
        const b = toBinding(draft, elements, { kind: "csv", name: "sample-data.csv" }, 0.7);
        expect(bindingSummary(b)).toBe("Bound to sample-data.csv · 5 fields");
        const moved = elements.map(e => ({ ...e, id: `new-${e.id}` }));
        const back = fromBinding(b, moved);
        expect(back.fields["new-price"]).toBe("price");
        expect(back.nameCol).toBe("product_name");
        expect(JSON.stringify(b).length).toBeLessThan(3000);
    });
    it("picks an id-like key column", () => {
        expect(defaultKeyColumn(["name", "SKU", "price"])).toBe("SKU");
        expect(defaultKeyColumn(["name", "price"])).toBe("");
    });
});
