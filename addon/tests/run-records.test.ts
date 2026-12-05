import { describe, expect, it } from "vitest";
import { persistedReason, runRecords } from "../src/ui/lib/pipeline";
import type { ReviewRow } from "../src/ui/state";

function row(over: Partial<ReviewRow>): ReviewRow {
    return { pageId: "p1", pageName: "Lamp", pageNumber: 2, n: 1, key: "kabc", hash: "hdef", status: "ok", reasons: [], brand: [], ...over };
}

describe("run records sent to the backend carry no record content", () => {
    it("drops shortened copy", () => {
        const r = row({ status: "shortened", reasons: ["AI shortened the text to fit.", 'New text: "Secret product name"'] });
        expect(persistedReason(r)).toBe("AI shortened the text to fit.");
    });

    it("strips quoted text from any reason", () => {
        expect(persistedReason(row({ reasons: ['Text "Jane Doe, 12 Main St" was too long.'] }))).toBe("Text was too long.");
        expect(persistedReason(row({ reasons: ["Text “Jane” overflowed."] }))).toBe("Text overflowed.");
    });

    it("uses a fixed sentence for brand issues instead of the text preview", () => {
        const r = row({ status: "flagged", brand: [{ kind: "font", detail: 'Text "Jane Doe" uses the font Comic' }] });
        const reason = persistedReason(r);
        expect(reason).toBe("Brand: a font isn't one of the brand fonts.");
        expect(reason).not.toContain("Jane");
    });

    it("keeps content-free notes and serialises the record", () => {
        const [rec] = runRecords([row({ status: "fitted", reasons: ["Text was made smaller to fit."] })]);
        expect(rec).toEqual({ key: "kabc", hash: "hdef", page_id: "p1", status: "fitted", reason: "Text was made smaller to fit." });
        expect(persistedReason(row({}))).toBeNull();
    });
});
