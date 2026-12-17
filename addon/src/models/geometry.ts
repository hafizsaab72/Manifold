// Pure helpers for describing where an element sits on its page. Shared by the sandbox and the panel.

/** Axis-aligned box as fractions (0..1) of the artboard it sits on. */
export interface RelBox {
    x: number;
    y: number;
    w: number;
    h: number;
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** Box from corner points in artboard coordinates, clamped to the artboard and rounded to 4 decimals. */
export function relBox(points: { x: number; y: number }[], width: number, height: number): RelBox | undefined {
    if (!points.length || !(width > 0) || !(height > 0)) return undefined;
    const xs = points.map(p => p.x);
    const ys = points.map(p => p.y);
    const x0 = clamp01(Math.min(...xs) / width);
    const y0 = clamp01(Math.min(...ys) / height);
    const x1 = clamp01(Math.max(...xs) / width);
    const y1 = clamp01(Math.max(...ys) / height);
    if (x1 <= x0 || y1 <= y0) return undefined;
    const r = (n: number) => Math.round(n * 10_000) / 10_000;
    return { x: r(x0), y: r(y0), w: r(x1 - x0), h: r(y1 - y0) };
}

/** Plain-language position of a box's centre on its page, e.g. "top left", "centre", "bottom". */
export function positionLabel(box: RelBox | undefined): string {
    if (!box) return "";
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    if (box.w >= 0.9 && box.h >= 0.9) return "full page";
    const row = cy < 1 / 3 ? "top" : cy > 2 / 3 ? "bottom" : "middle";
    const col = cx < 1 / 3 ? "left" : cx > 2 / 3 ? "right" : "centre";
    if (row === "middle" && col === "centre") return "centre";
    if (row === "middle") return `middle ${col}`;
    if (col === "centre") return row;
    return `${row} ${col}`;
}

/** Pixel crop for a box on a rendered image of the artboard, padded a little and kept inside the image. */
export function cropRect(box: RelBox, imageWidth: number, imageHeight: number, pad = 0.02) {
    const x = Math.max(0, Math.floor((box.x - pad) * imageWidth));
    const y = Math.max(0, Math.floor((box.y - pad) * imageHeight));
    const right = Math.min(imageWidth, Math.ceil((box.x + box.w + pad) * imageWidth));
    const bottom = Math.min(imageHeight, Math.ceil((box.y + box.h + pad) * imageHeight));
    return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
}
