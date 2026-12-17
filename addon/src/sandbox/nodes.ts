import { constants, editor } from "express-document-sdk";
import type {
    ActivePageNode,
    ArtboardNode,
    GridCellNode,
    MediaContainerNode,
    Node,
    PageNode,
    TextNode,
    VisualNode
} from "express-document-sdk";
import type { ElementInfo, TextLayoutKind } from "../models/DocumentSandboxApi";
import { positionLabel, relBox, type RelBox } from "../models/geometry";
import { tokenNames } from "../models/tokens";

// Stable APIs only: allChildren walk (no allDescendants), PageNode metadata, ActivePageNode content.

export const KEY_BINDING = "mf:bind";
export const KEY_RECORD = "mf:rec";
export const KEY_FIELD = "mf:f";
export const KEY_SCALE = "mf:k";
export const KEY_BOX = "mf:b";

const T = constants.SceneNodeType;

export const isText = (n: Node): n is TextNode => n.type === T.text;
export const isMediaContainer = (n: Node): n is MediaContainerNode => n.type === T.mediaContainer;
export const isGridCell = (n: Node): n is GridCellNode => n.type === T.gridCell;

/** Image slot: a media container (or grid cell) that holds an image, not a video. */
export function isImageSlot(n: Node): n is MediaContainerNode | GridCellNode {
    if (!isMediaContainer(n) && !isGridCell(n)) return false;
    try {
        return n.mediaRectangle?.type === T.imageRectangle;
    } catch {
        return false;
    }
}

/** Depth-first walk over allChildren. Text and media containers are leaves for our purposes. */
export function* walk(root: VisualNode): Generator<Node> {
    for (const child of root.allChildren) {
        const n = child as Node;
        yield n;
        if (isText(n) || isMediaContainer(n) || isGridCell(n)) continue;
        yield* walk(n as unknown as VisualNode);
    }
}

/**
 * Walks the content of an active page. Large Document Support: callers pass the ActivePageNode they get
 * from a visitPages callback (or editor.context.currentPage), never a PageNode, and keep no node after it.
 */
export function* walkPage(page: ActivePageNode): Generator<{ node: Node; artboard: ArtboardNode; artboardIndex: number }> {
    let artboardIndex = 0;
    for (const artboard of page.artboards) {
        for (const node of walk(artboard)) yield { node, artboard, artboardIndex };
        artboardIndex += 1;
    }
}

export interface Slot {
    node: TextNode | MediaContainerNode | GridCellNode;
    artboard: ArtboardNode;
    artboardIndex: number;
    kind: "text" | "image";
    index: number;
}

/** Where a slot sits on its artboard, as fractions of the artboard (rotation is ignored). */
export function slotBox(slot: Slot): RelBox | undefined {
    try {
        const b = slot.node.boundsLocal;
        const corners = [
            { x: b.x, y: b.y },
            { x: b.x + b.width, y: b.y },
            { x: b.x, y: b.y + b.height },
            { x: b.x + b.width, y: b.y + b.height }
        ].map(p => slot.node.localPointInNode(p, slot.artboard));
        return relBox(corners, slot.artboard.width, slot.artboard.height);
    } catch {
        return undefined;
    }
}

/**
 * Fillable elements in walk order. Threaded text frames share one text model: only the first frame
 * of each model is listed, so a model is filled once.
 */
export function fillableSlots(page: ActivePageNode): Slot[] {
    const slots: Slot[] = [];
    const models = new Set<string>();
    for (const { node, artboard, artboardIndex } of walkPage(page)) {
        if (isText(node)) {
            const modelId = node.fullContent.id;
            if (models.has(modelId)) continue;
            models.add(modelId);
            slots.push({ node, artboard, artboardIndex, kind: "text", index: slots.length });
        } else if (isImageSlot(node)) {
            slots.push({ node, artboard, artboardIndex, kind: "image", index: slots.length });
        }
    }
    return slots;
}

/** Finds a slot by walk index, checking the kind still matches. */
export function slotAt(slots: Slot[], index: number, kind: "text" | "image"): Slot | undefined {
    const slot = slots[index];
    return slot && slot.kind === kind ? slot : undefined;
}

export function layoutKind(node: TextNode): TextLayoutKind {
    const type = node.layout.type;
    if (type === constants.TextLayout.autoWidth) return "autoWidth";
    if (type === constants.TextLayout.autoHeight) return "autoHeight";
    if (type === constants.TextLayout.area) return "area";
    return "unsupported";
}

export function maxFontSize(node: TextNode): number {
    let size = 0;
    for (const r of node.fullContent.characterStyleRanges) size = Math.max(size, r.fontSize);
    return size;
}

function oneLine(text: string, max: number): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function describeSlots(slots: Slot[]): ElementInfo[] {
    let texts = 0;
    let images = 0;
    return slots.map(slot => {
        const boundColumn = slot.node.addOnData.getItem(KEY_FIELD) ?? undefined;
        const box = slotBox(slot);
        const where = positionLabel(box);
        const place = { box, artboard: slot.artboardIndex, where: where || undefined };
        if (slot.kind === "text") {
            const node = slot.node as TextNode;
            const text = node.fullContent.text;
            const bounds = node.boundsLocal;
            const layout = layoutKind(node);
            let issue: string | undefined;
            if (node.fullContent.hasUnavailableFonts()) issue = "Uses a font you can't edit, so it will stay as is.";
            else if (layout === "unsupported") issue = "Uses a curved or auto-fit text style. Text is filled but not resized.";
            texts += 1;
            return {
                id: node.id,
                kind: "text",
                index: slot.index,
                name: `Text ${texts}`,
                preview: oneLine(text, 120) || "(empty text)",
                text: text.slice(0, 2000),
                tokens: tokenNames(text),
                boundColumn,
                layout,
                fontSize: maxFontSize(node),
                width: Math.round(bounds.width),
                height: Math.round(bounds.height),
                issue,
                ...place
            } satisfies ElementInfo;
        }
        const bounds = slot.node.boundsLocal;
        images += 1;
        const size = `${Math.round(bounds.width)} × ${Math.round(bounds.height)}`;
        return {
            id: slot.node.id,
            kind: "image",
            index: slot.index,
            name: `Image ${images}`,
            preview: where ? `${where[0].toUpperCase()}${where.slice(1)} of the page · ${size}` : `Image · ${size}`,
            text: "",
            tokens: [],
            boundColumn,
            width: Math.round(bounds.width),
            height: Math.round(bounds.height),
            ...place
        } satisfies ElementInfo;
    });
}

export function pages(): PageNode[] {
    return [...editor.documentRoot.pages.toArray()];
}

export function findPage(id: string): PageNode | undefined {
    return pages().find(p => p.id === id);
}

export function pageNumber(id: string): number {
    return pages().findIndex(p => p.id === id) + 1;
}

/** UTF-8 byte length without TextEncoder (not available in the document sandbox). */
export function utf8Bytes(value: string): number {
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) {
            bytes += 4;
            i++;
        } else bytes += 3;
    }
    return bytes;
}

export function readJson<T>(raw: string | undefined): T | null {
    if (!raw) return null;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}
