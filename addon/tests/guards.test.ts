import { describe, expect, it } from "vitest";
import { installCopyGuards, isEditable } from "../src/ui/lib/guards";

/** Minimal stand-in for the panel document (tests run in Node, without a DOM). */
function fakeDocument(activeElement: unknown = null) {
    const target = new EventTarget();
    const classes = new Set<string>();
    let removed = 0;
    const doc = Object.assign(target, {
        activeElement,
        documentElement: { classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) } },
        getSelection: () => ({ anchorNode: null, removeAllRanges: () => (removed += 1) })
    });
    return { doc: doc as unknown as Document, classes, removedCount: () => removed };
}

const field = { isContentEditable: false, closest: () => ({}) };
const label = { isContentEditable: false, closest: () => null };

describe("isEditable", () => {
    it("allows form fields and contenteditable", () => {
        expect(isEditable(field as unknown as EventTarget)).toBe(true);
        expect(isEditable({ isContentEditable: true, closest: () => null } as unknown as EventTarget)).toBe(true);
    });

    it("rejects plain panel text and non-elements", () => {
        expect(isEditable(label as unknown as EventTarget)).toBe(false);
        expect(isEditable(null)).toBe(false);
        expect(isEditable({} as EventTarget)).toBe(false);
    });
});

describe("installCopyGuards", () => {
    it("blocks copy, cut and drag of panel text", () => {
        const { doc, classes, removedCount } = fakeDocument();
        const remove = installCopyGuards(doc);
        expect(classes.has("no-copy")).toBe(true);
        for (const type of ["copy", "cut", "dragstart", "selectstart"]) {
            const event = new Event(type, { cancelable: true });
            doc.dispatchEvent(event);
            expect(event.defaultPrevented, type).toBe(true);
        }
        expect(removedCount()).toBe(2);
        remove();
        expect(classes.has("no-copy")).toBe(false);
        const after = new Event("copy", { cancelable: true });
        doc.dispatchEvent(after);
        expect(after.defaultPrevented).toBe(false);
    });

    it("lets the user copy from a focused form field", () => {
        const { doc } = fakeDocument(field);
        const remove = installCopyGuards(doc);
        const event = new Event("copy", { cancelable: true });
        doc.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        remove();
    });
});
