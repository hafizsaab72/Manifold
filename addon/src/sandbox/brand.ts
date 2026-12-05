import { colorUtils, constants } from "express-document-sdk";
import type { ActivePageNode, Color, ColorFill, FillableNode, Node, SolidColorShapeNode, TextNode } from "express-document-sdk";
import type { BrandIssue, BrandProfile } from "../models/DocumentSandboxApi";
import { fontAllowed, hexToRgb, inPalette, nearestColor, rgbToHex } from "../models/color";
import { isText, walkPage } from "./nodes";

// Brand checks read text styles (colour, font, size) and solid shape fills. Adobe Express brand kits
// are not readable by add-ons, so the rules come from the profile the user enters in Manifold.

const T = constants.SceneNodeType;
const FILLABLE = new Set<string>([T.rectangle, T.ellipse, T.path, T.polygon, T.complexShape]);

function solidFill(node: Node): Color | undefined {
    if (!FILLABLE.has(node.type)) return undefined;
    try {
        const fill = (node as FillableNode).fill as ColorFill | undefined;
        return fill && fill.type === constants.FillType.color ? fill.color : undefined;
    } catch {
        return undefined;
    }
}

function shapeColor(node: Node): Color | undefined {
    if (node.type === T.solidColorShape) {
        try {
            return (node as SolidColorShapeNode).color ?? undefined;
        } catch {
            return undefined;
        }
    }
    return solidFill(node);
}

function preview(node: TextNode): string {
    const text = node.fullContent.text.replace(/\s+/g, " ").trim();
    return text.length > 24 ? `"${text.slice(0, 23)}…"` : `"${text}"`;
}

export function checkPage(page: ActivePageNode, profile: BrandProfile): BrandIssue[] {
    const issues: BrandIssue[] = [];
    const seen = new Set<string>();
    const add = (issue: BrandIssue) => {
        const key = `${issue.kind}|${issue.detail}`;
        if (!seen.has(key) && issues.length < 20) {
            seen.add(key);
            issues.push(issue);
        }
    };
    for (const { node } of walkPage(page)) {
        if (isText(node)) {
            for (const r of node.fullContent.characterStyleRanges) {
                if (profile.colors.length && !inPalette(r.color, profile.colors)) {
                    add({ kind: "text-color", detail: `Text ${preview(node)} uses ${rgbToHex(r.color)}` });
                }
                if (!fontAllowed(r.font.postscriptName, profile.fonts)) {
                    add({ kind: "font", detail: `Text ${preview(node)} uses the font ${r.font.postscriptName}` });
                }
                if (profile.minFontSize && r.fontSize < profile.minFontSize - 0.05) {
                    add({
                        kind: "font-size",
                        detail: `Text ${preview(node)} is ${Math.round(r.fontSize * 10) / 10} pt (minimum ${profile.minFontSize} pt)`
                    });
                }
            }
            continue;
        }
        if (!profile.colors.length) continue;
        const color = shapeColor(node);
        if (color && color.alpha > 0 && !inPalette(color, profile.colors)) {
            add({ kind: "shape-color", detail: `A shape uses ${rgbToHex(color)}` });
        }
    }
    return issues;
}

/** Snaps off-brand text colours to the nearest brand colour (alpha kept). Returns ranges changed. */
export function fixPageTextColors(page: ActivePageNode, colors: string[]): number {
    if (!colors.length) return 0;
    let fixed = 0;
    for (const { node } of walkPage(page)) {
        if (!isText(node) || node.fullContent.hasUnavailableFonts()) continue;
        const m = node.fullContent;
        let start = 0;
        for (const r of m.characterStyleRanges) {
            if (!inPalette(r.color, colors)) {
                const hex = nearestColor(r.color, colors);
                if (hex) {
                    const c = hexToRgb(hex);
                    m.applyCharacterStyles(
                        { color: colorUtils.fromRGB(c.red, c.green, c.blue, r.color.alpha) },
                        { start, length: r.length }
                    );
                    fixed += 1;
                }
            }
            start += r.length;
        }
    }
    return fixed;
}
