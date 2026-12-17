import addOnSandboxSdk from "add-on-sdk-document-sandbox";
import { constants, editor, viewport } from "express-document-sdk";
import type { ActivePageNode, BaseNode, BitmapImage, PageNode, TextNode } from "express-document-sdk";
import {
    PAGE_LIMIT,
    type Binding,
    type BrandReport,
    type DocState,
    type DocumentSandboxApi,
    type ElementKind,
    type GeneratedPageInfo,
    type GenerateInput,
    type ImageFill,
    type MasterScan,
    type OverflowItem,
    type RecordResult,
    type RecordStatus,
    type TextFill,
    type UpdateInput
} from "../models/DocumentSandboxApi";
import { checkPage, fixPageTextColors } from "./brand";
import { fillText, fitText, loadBox, placeImage, restoreScale, saveBox, snapshotBox } from "./fill";
import {
    describeSlots,
    fillableSlots,
    findPage,
    KEY_BINDING,
    KEY_FIELD,
    KEY_RECORD,
    pageNumber,
    pages,
    readJson,
    slotAt,
    utf8Bytes
} from "./nodes";

// Large Document Support: page content is only read or changed inside editor.documentRoot.pages.visitPages
// callbacks, which keep the page active (and edits allowed) for the whole callback, including the awaits
// that load images. No node reference is kept after a callback returns or at module scope: pages are found
// again by id (findPage) on every call. The panel drives generation one record per call, so each visit is short.

const { runtime } = addOnSandboxSdk.instance;

interface RecordTag {
    m: string;
    k: string;
    h: string;
    n: number;
    s?: RecordStatus;
}

function readRecord(page: PageNode): RecordTag | null {
    return readJson<RecordTag>(page.addOnData.getItem(KEY_RECORD));
}

function writeRecord(page: PageNode, tag: RecordTag): void {
    page.addOnData.setItem(KEY_RECORD, JSON.stringify(tag));
}

/** Short, safe description of an unexpected error for the panel. */
function describeError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return message.replace(/\s+/g, " ").trim().slice(0, 120) || "unknown error";
}

function isCancel(error: unknown): boolean {
    return (error as { name?: string })?.name === constants.ErrorNames.userCancelled;
}

function getDocState(masterHint?: string): DocState {
    const all = pages();
    const current = editor.context.currentPage;
    const bound = all.filter(p => p.addOnData.getItem(KEY_BINDING));
    const masterPage = bound.find(p => p.id === current.id) ?? bound[0];
    let master: DocState["master"] = null;
    if (masterPage) {
        const binding = readJson<Binding>(masterPage.addOnData.getItem(KEY_BINDING));
        if (binding) {
            master = {
                pageId: masterPage.id,
                pageName: masterPage.name ?? "",
                pageNumber: all.indexOf(masterPage) + 1,
                binding
            };
        }
    }
    const generated: GeneratedPageInfo[] = [];
    const masterKey = master?.pageId ?? masterHint;
    if (masterKey) {
        all.forEach((p, index) => {
            const tag = readRecord(p);
            if (tag && tag.m === masterKey) {
                generated.push({
                    pageId: p.id,
                    name: p.name ?? "",
                    pageNumber: index + 1,
                    key: tag.k,
                    hash: tag.h,
                    n: tag.n,
                    status: tag.s
                });
            }
        });
    }
    return {
        pageCount: all.length,
        currentPageId: current.id,
        currentPageName: current.name ?? "",
        master,
        generated
    };
}

async function scanMaster(pageId?: string): Promise<MasterScan> {
    const page = findPage(pageId ?? editor.context.currentPage.id);
    if (!page) throw new Error("page-missing");
    let elements: MasterScan["elements"] = [];
    await editor.documentRoot.pages.visitPages([page], active => {
        elements = describeSlots(fillableSlots(active));
    });
    return {
        pageId: page.id,
        pageName: page.name ?? "",
        pageNumber: pageNumber(page.id),
        pageCount: pages().length,
        isGeneratedPage: Boolean(page.addOnData.getItem(KEY_RECORD)),
        elements
    };
}

async function saveBinding(masterId: string, binding: Binding) {
    const page = findPage(masterId);
    if (!page) return { ok: false, bytes: 0, reason: "master-missing" };
    const json = JSON.stringify(binding);
    const bytes = utf8Bytes(json) + KEY_BINDING.length;
    const existing = page.addOnData.getItem(KEY_BINDING);
    const quota = page.addOnData.remainingQuota;
    const free = quota.sizeInBytes + (existing ? utf8Bytes(existing) + KEY_BINDING.length : 0);
    if (bytes > free || (!existing && quota.numKeys < 1)) return { ok: false, bytes, reason: "too-large" };
    page.addOnData.setItem(KEY_BINDING, json);
    await editor.documentRoot.pages.visitPages([page], active => {
        const slots = fillableSlots(active);
        for (const slot of slots) slot.node.addOnData.removeItem(KEY_FIELD);
        for (const field of binding.fields) {
            const slot = slots.find(s => s.node.id === field.el) ?? slotAt(slots, field.i, field.kind);
            if (!slot) continue;
            const value = field.col.slice(0, 200);
            const q = slot.node.addOnData.remainingQuota;
            if (q.numKeys > 0 && q.sizeInBytes > utf8Bytes(value) + KEY_FIELD.length) {
                slot.node.addOnData.setItem(KEY_FIELD, value);
            }
        }
    });
    return { ok: true, bytes };
}

async function clearBinding(masterId: string) {
    const page = findPage(masterId);
    if (!page) return { ok: false };
    page.addOnData.removeItem(KEY_BINDING);
    await editor.documentRoot.pages.visitPages([page], active => {
        for (const slot of fillableSlots(active)) slot.node.addOnData.removeItem(KEY_FIELD);
    });
    return { ok: true };
}

/**
 * Loads every image. loadBitmapImage changes the document, so it is only called from inside a visitPages
 * callback: that keeps edits allowed across all the awaits (a second call outside one would throw).
 */
async function loadBitmaps(images: ImageFill[], notes: string[]): Promise<Map<number, BitmapImage>> {
    const bitmaps = new Map<number, BitmapImage>();
    for (const image of images) {
        if (!image.blob) {
            notes.push(image.error ?? "An image couldn't be loaded, so the master image was kept.");
            continue;
        }
        try {
            bitmaps.set(image.i, await editor.loadBitmapImage(image.blob));
        } catch {
            notes.push("An image couldn't be placed (use PNG or JPEG), so the master image was kept.");
        }
    }
    return bitmaps;
}

interface FillOutcome {
    status: RecordStatus;
    overflow: OverflowItem[];
}

function fillPage(
    page: ActivePageNode,
    texts: TextFill[],
    images: ImageFill[],
    bitmaps: Map<number, BitmapImage>,
    minRatio: number,
    fresh: boolean,
    notes: string[]
): FillOutcome {
    const slots = fillableSlots(page);
    const overflow: OverflowItem[] = [];
    let fitted = false;
    let flagged = false;
    for (const fill of texts) {
        const slot = slotAt(slots, fill.i, "text");
        if (!slot) {
            notes.push("A mapped text box is missing from this page.");
            flagged = true;
            continue;
        }
        const node = slot.node as TextNode;
        const box = fresh ? snapshotBox(slot) : (loadBox(node) ?? snapshotBox(slot));
        if (!fresh) restoreScale(node);
        const error = fillText(node, fill, fresh);
        if (error) {
            notes.push(`A text box ${error}.`);
            flagged = true;
            continue;
        }
        if (fresh) saveBox(node, box);
        const fit = fitText(slot, box, minRatio, fill.el);
        if (fit.status === "fitted") fitted = true;
        if (fit.overflow) overflow.push(fit.overflow);
    }
    for (const image of images) {
        const slot = slotAt(slots, image.i, "image");
        const bitmap = bitmaps.get(image.i);
        if (!slot) {
            notes.push("A mapped image slot is missing from this page.");
            flagged = true;
        } else if (bitmap) {
            placeImage(slot, bitmap);
        } else {
            flagged = true;
        }
    }
    const status: RecordStatus = overflow.length || flagged ? "flagged" : fitted ? "fitted" : "ok";
    return { status, overflow };
}

function failed(reason: string, pageName = ""): RecordResult {
    return { ok: false, pageId: "", pageName, pageNumber: 0, status: "flagged", overflow: [], notes: [], reason };
}

async function generateRecord(input: GenerateInput): Promise<RecordResult> {
    const notes: string[] = [];
    const master = findPage(input.masterId);
    if (!master) return failed("master-missing", input.pageName);
    if (pages().length >= PAGE_LIMIT) return failed("page-limit", input.pageName);
    let pageId = "";
    let outcome: FillOutcome = { status: "flagged", overflow: [] };
    try {
        await editor.documentRoot.pages.visitPages([master], async activeMaster => {
            const bitmaps = await loadBitmaps(input.images, notes);
            const page = activeMaster.cloneInPlace();
            pageId = page.id;
            const after = input.afterPageId ? findPage(input.afterPageId) : undefined;
            if (after && after.id !== activeMaster.id && after.id !== page.id) {
                try {
                    editor.documentRoot.pages.moveAfter(page, after);
                } catch {
                    // Order is cosmetic; keep going.
                }
            }
            page.name = input.pageName;
            // The copy may carry the master's binding data: a generated page is never a master.
            page.addOnData.removeItem(KEY_BINDING);
            outcome = fillPage(page, input.texts, input.images, bitmaps, input.minRatio, true, notes);
            writeRecord(page, { m: input.masterId, ...input.meta, s: outcome.status });
        });
    } catch (error) {
        if (isCancel(error)) return failed("cancelled", input.pageName);
        if (!pageId) return failed(pages().length >= PAGE_LIMIT ? "page-limit" : "failed", input.pageName);
        console.error("[Manifold] filling a page failed", error);
        notes.push(`Something went wrong while filling this page (${describeError(error)}).`);
        outcome = { status: "flagged", overflow: [] };
    }
    return {
        ok: true,
        pageId,
        pageName: input.pageName,
        pageNumber: pageNumber(pageId),
        status: outcome.status,
        overflow: outcome.overflow,
        notes
    };
}

async function updateRecord(input: UpdateInput): Promise<RecordResult> {
    const notes: string[] = [];
    const page = findPage(input.pageId);
    if (!page) return failed("page-missing", input.pageName);
    const tag = readRecord(page);
    let outcome: FillOutcome = { status: "flagged", overflow: [] };
    try {
        await editor.documentRoot.pages.visitPages([page], async active => {
            const bitmaps = await loadBitmaps(input.images, notes);
            active.name = input.pageName;
            outcome = fillPage(active, input.texts, input.images, bitmaps, input.minRatio, false, notes);
        });
        writeRecord(page, { m: tag?.m ?? "", ...input.meta, s: outcome.status });
    } catch (error) {
        if (isCancel(error)) return failed("cancelled", input.pageName);
        console.error("[Manifold] updating a page failed", error);
        notes.push(`Something went wrong while updating this page (${describeError(error)}).`);
    }
    return {
        ok: true,
        pageId: page.id,
        pageName: input.pageName,
        pageNumber: pageNumber(page.id),
        status: outcome.status,
        overflow: outcome.overflow,
        notes
    };
}

async function applyShortened(pageId: string, items: { el: string; i: number; text: string }[], minRatio: number) {
    const page = findPage(pageId);
    if (!page) return failed("page-missing");
    const notes: string[] = [];
    const overflow: OverflowItem[] = [];
    try {
        await editor.documentRoot.pages.visitPages([page], active => {
            const slots = fillableSlots(active);
            for (const item of items) {
                const slot = slotAt(slots, item.i, "text");
                if (!slot) continue;
                const node = slot.node as TextNode;
                const box = loadBox(node) ?? snapshotBox(slot);
                restoreScale(node);
                const error = fillText(node, { el: item.el, i: item.i, text: item.text }, false);
                if (error) {
                    notes.push(`A text box ${error}.`);
                    continue;
                }
                const fit = fitText(slot, box, minRatio, item.el);
                if (fit.overflow) overflow.push(fit.overflow);
            }
        });
    } catch (error) {
        if (isCancel(error)) return failed("cancelled", page.name ?? "");
        console.error("[Manifold] applyShortened failed", error);
        notes.push(`The shorter text couldn't be applied (${describeError(error)}). Edit it on the page.`);
    }
    const status: RecordStatus = overflow.length || notes.length ? "flagged" : "shortened";
    const tag = readRecord(page);
    if (tag) writeRecord(page, { ...tag, s: status });
    return {
        ok: true,
        pageId,
        pageName: page.name ?? "",
        pageNumber: pageNumber(pageId),
        status,
        overflow,
        notes
    } satisfies RecordResult;
}

async function checkBrand(pageIds: string[], profile: Parameters<DocumentSandboxApi["checkBrand"]>[1]) {
    const targets = pageIds.map(findPage).filter((p): p is PageNode => Boolean(p));
    const reports: BrandReport[] = [];
    if (!targets.length) return reports;
    await editor.documentRoot.pages.visitPages(targets, page => {
        reports.push({ pageId: page.id, issues: checkPage(page, profile) });
    });
    return reports;
}

async function fixTextColors(pageIds: string[], colors: string[]) {
    const targets = pageIds.map(findPage).filter((p): p is PageNode => Boolean(p));
    let fixed = 0;
    if (targets.length) {
        await editor.documentRoot.pages.visitPages(targets, page => {
            fixed += fixPageTextColors(page, colors);
        });
    }
    return { fixed };
}

async function goToPage(pageId: string) {
    const page = findPage(pageId);
    if (!page) return { ok: false };
    try {
        // Documented way to change the current page: bring content on that page into view.
        await editor.documentRoot.pages.visitPages([page], active => {
            const artboard = active.artboards.first;
            if (artboard) viewport.bringIntoView(artboard);
        });
        return { ok: true };
    } catch {
        return { ok: false };
    }
}

/** Brings one element of the master page into view and selects it, so the user can see which element a field is. */
async function showElement(pageId: string, elementId: string, index: number, kind: ElementKind) {
    const page = findPage(pageId);
    if (!page) return { ok: false };
    let ok = false;
    try {
        await editor.documentRoot.pages.visitPages([page], active => {
            const slots = fillableSlots(active);
            const slot = slots.find(s => s.node.id === elementId) ?? slotAt(slots, index, kind);
            if (!slot) return;
            // Make the master the current page, select the element, then scroll it into view.
            const artboard = active.artboards.first;
            if (artboard) viewport.bringIntoView(artboard);
            try {
                editor.context.selection = slot.node;
            } catch {
                // Locked elements can't be selected; showing the page is enough.
            }
            const selected = editor.context.selection[0];
            if (selected) viewport.bringIntoView(selected);
            ok = true;
        });
    } catch (error) {
        console.error("[Manifold] showElement failed", error);
    }
    return { ok };
}

/** Ids of the selected nodes plus a few parent levels (an image may be selected inside its container). */
async function selectedIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const node of editor.context.selection) {
        let current: BaseNode | undefined = node;
        for (let depth = 0; current && depth < 4; depth++) {
            ids.add(current.id);
            current = current.parent;
        }
    }
    return [...ids];
}

const sandboxApi: DocumentSandboxApi = {
    ping: async () => "pong",
    getDocState: async (masterHint?: string) => getDocState(masterHint),
    scanMaster,
    saveBinding,
    clearBinding,
    generateRecord,
    updateRecord,
    applyShortened,
    checkBrand,
    fixTextColors,
    goToPage,
    showElement,
    selectedIds
};

runtime.exposeApi(sandboxApi);
