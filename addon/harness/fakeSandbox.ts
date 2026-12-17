import type {
    Binding,
    BrandIssue,
    DocState,
    DocumentSandboxApi,
    ElementInfo,
    GenerateInput,
    MasterScan,
    OverflowItem,
    RecordResult,
    RecordStatus,
    TextFill,
    TextLayoutKind
} from "../src/models/DocumentSandboxApi";
import { PAGE_LIMIT } from "../src/models/DocumentSandboxApi";
import { fontAllowed, inPalette, hexToRgb, nearestColor } from "../src/models/color";
import { allowedWidth, charBudget, FIT_TOLERANCE, searchScale } from "../src/models/fit";
import { renderTemplate, tokenNames } from "../src/models/tokens";

/**
 * In-memory stand-in for src/sandbox/code.ts, used only by the QA harness.
 * Simulates a 1080 x 1080 document with one master page (four text boxes and one image), page
 * cloning, copy fitting (text measured with an average glyph width) and brand checks.
 * State survives a page reload (sessionStorage), so "close and reopen" can be tested.
 * URL options: ?fresh=1 resets the document, ?pages=95 starts with extra pages (to test the 99-page cap).
 */

interface FakeText {
    kind: "text";
    id: string;
    text: string;
    layout: TextLayoutKind;
    fontSize: number;
    width: number;
    height: number;
    left: number;
    align: "left" | "center" | "right";
    color: string;
    font: string;
    scale: number;
    field?: string;
}
interface FakeImage {
    kind: "image";
    id: string;
    width: number;
    height: number;
    src: string;
    field?: string;
}
type FakeEl = FakeText | FakeImage;
interface FakePage {
    id: string;
    name: string;
    data: Record<string, string>;
    els: FakeEl[];
}
interface FakeDoc {
    pages: FakePage[];
    current: string;
    seq: number;
}

const STORE_KEY = "manifold-harness-doc";
const AW = 1080;
const params = new URLSearchParams(window.location.search);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function masterPage(): FakePage {
    return {
        id: "page-master",
        name: "Product post",
        data: {},
        els: [
            { kind: "image", id: "el-photo", width: 1080, height: 640, src: "library" },
            { kind: "text", id: "el-name", text: "Product name", layout: "autoWidth", fontSize: 64, width: 400, height: 77, left: 340, align: "center", color: "#1D1D1F", font: "SourceSans3-Bold", scale: 1 },
            { kind: "text", id: "el-tagline", text: "Tagline", layout: "autoHeight", fontSize: 32, width: 760, height: 77, left: 160, align: "center", color: "#4B3FD0", font: "SourceSans3-Regular", scale: 1 },
            { kind: "text", id: "el-price", text: "$00", layout: "autoWidth", fontSize: 72, width: 140, height: 86, left: 470, align: "center", color: "#E0457B", font: "SourceSans3-Bold", scale: 1 },
            { kind: "text", id: "el-cta", text: "{{cta}} · in {{store_city}}", layout: "autoWidth", fontSize: 28, width: 360, height: 34, left: 360, align: "center", color: "#FFFFFF", font: "SourceSans3-Regular", scale: 1 }
        ]
    };
}

function freshDoc(): FakeDoc {
    const pages = [masterPage()];
    const extra = Math.min(PAGE_LIMIT - 1, Math.max(0, Number(params.get("pages") ?? 0) - 1));
    for (let i = 0; i < extra; i++) pages.push({ id: `page-extra-${i}`, name: `Other page ${i + 2}`, data: {}, els: [] });
    return { pages, current: "page-master", seq: 1 };
}

function load(): FakeDoc {
    if (params.get("fresh") === "1") return freshDoc();
    try {
        const raw = sessionStorage.getItem(STORE_KEY);
        if (raw) return JSON.parse(raw) as FakeDoc;
    } catch {
        // ignore
    }
    return freshDoc();
}

const doc: FakeDoc = load();
function persist() {
    try {
        sessionStorage.setItem(STORE_KEY, JSON.stringify(doc));
    } catch {
        // ignore
    }
}
persist();

const page = (id: string) => doc.pages.find(p => p.id === id);
const pageNo = (id: string) => doc.pages.findIndex(p => p.id === id) + 1;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function describe(p: FakePage): ElementInfo[] {
    let t = 0;
    let im = 0;
    return p.els.map((el, index) => {
        if (el.kind === "image") {
            im += 1;
            const box = { x: 0.05, y: 0.08, w: 0.9, h: 0.5 };
            return { id: el.id, kind: "image", index, name: `Image ${im}`, preview: `Top of the page · ${el.width} × ${el.height}`, text: "", tokens: [], boundColumn: el.field, width: el.width, height: el.height, box, artboard: 0, where: "top" };
        }
        t += 1;
        return {
            id: el.id,
            kind: "text",
            index,
            name: `Text ${t}`,
            preview: el.text,
            text: el.text,
            tokens: tokenNames(el.text),
            boundColumn: el.field,
            layout: el.layout,
            fontSize: el.fontSize,
            width: el.width,
            height: el.height
        };
    });
}

/** Simulated layout: average glyph width 0.52 em, line height 1.2 em. */
function measure(el: FakeText, master: FakeText, scale: number): number {
    const size = master.fontSize * scale;
    const textWidth = el.text.length * size * 0.52;
    if (master.layout === "autoWidth") return textWidth / allowedWidth(master.width, AW, master.left, master.align);
    const lines = Math.max(1, Math.ceil(textWidth / master.width));
    return (lines * size * 1.2) / master.height;
}

function fit(el: FakeText, master: FakeText, minRatio: number): { status: "ok" | "fitted" | "overflow"; overflow?: number } {
    const result = searchScale(minRatio, s => measure(el, master, s) <= FIT_TOLERANCE);
    el.scale = result.scale;
    el.fontSize = Math.round(master.fontSize * result.scale * 10) / 10;
    if (result.fits) return { status: result.scale < 1 ? "fitted" : "ok" };
    return { status: "overflow", overflow: measure(el, master, result.scale) };
}

function fillPage(target: FakePage, texts: TextFill[], images: GenerateInput["images"], minRatio: number, notes: string[]) {
    const master = page("page-master") ?? masterPage();
    const overflow: OverflowItem[] = [];
    let fitted = false;
    let flagged = false;
    for (const t of texts) {
        const el = target.els[t.i];
        const m = master.els[t.i];
        if (!el || el.kind !== "text" || !m || m.kind !== "text") continue;
        el.text = t.tokens && el.text === m.text ? renderTemplate(el.text, t.tokens) : t.text;
        const r = fit(el, m, minRatio);
        if (r.status === "fitted") fitted = true;
        if (r.status === "overflow") overflow.push({ el: t.el, i: t.i, text: el.text, maxChars: charBudget(el.text.length, r.overflow ?? 1.2) });
    }
    for (const img of images) {
        const el = target.els[img.i];
        if (el?.kind === "image") {
            if (img.blob) el.src = `blob:${img.blob.size}`;
            else {
                flagged = true;
                notes.push(img.error ?? "An image couldn't be loaded, so the master image was kept.");
            }
        }
    }
    const status: RecordStatus = overflow.length || flagged ? "flagged" : fitted ? "fitted" : "ok";
    return { status, overflow };
}

function result(p: FakePage, status: RecordStatus, overflow: OverflowItem[], notes: string[]): RecordResult {
    return { ok: true, pageId: p.id, pageName: p.name, pageNumber: pageNo(p.id), status, overflow, notes };
}

function writeRec(p: FakePage, rec: Record<string, unknown>) {
    p.data["mf:rec"] = JSON.stringify(rec);
}

/** Harness stand-in for the canvas selection (set by showElement). */
let selection: string[] = [];

export const fakeSandbox: DocumentSandboxApi = {
    ping: async () => "pong",

    getDocState: async (masterHint?: string): Promise<DocState> => {
        const bound = doc.pages.find(p => p.data["mf:bind"]);
        const master = bound
            ? { pageId: bound.id, pageName: bound.name, pageNumber: pageNo(bound.id), binding: JSON.parse(bound.data["mf:bind"]) as Binding }
            : null;
        const masterKey = master?.pageId ?? masterHint;
        const generated = masterKey
            ? doc.pages
                  .map((p, i) => ({ p, i, rec: p.data["mf:rec"] ? (JSON.parse(p.data["mf:rec"]) as { m: string; k: string; h: string; n: number; s?: RecordStatus }) : null }))
                  .filter(x => x.rec && x.rec.m === masterKey)
                  .map(x => ({ pageId: x.p.id, name: x.p.name, pageNumber: x.i + 1, key: x.rec!.k, hash: x.rec!.h, n: x.rec!.n, status: x.rec!.s }))
            : [];
        const current = page(doc.current) ?? doc.pages[0];
        return { pageCount: doc.pages.length, currentPageId: current.id, currentPageName: current.name, master, generated };
    },

    scanMaster: async (pageId?: string): Promise<MasterScan> => {
        await sleep(250);
        const p = page(pageId ?? doc.current) ?? doc.pages[0];
        return {
            pageId: p.id,
            pageName: p.name,
            pageNumber: pageNo(p.id),
            pageCount: doc.pages.length,
            isGeneratedPage: Boolean(p.data["mf:rec"]),
            elements: describe(p)
        };
    },

    saveBinding: async (masterId: string, binding: Binding) => {
        const p = page(masterId);
        if (!p) return { ok: false, bytes: 0, reason: "master-missing" };
        const json = JSON.stringify(binding);
        if (json.length > 3000) return { ok: false, bytes: json.length, reason: "too-large" };
        p.data["mf:bind"] = json;
        for (const el of p.els) el.field = binding.fields.find(f => f.el === el.id)?.col;
        persist();
        return { ok: true, bytes: json.length };
    },

    clearBinding: async (masterId: string) => {
        const p = page(masterId);
        if (p) delete p.data["mf:bind"];
        persist();
        return { ok: Boolean(p) };
    },

    generateRecord: async input => {
        await sleep(140);
        const master = page(input.masterId);
        if (!master) return { ok: false, pageId: "", pageName: input.pageName, pageNumber: 0, status: "flagged", overflow: [], notes: [], reason: "master-missing" };
        if (doc.pages.length >= PAGE_LIMIT) return { ok: false, pageId: "", pageName: input.pageName, pageNumber: 0, status: "flagged", overflow: [], notes: [], reason: "page-limit" };
        const copy: FakePage = { ...clone(master), id: `page-${doc.seq++}`, name: input.pageName, data: {} };
        const after = input.afterPageId ? doc.pages.findIndex(p => p.id === input.afterPageId) : doc.pages.indexOf(master);
        doc.pages.splice((after >= 0 ? after : doc.pages.indexOf(master)) + 1, 0, copy);
        doc.current = copy.id;
        const notes: string[] = [];
        const out = fillPage(copy, input.texts, input.images, input.minRatio, notes);
        writeRec(copy, { m: input.masterId, ...input.meta, s: out.status });
        persist();
        return result(copy, out.status, out.overflow, notes);
    },

    updateRecord: async input => {
        await sleep(140);
        const p = page(input.pageId);
        if (!p) return { ok: false, pageId: "", pageName: input.pageName, pageNumber: 0, status: "flagged", overflow: [], notes: [], reason: "page-missing" };
        p.name = input.pageName;
        const notes: string[] = [];
        const out = fillPage(p, input.texts, input.images, input.minRatio, notes);
        const rec = JSON.parse(p.data["mf:rec"] ?? "{}") as { m?: string };
        writeRec(p, { m: rec.m ?? "", ...input.meta, s: out.status });
        persist();
        return result(p, out.status, out.overflow, notes);
    },

    applyShortened: async (pageId, items, minRatio) => {
        await sleep(100);
        const p = page(pageId);
        const master = page("page-master") ?? masterPage();
        if (!p) return { ok: false, pageId, pageName: "", pageNumber: 0, status: "flagged", overflow: [], notes: [], reason: "page-missing" };
        const overflow: OverflowItem[] = [];
        for (const item of items) {
            const el = p.els[item.i];
            const m = master.els[item.i];
            if (el?.kind !== "text" || m?.kind !== "text") continue;
            el.text = item.text;
            const r = fit(el, m, minRatio);
            if (r.status === "overflow") overflow.push({ el: item.el, i: item.i, text: el.text, maxChars: charBudget(el.text.length, r.overflow ?? 1.2) });
        }
        const status: RecordStatus = overflow.length ? "flagged" : "shortened";
        const rec = JSON.parse(p.data["mf:rec"] ?? "{}") as Record<string, unknown>;
        writeRec(p, { ...rec, s: status });
        persist();
        return result(p, status, overflow, []);
    },

    checkBrand: async (pageIds, profile) => {
        await sleep(200);
        return pageIds.map(id => {
            const p = page(id);
            const issues: BrandIssue[] = [];
            for (const el of p?.els ?? []) {
                if (el.kind !== "text") continue;
                const label = `"${el.text.slice(0, 20)}${el.text.length > 20 ? "…" : ""}"`;
                if (profile.colors.length && !inPalette(hexToRgb(el.color), profile.colors)) issues.push({ kind: "text-color", detail: `Text ${label} uses ${el.color}` });
                if (!fontAllowed(el.font, profile.fonts)) issues.push({ kind: "font", detail: `Text ${label} uses the font ${el.font}` });
                if (profile.minFontSize && el.fontSize < profile.minFontSize) issues.push({ kind: "font-size", detail: `Text ${label} is ${el.fontSize} pt (minimum ${profile.minFontSize} pt)` });
            }
            return { pageId: id, issues };
        });
    },

    fixTextColors: async (pageIds, colors) => {
        let fixed = 0;
        for (const id of pageIds) {
            for (const el of page(id)?.els ?? []) {
                if (el.kind === "text" && !inPalette(hexToRgb(el.color), colors)) {
                    el.color = nearestColor(hexToRgb(el.color), colors) ?? el.color;
                    fixed += 1;
                }
            }
        }
        persist();
        return { fixed };
    },

    goToPage: async pageId => {
        if (!page(pageId)) return { ok: false };
        doc.current = pageId;
        persist();
        return { ok: true };
    },

    showElement: async (pageId, elementId) => {
        const p = page(pageId);
        if (!p || !p.els.some(e => e.id === elementId)) return { ok: false };
        doc.current = pageId;
        selection = [elementId];
        persist();
        return { ok: true };
    },

    selectedIds: async () => [...selection]
};

declare global {
    interface Window {
        __fakeDoc?: FakeDoc;
    }
}
window.__fakeDoc = doc;
