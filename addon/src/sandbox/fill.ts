import { constants } from "express-document-sdk";
import type { BitmapImage, CharacterStylesRange, TextNode } from "express-document-sdk";
import type { OverflowItem, TextFill } from "../models/DocumentSandboxApi";
import {
    allowedWidth,
    charBudget,
    estimateAreaCapacity,
    FIT_TOLERANCE,
    movableWidth,
    placeLeft,
    scaledSize,
    searchScale
} from "../models/fit";
import { tokenEdits } from "../models/tokens";
import { KEY_BOX, KEY_SCALE, layoutKind, maxFontSize, readJson, type Slot } from "./nodes";

// Text strategies follow the cookbook (section 3.2): replaceText with two arguments keeps the first
// character's style; multi-style text is remapped proportionally; {{tokens}} are replaced in place.

/** The master element's box, saved on generated nodes so Refresh can fit against it later. */
export interface SavedBox {
    w: number;
    h: number;
    /** Left edge inside the artboard. */
    l: number;
    /** Artboard width. */
    aw: number;
    lay: string;
    /** Alignment: l | c | r. */
    al?: string;
}

export function snapshotBox(slot: Slot): SavedBox {
    const node = slot.node as TextNode;
    const local = node.boundsLocal;
    let left = 0;
    try {
        left = node.boundsInNode(slot.artboard).x;
    } catch {
        left = 0;
    }
    const a = node.textAlignment;
    const al = a === constants.TextAlignment.center ? "c" : a === constants.TextAlignment.right ? "r" : "l";
    return { w: local.width, h: local.height, l: left, aw: slot.artboard.width, lay: layoutKind(node), al };
}

export function saveBox(node: TextNode, box: SavedBox): void {
    const value = JSON.stringify({
        w: Math.round(box.w * 10) / 10,
        h: Math.round(box.h * 10) / 10,
        l: Math.round(box.l),
        aw: Math.round(box.aw),
        lay: box.lay,
        al: box.al
    });
    if (node.addOnData.remainingQuota.sizeInBytes > value.length + 16) node.addOnData.setItem(KEY_BOX, value);
}

export function loadBox(node: TextNode): SavedBox | null {
    return readJson<SavedBox>(node.addOnData.getItem(KEY_BOX));
}

/** Undo an earlier shrink (Refresh), so fitting starts from the master's sizes again. */
export function restoreScale(node: TextNode): void {
    const k = Number(node.addOnData.getItem(KEY_SCALE) ?? "1");
    if (!(k > 0 && k < 1)) return;
    if (node.fullContent.hasUnavailableFonts()) return;
    applyScale(node, snapshotSizes(node), 1 / k);
    node.addOnData.removeItem(KEY_SCALE);
}

interface SizeRun {
    start: number;
    length: number;
    size: number;
}

function snapshotSizes(node: TextNode): SizeRun[] {
    let start = 0;
    return node.fullContent.characterStyleRanges.map(r => {
        const run = { start, length: r.length, size: r.fontSize };
        start += r.length;
        return run;
    });
}

function applyScale(node: TextNode, runs: SizeRun[], scale: number): void {
    const m = node.fullContent;
    for (const run of runs) {
        if (run.length <= 0) continue;
        m.applyCharacterStyles({ fontSize: scale === 1 ? run.size : scaledSize(run.size, scale) }, { start: run.start, length: run.length });
    }
}

/** Strategy B: several styled runs and a length change -> remap runs proportionally. */
function replaceRemapStyles(node: TextNode, newText: string): void {
    const m = node.fullContent;
    const saved: readonly CharacterStylesRange[] = m.characterStyleRanges;
    const oldLen = m.text.length || 1;
    const newLen = newText.length;
    m.text = newText;
    if (newLen === 0) return;
    let used = 0;
    const lengths = saved.map((r, i) => {
        if (i === saved.length - 1) return Math.max(0, newLen - used);
        const l = Math.max(1, Math.round((r.length / oldLen) * newLen));
        used += l;
        return l;
    });
    let start = 0;
    saved.forEach((r, i) => {
        const length = Math.min(lengths[i], newLen - start);
        if (length <= 0) return;
        const { length: _l, font, ...rest } = r;
        m.applyCharacterStyles(font.availableForEditing ? { ...rest, font } : rest, { start, length });
        start += length;
    });
}

/**
 * Puts the record's text into a text node. Returns an error message, or null on success.
 * `freshCopy` is true for a page that still has the master's text (tokens can be replaced in place).
 */
export function fillText(node: TextNode, fill: TextFill, freshCopy: boolean): string | null {
    const m = node.fullContent;
    if (m.hasUnavailableFonts()) return "uses a font you can't edit, so it was left as is";
    if (freshCopy && fill.tokens) {
        for (const edit of tokenEdits(m.text, fill.tokens)) {
            if (edit.value) m.replaceText(edit.value, { start: edit.start, length: edit.length });
            else m.deleteText({ start: edit.start, length: edit.length });
        }
        return null;
    }
    if (m.text === fill.text) return null;
    if (!fill.text) {
        m.text = "";
        return null;
    }
    if (m.characterStyleRanges.length <= 1) m.replaceText(fill.text, { start: 0, length: m.text.length });
    else replaceRemapStyles(node, fill.text);
    return null;
}

export interface FitResult {
    status: "ok" | "fitted" | "overflow" | "skipped";
    scale: number;
    overflow?: OverflowItem;
}

/**
 * Copy fitting (cookbook 3.4, approach 2): shrink font size until the text fits the master box,
 * down to `minRatio`. There is no stable overflow API, so point and auto-height text are measured
 * with boundsLocal, and area text uses a character-capacity estimate.
 */
export function fitText(slot: Slot, box: SavedBox, minRatio: number, el: string): FitResult {
    const node = slot.node as TextNode;
    const m = node.fullContent;
    if (m.hasUnavailableFonts() || box.lay === "unsupported" || !m.text) return { status: "skipped", scale: 1 };
    const runs = snapshotSizes(node);
    const base = maxFontSize(node);

    let measure: (scale: number) => number; // overflow factor at a scale: <= 1 means it fits
    if (box.lay === "area") {
        measure = scale => m.text.length / Math.max(1, estimateAreaCapacity({ width: box.w, height: box.h }, base * scale));
    } else if (box.lay === "autoWidth") {
        // Point text keeps its left edge when the text changes, so it grows to the right. When the
        // node sits directly on the artboard it can be slid back into place (see placeLeft), which
        // gives it the full safe width before any shrinking.
        const movable = canReposition(slot);
        const align = box.al === "c" ? "center" : box.al === "r" ? "right" : "left";
        const limit = movable ? movableWidth(box) : allowedWidth(box.w, box.aw, box.l, align);
        measure = scale => {
            applyScale(node, runs, scale);
            if (movable) reposition(slot, box);
            return node.boundsLocal.width / Math.max(1, limit);
        };
    } else {
        measure = scale => {
            applyScale(node, runs, scale);
            return node.boundsLocal.height / Math.max(1, box.h);
        };
    }
    const fits = (scale: number) => measure(scale) <= (box.lay === "area" ? 1 : FIT_TOLERANCE);

    const result = searchScale(minRatio, fits);
    if (box.lay !== "area" || result.scale < 1) applyScale(node, runs, result.scale);
    if (box.lay === "autoWidth" && canReposition(slot)) reposition(slot, box);
    if (result.scale < 1) node.addOnData.setItem(KEY_SCALE, String(result.scale));
    else node.addOnData.removeItem(KEY_SCALE);

    if (result.fits) return { status: result.scale < 1 ? "fitted" : "ok", scale: result.scale };
    const factor = measure(result.scale);
    if (box.lay !== "area") applyScale(node, runs, result.scale);
    if (box.lay === "autoWidth" && canReposition(slot)) reposition(slot, box);
    return {
        status: "overflow",
        scale: result.scale,
        overflow: { el, i: slot.index, text: m.text, maxChars: charBudget(m.text.length, factor) }
    };
}

/** Only nodes placed directly on the artboard are moved: inside a group, translation is in the group's space. */
function canReposition(slot: Slot): boolean {
    const parent = slot.node.parent;
    return !!parent && parent.id === slot.artboard.id;
}

/** Slides point text sideways so it keeps the designer's anchor and stays inside the margins. */
export function reposition(slot: Slot, box: SavedBox): void {
    const node = slot.node as TextNode;
    let bounds: { x: number; width: number };
    try {
        bounds = node.boundsInNode(slot.artboard);
    } catch {
        return;
    }
    const left = placeLeft({ l: box.l, w: box.w, aw: box.aw, al: box.al }, bounds.width);
    const dx = left - bounds.x;
    if (Math.abs(dx) < 0.5) return;
    const t = node.translation;
    node.translation = { x: t.x + dx, y: t.y };
}

export function placeImage(slot: Slot, bitmap: BitmapImage): void {
    (slot.node as { replaceMedia(media: BitmapImage): void }).replaceMedia(bitmap);
}
