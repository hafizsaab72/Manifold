import { describe, expect, it } from "vitest";
import { allowedWidth, charBudget, estimateAreaCapacity, fitsBox, movableWidth, normalizeMinRatio, placeLeft, scaledSize, searchScale } from "../src/models/fit";

describe("fitting math", () => {
    it("normalises the minimum ratio", () => {
        expect(normalizeMinRatio(70)).toBe(0.7);
        expect(normalizeMinRatio(0.8)).toBe(0.8);
        expect(normalizeMinRatio(20)).toBe(0.5);
        expect(normalizeMinRatio(150)).toBe(1);
        expect(normalizeMinRatio(Number.NaN)).toBe(0.7);
    });
    it("checks the right dimension per layout", () => {
        expect(fitsBox("autoWidth", { width: 100, height: 999 }, { width: 100, height: 10 })).toBe(true);
        expect(fitsBox("autoHeight", { width: 999, height: 102 }, { width: 10, height: 100 })).toBe(true);
        expect(fitsBox("autoHeight", { width: 10, height: 110 }, { width: 10, height: 100 })).toBe(false);
    });
    it("gives point text the free artboard width by alignment", () => {
        expect(allowedWidth(400, 1080, 340, "center")).toBe(972);
        expect(allowedWidth(400, 1080, 100, "left")).toBe(926);
        expect(allowedWidth(400, 1080, 600, "right")).toBeCloseTo(946);
        expect(allowedWidth(1000, 1080, 40, "center")).toBe(1000);
    });
    it("gives movable point text the artboard minus margins", () => {
        expect(movableWidth({ l: 162.6, w: 75, aw: 400, al: "l" })).toBe(360);
        expect(movableWidth({ l: 5, w: 395, aw: 400 })).toBe(395);
    });
    it("keeps a centred-looking left-aligned title centred (real Adobe Express case)", () => {
        // "Title" from the Text panel: left-aligned, left edge 162.6, ~75 wide, on a 400 artboard.
        const box = { l: 162.6, w: 75, aw: 400, al: "l" };
        expect(placeLeft(box, 227)).toBeCloseTo(86.5, 1);
        expect(placeLeft(box, 360)).toBeCloseTo(20, 5);
        expect(placeLeft(box, 500)).toBe(20);
    });
    it("keeps left, centre and right anchors and slides back inside the margins", () => {
        expect(placeLeft({ l: 40, w: 100, aw: 400, al: "l" }, 200)).toBe(40);
        expect(placeLeft({ l: 40, w: 100, aw: 400, al: "l" }, 345)).toBe(35);
        expect(placeLeft({ l: 150, w: 100, aw: 400, al: "c" }, 160)).toBe(120);
        expect(placeLeft({ l: 260, w: 100, aw: 400, al: "r" }, 200)).toBe(160);
        expect(placeLeft({ l: 260, w: 100, aw: 400, al: "r" }, 350)).toBe(20);
    });
    it("estimates area capacity and character budgets", () => {
        expect(estimateAreaCapacity({ width: 520, height: 120 }, 20)).toBe(50 * 5);
        expect(estimateAreaCapacity({ width: 0, height: 10 }, 20)).toBe(0);
        expect(charBudget(200, 2)).toBe(95);
        expect(charBudget(50, 0.9)).toBe(50);
        expect(charBudget(5, 10)).toBe(4);
    });
    it("binary-searches the largest fitting scale", () => {
        const probes: number[] = [];
        const r = searchScale(0.7, s => {
            probes.push(s);
            return s <= 0.83;
        });
        expect(r.fits).toBe(true);
        expect(r.scale).toBeGreaterThan(0.81);
        expect(r.scale).toBeLessThanOrEqual(0.83);
        expect(searchScale(0.7, () => true)).toEqual({ scale: 1, fits: true });
        expect(searchScale(0.7, () => false)).toEqual({ scale: 0.7, fits: false });
        expect(probes.length).toBeLessThan(12);
    });
    it("scales sizes with a 1 pt floor", () => {
        expect(scaledSize(40, 0.7)).toBe(28);
        expect(scaledSize(1, 0.5)).toBe(1);
    });
});
