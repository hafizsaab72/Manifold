// Copy-fitting math shared by the sandbox (which measures) and the tests. No SDK imports.

/** Default smallest font size, as a fraction of the original size. */
export const DEFAULT_MIN_RATIO = 0.7;

/** Clamp a user-entered minimum (in percent or as a fraction) to 0.5..1. */
export function normalizeMinRatio(value: number): number {
    if (!Number.isFinite(value)) return DEFAULT_MIN_RATIO;
    const fraction = value > 1 ? value / 100 : value;
    return Math.min(1, Math.max(0.5, Math.round(fraction * 100) / 100));
}

export interface Box {
    width: number;
    height: number;
}

/** Tolerance so rounding in the layout engine doesn't count as overflow. */
export const FIT_TOLERANCE = 1.03;

/**
 * Does a measured text block fit its box?
 * - autoWidth (point text) can grow sideways: only the width counts.
 * - autoHeight grows downwards: only the height counts.
 */
export function fitsBox(layout: "autoWidth" | "autoHeight", measured: Box, box: Box): boolean {
    if (layout === "autoWidth") return measured.width <= box.width * FIT_TOLERANCE;
    return measured.height <= box.height * FIT_TOLERANCE;
}

/**
 * Space for point text, which grows sideways from its anchor. Uses the free space on the artboard
 * (keeping a 5% margin) and never less than the master width.
 */
export function allowedWidth(
    masterWidth: number,
    artboardWidth: number,
    left: number,
    align: "left" | "center" | "right" = "left"
): number {
    const margin = artboardWidth * 0.05;
    let space: number;
    if (align === "center") space = artboardWidth - 2 * margin;
    else if (align === "right") space = left + masterWidth - margin;
    else space = artboardWidth - margin - left;
    return Math.max(masterWidth, space);
}

/**
 * Rough number of characters that fit an area text frame. Average glyph width is ~0.52 em and line
 * height ~1.2 em for common sans and serif faces.
 */
export function estimateAreaCapacity(box: Box, fontSize: number): number {
    if (fontSize <= 0 || box.width <= 0 || box.height <= 0) return 0;
    const perLine = Math.max(1, Math.floor(box.width / (fontSize * 0.52)));
    const lines = Math.max(1, Math.floor(box.height / (fontSize * 1.2)));
    return perLine * lines;
}

/**
 * Character budget for shortening: scale the current length by how much too big the text is at the
 * smallest allowed size, with a 5% safety margin. `overflowFactor` = measured size / allowed size (> 1).
 */
export function charBudget(currentLength: number, overflowFactor: number): number {
    if (overflowFactor <= 1) return currentLength;
    return Math.max(4, Math.floor((currentLength / overflowFactor) * 0.95));
}

/**
 * Binary search for the largest scale in [minRatio, 1] at which `fits(scale)` is true.
 * `fits` applies the scale and measures. Returns the chosen scale and whether it fits; the caller
 * must re-apply the returned scale (the last probe may have been a different one).
 */
export function searchScale(
    minRatio: number,
    fits: (scale: number) => boolean,
    steps = 7
): { scale: number; fits: boolean } {
    if (fits(1)) return { scale: 1, fits: true };
    if (!fits(minRatio)) return { scale: minRatio, fits: false };
    let lo = minRatio;
    let hi = 1;
    for (let i = 0; i < steps; i++) {
        const mid = (lo + hi) / 2;
        if (fits(mid)) lo = mid;
        else hi = mid;
    }
    return { scale: Math.floor(lo * 1000) / 1000, fits: true };
}

/** Scale font sizes, never below 1 pt, rounded to 0.1 pt. */
export function scaledSize(size: number, scale: number): number {
    return Math.max(1, Math.round(size * scale * 10) / 10);
}
