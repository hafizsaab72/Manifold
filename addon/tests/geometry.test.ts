import { describe, expect, it } from "vitest";
import { cropRect, positionLabel, relBox } from "../src/models/geometry";

describe("relBox", () => {
    it("turns corner points into fractions of the artboard", () => {
        const box = relBox(
            [
                { x: 100, y: 50 },
                { x: 300, y: 50 },
                { x: 300, y: 250 },
                { x: 100, y: 250 }
            ],
            1000,
            500
        );
        expect(box).toEqual({ x: 0.1, y: 0.1, w: 0.2, h: 0.4 });
    });

    it("clamps boxes that hang off the artboard", () => {
        const box = relBox(
            [
                { x: -100, y: -100 },
                { x: 200, y: 200 }
            ],
            400,
            400
        );
        expect(box).toEqual({ x: 0, y: 0, w: 0.5, h: 0.5 });
    });

    it("returns undefined for empty or degenerate input", () => {
        expect(relBox([], 100, 100)).toBeUndefined();
        expect(relBox([{ x: 10, y: 10 }], 100, 100)).toBeUndefined();
        expect(relBox([{ x: 0, y: 0 }, { x: 10, y: 10 }], 0, 100)).toBeUndefined();
    });
});

describe("positionLabel", () => {
    it("names the nine regions of the page", () => {
        expect(positionLabel({ x: 0.05, y: 0.05, w: 0.1, h: 0.1 })).toBe("top left");
        expect(positionLabel({ x: 0.45, y: 0.05, w: 0.1, h: 0.1 })).toBe("top");
        expect(positionLabel({ x: 0.85, y: 0.05, w: 0.1, h: 0.1 })).toBe("top right");
        expect(positionLabel({ x: 0.05, y: 0.45, w: 0.1, h: 0.1 })).toBe("middle left");
        expect(positionLabel({ x: 0.45, y: 0.45, w: 0.1, h: 0.1 })).toBe("centre");
        expect(positionLabel({ x: 0.85, y: 0.45, w: 0.1, h: 0.1 })).toBe("middle right");
        expect(positionLabel({ x: 0.05, y: 0.85, w: 0.1, h: 0.1 })).toBe("bottom left");
        expect(positionLabel({ x: 0.45, y: 0.85, w: 0.1, h: 0.1 })).toBe("bottom");
        expect(positionLabel({ x: 0.85, y: 0.85, w: 0.1, h: 0.1 })).toBe("bottom right");
    });

    it("recognises a full-page background", () => {
        expect(positionLabel({ x: 0, y: 0, w: 1, h: 1 })).toBe("full page");
    });

    it("is empty without a box", () => {
        expect(positionLabel(undefined)).toBe("");
    });
});

describe("cropRect", () => {
    it("maps a box to pixels with padding, inside the image", () => {
        expect(cropRect({ x: 0.5, y: 0.5, w: 0.25, h: 0.25 }, 400, 200, 0)).toEqual({ x: 200, y: 100, width: 100, height: 50 });
        const edge = cropRect({ x: 0, y: 0, w: 1, h: 1 }, 400, 200);
        expect(edge).toEqual({ x: 0, y: 0, width: 400, height: 200 });
    });
});
