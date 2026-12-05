import { describe, expect, it } from "vitest";
import { colorDistance, fontAllowed, hexToRgb, inPalette, nearestColor, normalizeHex, rgbToHex } from "../src/models/color";
import { findTokens, renderTemplate, tokenEdits, tokenNames } from "../src/models/tokens";
import { chunk, safeFileName } from "../src/ui/lib/files";
import { base64Url, challengeFor, randomVerifier, spreadsheetIdFrom } from "../src/ui/lib/connectors";

describe("tokens", () => {
    it("finds tokens with spaces and renders them", () => {
        const text = "Hi {{ first name }}, {{city}}! {{unknown}}";
        expect(tokenNames(text)).toEqual(["first name", "city", "unknown"]);
        expect(findTokens(text)[0]).toEqual({ name: "first name", start: 3, length: 16 });
        expect(renderTemplate(text, { first_name: "Ana", city: "Goa" })).toBe("Hi Ana, Goa! {{unknown}}");
    });
    it("returns edits last-first so indices stay valid", () => {
        const edits = tokenEdits("{{a}}-{{b}}", { a: "1", b: "22" });
        expect(edits.map(e => e.start)).toEqual([6, 0]);
    });
});

describe("colours and fonts", () => {
    it("normalises hex", () => {
        expect(normalizeHex("4b3fd0")).toBe("#4B3FD0");
        expect(normalizeHex("#fff")).toBe("#FFFFFF");
        expect(normalizeHex("#4B3FD0FF")).toBe("#4B3FD0");
        expect(normalizeHex("blue")).toBeNull();
    });
    it("round-trips and matches palettes within tolerance", () => {
        expect(rgbToHex(hexToRgb("#4B3FD0"))).toBe("#4B3FD0");
        expect(inPalette({ red: 75 / 255, green: 64 / 255, blue: 208 / 255 }, ["#4B3FD0"])).toBe(true);
        expect(inPalette(hexToRgb("#E0457B"), ["#4B3FD0", "#FFFFFF"])).toBe(false);
        expect(nearestColor(hexToRgb("#F0F0F0"), ["#4B3FD0", "#FFFFFF"])).toBe("#FFFFFF");
        expect(colorDistance(hexToRgb("#000000"), hexToRgb("#000000"))).toBe(0);
    });
    it("allows any font for an empty list, else case-insensitive names", () => {
        expect(fontAllowed("Inter-Bold", [])).toBe(true);
        expect(fontAllowed("Inter-Bold", ["inter-bold"])).toBe(true);
        expect(fontAllowed("Arial", ["Inter-Bold"])).toBe(false);
    });
});

describe("files and PKCE", () => {
    it("makes safe file names and chunks", () => {
        expect(safeFileName("Trailhead Daypack 22L / blue")).toBe("Trailhead_Daypack_22L_blue");
        expect(safeFileName("///")).toBe("page");
        expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    });
    it("creates RFC 7636 verifiers and S256 challenges", async () => {
        const v = randomVerifier();
        expect(v).toMatch(/^[A-Za-z0-9._~-]{64}$/);
        // RFC 7636 appendix B test vector
        expect(await challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        expect(base64Url(new Uint8Array([251, 255]))).toBe("-_8");
    });
    it("extracts spreadsheet ids", () => {
        expect(spreadsheetIdFrom("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit#gid=0")).toBe("1AbCdEfGhIjKlMnOpQrStUvWxYz012345");
        expect(spreadsheetIdFrom("https://docs.google.com/spreadsheets/d/e/2PACX-1vabcdefghijklmnopqrstuv/pubhtml")).toBeNull();
        expect(spreadsheetIdFrom("short")).toBeNull();
    });
});
