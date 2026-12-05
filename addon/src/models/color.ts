// Colour helpers shared by the sandbox (brand checks) and the panel (brand rules form). No SDK imports.

export interface Rgb {
    red: number;
    green: number;
    blue: number;
}

/** "#abc", "abc", "#AABBCC", "#AABBCCFF" -> "#AABBCC". Returns null when invalid. */
export function normalizeHex(value: string): string | null {
    const raw = value.trim().replace(/^#/, "");
    let hex = raw;
    if (/^[0-9a-f]{3}$/i.test(raw)) hex = raw.replace(/(.)/g, "$1$1");
    else if (/^[0-9a-f]{8}$/i.test(raw)) hex = raw.slice(0, 6);
    if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
    return `#${hex.toUpperCase()}`;
}

/** Hex -> channels in 0..1 (the Document API colour range). */
export function hexToRgb(hex: string): Rgb {
    const h = normalizeHex(hex) ?? "#000000";
    return {
        red: parseInt(h.slice(1, 3), 16) / 255,
        green: parseInt(h.slice(3, 5), 16) / 255,
        blue: parseInt(h.slice(5, 7), 16) / 255
    };
}

export function rgbToHex(c: Rgb): string {
    const to = (v: number) =>
        Math.round(Math.min(1, Math.max(0, v)) * 255)
            .toString(16)
            .padStart(2, "0");
    return `#${to(c.red)}${to(c.green)}${to(c.blue)}`.toUpperCase();
}

export function colorDistance(a: Rgb, b: Rgb): number {
    return Math.hypot(a.red - b.red, a.green - b.green, a.blue - b.blue);
}

/** Two colours count as the same brand colour when every channel is within 2/255. */
export function sameColor(a: Rgb, b: Rgb): boolean {
    const t = 2.5 / 255;
    return Math.abs(a.red - b.red) <= t && Math.abs(a.green - b.green) <= t && Math.abs(a.blue - b.blue) <= t;
}

export function inPalette(color: Rgb, palette: string[]): boolean {
    return palette.some(hex => sameColor(color, hexToRgb(hex)));
}

/** Nearest palette colour (hex), or null for an empty palette. */
export function nearestColor(color: Rgb, palette: string[]): string | null {
    let best: string | null = null;
    let bestDistance = Infinity;
    for (const hex of palette) {
        const d = colorDistance(color, hexToRgb(hex));
        if (d < bestDistance) {
            bestDistance = d;
            best = normalizeHex(hex);
        }
    }
    return best;
}

/** Case-insensitive PostScript name match. An empty allow-list allows every font. */
export function fontAllowed(postscriptName: string, fonts: string[]): boolean {
    if (!fonts.length) return true;
    const name = postscriptName.toLowerCase();
    return fonts.some(f => f.trim().toLowerCase() === name);
}
